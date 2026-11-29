import { afterEach, describe, expect, it, vi } from "vitest";
import type { SandboxCtx } from "../../../logger";
import { send } from "./client";
import { runtimeImageName } from "./names";
import {
  createRuntimeSandbox,
  idlePauseSeconds,
  mapRuntimeSandboxState,
} from "./operations";
import { SandboxLeftBehindError } from "../../provider";
import {
  formatPorts,
  parsePorts,
  refreshRuntimeUrls,
  syncRuntimeRoutes,
  tokenUrl,
} from "./services";
import { exitCodeOf, foldEvents } from "./shell";

const CONFIG = { apiKey: "rtkey_test", apiUrl: "https://rt.test" };
const logger = { info: vi.fn(), warn: vi.fn() };
const ctx = { logger, childCtx: () => ctx } as unknown as SandboxCtx;

afterEach(() => vi.unstubAllGlobals());

async function* lines(...events: object[]): AsyncGenerator<string> {
  for (const event of events) yield JSON.stringify(event);
}

/** `events`, then a broken connection. */
async function* broken(...events: object[]): AsyncGenerator<string> {
  yield* lines(...events);
  throw new TypeError("terminated");
}

function sink() {
  const out = { stdout: "", stderr: "", dropped: 0 };
  const decoder = new TextDecoder();
  return {
    out,
    write: (stream: "stdout" | "stderr", bytes: Uint8Array) =>
      (out[stream] += decoder.decode(bytes)),
    dropped: (n: number) => (out.dropped += n),
  };
}

interface Sent {
  method: string;
  url: URL;
  body: unknown;
  headers: Record<string, string>;
}

/** Stub `fetch` with `handler`, and record every request. */
function fakeRuntime(
  handler: (req: Sent) => Response | Promise<Response>,
): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const req = {
        method: init.method ?? "GET",
        url: new URL(url),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        headers: init.headers as Record<string, string>,
      };
      sent.push(req);
      return handler(req);
    }),
  );
  return sent;
}

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers });
const apiError = (status: number, code: string) =>
  json({ error: { code, message: code } }, status);
const exitOk = () =>
  new Response(`${JSON.stringify({ type: "exit", exitCode: 0 })}\n`);

describe("foldEvents", () => {
  it("folds output until exit", async () => {
    const s = sink();
    const end = await foldEvents(
      lines(
        { type: "start", processId: "p1" },
        { type: "stdout", data: "hi" },
        { type: "stderr", data: "warn" },
        { type: "exit", exitCode: 0, state: "exited" },
      ),
      s,
    );
    expect(end).toEqual({ kind: "exit", exitCode: 0 });
    expect(s.out).toEqual({ stdout: "hi", stderr: "warn", dropped: 0 });
  });

  it("hands back a cut stream's process and cursor", async () => {
    expect(
      await foldEvents(
        lines({ type: "continue", processId: "p1", cursor: 42 }),
        sink(),
      ),
    ).toEqual({ kind: "continue", processId: "p1", cursor: 42 });
  });

  it("throws on an error event", async () => {
    await expect(
      foldEvents(lines({ type: "error", error: { code: "internal" } }), sink()),
    ).rejects.toThrow(/internal/);
  });

  it("follows an error event that says where to read on from", async () => {
    expect(
      await foldEvents(
        lines({
          type: "error",
          error: { code: "internal", processId: "p1", cursor: 7 },
        }),
        sink(),
      ),
    ).toEqual({ kind: "continue", processId: "p1", cursor: 7 });
  });

  it("follows a broken stream from the end of the output read", async () => {
    const s = sink();
    const end = await foldEvents(
      broken(
        { type: "start", processId: "p1" },
        { type: "stdout", data: "héllo", offset: 10 },
      ),
      s,
    );
    // "héllo" is 6 bytes.
    expect(end).toEqual({ kind: "continue", processId: "p1", cursor: 16 });
    expect(s.out.stdout).toBe("héllo");
  });

  it("counts the exact bytes of output that is not UTF-8", async () => {
    const end = await foldEvents(
      broken(
        { type: "start", processId: "p1" },
        // Three bytes, none of them valid UTF-8.
        { type: "stdout", base64: "/v/+", offset: 0 },
      ),
      sink(),
    );
    expect(end).toEqual({ kind: "continue", processId: "p1", cursor: 3 });
  });

  it("rethrows a stream that broke before its process was named", async () => {
    await expect(foldEvents(broken(), sink())).rejects.toThrow(/terminated/);
  });

  it("reports dropped output and reads on from where Runtime resumed", async () => {
    const s = sink();
    const end = await foldEvents(
      broken(
        { type: "start", processId: "p1" },
        { type: "truncated", droppedBytes: 500, resumeAt: 900 },
      ),
      s,
    );
    expect(s.out.dropped).toBe(500);
    expect(end).toEqual({ kind: "continue", processId: "p1", cursor: 900 });
  });
});

describe("exitCodeOf", () => {
  it("maps time outs to 124 and signals to 128 + n", () => {
    expect(exitCodeOf({ exitCode: 3 })).toBe(3);
    expect(exitCodeOf({ exitCode: null, timedOut: true })).toBe(124);
    expect(exitCodeOf({ state: "timed_out" })).toBe(124);
    expect(exitCodeOf({ exitCode: -9 })).toBe(137);
  });
});

describe("mappings", () => {
  it("maps idle minutes to Runtime's bounds", () => {
    expect(idlePauseSeconds(undefined)).toBeUndefined();
    expect(idlePauseSeconds(0)).toBe(0);
    expect(idlePauseSeconds(0.5)).toBe(60);
    expect(idlePauseSeconds(30)).toBe(1800);
    expect(idlePauseSeconds(100_000)).toBe(86_400);
  });

  it("reads a pause as stopped", () => {
    expect(mapRuntimeSandboxState("paused")).toBe("stopped");
    expect(mapRuntimeSandboxState("error")).toBe("failed");
    expect(mapRuntimeSandboxState("deleted")).toBe("unknown");
  });

  it("maps image names to Runtime's rules", () => {
    expect(runtimeImageName("base.v1")).toBe("base.v1");
    expect(runtimeImageName("Org/Snap 1")).toMatch(/^[a-z0-9._-]{1,64}$/);
  });

  it("puts the preview token in the query", () => {
    expect(tokenUrl("https://3000-abc.rt.dev/", "t0k")).toBe(
      "https://3000-abc.rt.dev/?runtime_preview_token=t0k",
    );
  });
});

describe("send", () => {
  it("refuses a key-pair key before any request", async () => {
    vi.stubGlobal("fetch", vi.fn());
    await expect(send({ apiKey: "rtsk_abc" }, "GET", "/me")).rejects.toThrow(
      /bearer API key/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends the version and an idempotency key on a POST", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await send(CONFIG, "POST", "/sandboxes", { json: {} });
    const headers = (
      fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    )[1].headers as Record<string, string>;
    expect(headers["Runtime-Version"]).toBe("2026-10-27");
    expect(headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("send with a deadline", () => {
  it("fails at once when Runtime's Retry-After would pass the deadline", async () => {
    fakeRuntime(() =>
      json({ error: { code: "rate_limited" } }, 429, { "retry-after": "60" }),
    );
    const started = Date.now();
    await expect(
      send(CONFIG, "GET", "/sandboxes", { until: Date.now() + 5_000 }),
    ).rejects.toThrow(/rate_limited/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("createRuntimeSandbox", () => {
  it("creates with labels and size, then makes the rig user", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        requests.push({
          url,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (url.endsWith("/v2/sandboxes")) {
          return new Response(
            JSON.stringify({ id: "sbx_1", state: "running", labels: {} }),
          );
        }
        if (url.endsWith(":exec")) {
          return new Response(
            `${JSON.stringify({ type: "exit", exitCode: 0 })}\n`,
          );
        }
        if (url.endsWith(":update")) return new Response("{}");
        throw new Error(`unexpected ${url}`);
      }),
    );
    const created = await createRuntimeSandbox(ctx, CONFIG, {
      name: "rig--sbx_9",
      snapshot: "runtime",
      resources: { vcpus: 4, memoryGib: 8, diskGib: 24 },
      autoStopInterval: 15,
      services: [],
    });
    expect(created.providerSandboxId).toBe("sbx_1");
    expect(requests[0].body).toMatchObject({
      vcpu: 4,
      memoryGB: 8,
      diskGB: 24,
      idlePauseSeconds: 900,
      user: "runtime",
      labels: { "amika-sandbox-name": "rig--sbx_9", "amika-managed": "true" },
    });
    expect(requests[0].body).not.toHaveProperty("image");
    const exec = requests[1].body as { cmd: string[] };
    expect(exec.cmd.slice(0, 2)).toEqual(["bash", "-c"]);
    expect(exec.cmd[2]).toContain("useradd");
  });

  const INPUT = {
    name: "rig--sbx_9",
    snapshot: "runtime",
    services: [],
  } as const;

  it("gives the sandbox no secrets, and clears its delete guard last", async () => {
    const sent = fakeRuntime((req) => {
      if (req.url.pathname === "/v2/sandboxes") {
        return json({ id: "sbx_1", state: "running" });
      }
      if (req.url.pathname.endsWith(":exec")) return exitOk();
      if (req.url.pathname.endsWith(":update")) return json({});
      throw new Error(`unexpected ${req.url.pathname}`);
    });
    await createRuntimeSandbox(ctx, CONFIG, { ...INPUT, services: [] });
    expect(sent[0].body).toMatchObject({
      secrets: [],
      deleteAfterSeconds: 1800,
    });
    const last = sent[sent.length - 1];
    expect(last.url.pathname).toBe("/v2/sandboxes/sbx_1:update");
    expect(last.body).toEqual({ deleteAfterSeconds: 0 });
  });

  it("resends a create Runtime asks to retry, with the same key", async () => {
    let creates = 0;
    const sent = fakeRuntime((req) => {
      if (req.url.pathname === "/v2/sandboxes" && req.method === "POST") {
        creates++;
        if (creates === 1) {
          return json({ error: { code: "unavailable" } }, 503, {
            "retry-after": "1",
          });
        }
        return json({ id: "sbx_1", state: "running" });
      }
      if (req.url.pathname.endsWith(":exec")) return exitOk();
      return json({});
    });
    await createRuntimeSandbox(ctx, CONFIG, { ...INPUT, services: [] });
    const keys = sent
      .filter((r) => r.url.pathname === "/v2/sandboxes")
      .map((r) => r.headers["Idempotency-Key"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("finds and deletes a sandbox a refused create made", async () => {
    let createId = "";
    const sent = fakeRuntime((req) => {
      const path = req.url.pathname;
      if (path === "/v2/sandboxes" && req.method === "POST") {
        createId = (req.body as { labels: Record<string, string> }).labels[
          "amika-create-id"
        ];
        return apiError(409, "conflict");
      }
      if (path === "/v2/sandboxes" && req.method === "GET") {
        return json({
          items: [
            {
              id: "sbx_ours",
              state: "running",
              labels: { "amika-create-id": createId },
            },
            // A listing that ignored the filter: never deleted.
            {
              id: "sbx_other",
              state: "running",
              labels: { "amika-create-id": "x" },
            },
          ],
        });
      }
      if (req.method === "DELETE") return json({});
      throw new Error(`unexpected ${req.method} ${path}`);
    });
    await expect(
      createRuntimeSandbox(ctx, CONFIG, { ...INPUT, services: [] }),
    ).rejects.toThrow(/conflict/);
    const list = sent.find((r) => r.method === "GET");
    expect(list?.url.searchParams.getAll("label")).toContain(
      `amika-create-id:${createId}`,
    );
    expect(
      sent.filter((r) => r.method === "DELETE").map((r) => r.url.pathname),
    ).toEqual(["/v2/sandboxes/sbx_ours"]);
  });

  it("names a failed sandbox it could not delete", async () => {
    fakeRuntime((req) => {
      const path = req.url.pathname;
      if (path === "/v2/sandboxes")
        return json({ id: "sbx_1", state: "running" });
      if (path.endsWith(":exec")) return apiError(400, "bad_request");
      if (req.method === "DELETE") return apiError(500, "internal");
      throw new Error(`unexpected ${req.method} ${path}`);
    });
    const failed = await createRuntimeSandbox(ctx, CONFIG, {
      ...INPUT,
      services: [],
    }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(SandboxLeftBehindError);
    expect((failed as SandboxLeftBehindError).providerSandboxId).toBe("sbx_1");
  });
});

describe("syncRuntimeRoutes", () => {
  it("parses and formats the owned-ports label", () => {
    expect([...parsePorts("3000,abc,0,8080")]).toEqual([3000, 8080]);
    expect(formatPorts([8080, 3000, 3000])).toBe("3000,8080");
  });

  it("deletes only the previews Amika owns, after rotating them", async () => {
    const sent = fakeRuntime((req) => {
      const path = req.url.pathname;
      if (path === "/v2/sandboxes/sbx_1" && req.method === "GET") {
        return json({
          id: "sbx_1",
          state: "running",
          labels: { "amika-preview-ports": "3000,4000" },
        });
      }
      if (path === "/v2/previews") {
        return json({
          items: [3000, 4000, 5000].map((port) => ({
            name: `${port}-abc.rt.dev`,
            port,
            url: `https://${port}-abc.rt.dev/`,
          })),
        });
      }
      return json({ name: "x", port: 1, url: "https://x/" });
    });
    await syncRuntimeRoutes(CONFIG, "sbx_1", [
      { name: "web", containerPort: 3000, protocol: "tcp" } as never,
    ]);
    const calls = sent
      .filter((r) => r.method !== "GET")
      .map((r) => `${r.method} ${decodeURIComponent(r.url.pathname)}`);
    // 4000 stays recorded: a racing refresh may make it again.
    expect(calls).toEqual([
      "POST /v2/previews/4000-abc.rt.dev:rotate",
      "DELETE /v2/previews/4000-abc.rt.dev",
    ]);
  });

  it("records a new port against the revision it read, again when stale", async () => {
    let revision = 7;
    const updates: Sent[] = [];
    fakeRuntime((req) => {
      const path = req.url.pathname;
      if (path === "/v2/sandboxes/sbx_1" && req.method === "GET") {
        return json({
          id: "sbx_1",
          state: "running",
          revision,
          labels: {
            "amika-preview-ports": revision === 7 ? "3000" : "3000,4000",
            "amika-managed": "true",
            "runtime.owner": "kept by Runtime",
          },
        });
      }
      if (path.endsWith(":update")) {
        updates.push(req);
        if (updates.length === 1) {
          // Another write landed first.
          revision = 8;
          // As Runtime answers a stale revision.
          return json(
            {
              error: {
                code: "conflict",
                details: { reason: "precondition_failed" },
              },
            },
            409,
          );
        }
        return json({});
      }
      if (path === "/v2/previews") return json({ items: [] });
      return json({ name: "x", port: 1, url: "https://x/" });
    });
    await syncRuntimeRoutes(CONFIG, "sbx_1", [
      { name: "api", containerPort: 5000, protocol: "tcp" } as never,
    ]);
    expect(updates.map((u) => u.headers["If-Match"])).toEqual(["7", "8"]);
    // The retry merges the concurrent write's 4000.
    expect(updates[1].body).toEqual({
      labels: {
        "amika-preview-ports": "3000,4000,5000",
        "amika-managed": "true",
      },
    });
  });
});

describe("previews for a service that authenticates itself", () => {
  const amikad = {
    name: "amikad",
    url: "",
    hostPort: 60999,
    containerPort: 60999,
    protocol: "tcp",
    authenticatesItself: true,
  } as const;
  const web = {
    ...amikad,
    name: "web",
    containerPort: 3000,
    authenticatesItself: undefined,
  };
  const runtime = (previews: object[] = []) =>
    fakeRuntime((req) => {
      const path = req.url.pathname;
      if (path === "/v2/sandboxes/sbx_1") {
        return json({ id: "sbx_1", state: "running", revision: 1, labels: {} });
      }
      if (path.endsWith(":update")) return json({});
      if (path === "/v2/previews") return json({ items: previews });
      if (path.endsWith("/previews")) {
        const { port } = req.body as { port: number };
        return json({
          name: `${port}-abc.rt.dev`,
          port,
          url: `https://${port}-abc.rt.dev/`,
        });
      }
      if (path.endsWith(":sign")) return json({ token: "t0k" });
      throw new Error(`unexpected ${req.method} ${path}`);
    });

  it("gets a public preview and a URL with no token", async () => {
    const sent = runtime();
    const { services } = await refreshRuntimeUrls(CONFIG, "sbx_1", [
      amikad,
      web,
    ]);
    expect(services.map((s) => s.url)).toEqual([
      "https://60999-abc.rt.dev/",
      "https://3000-abc.rt.dev/?runtime_preview_token=t0k",
    ]);
    const made = sent
      .filter(
        (r) => r.method === "POST" && r.url.pathname.endsWith("/previews"),
      )
      .map((r) => r.body);
    expect(made).toEqual([
      { port: 60999, visibility: "public" },
      { port: 3000, visibility: "private", ttlSeconds: 604800 },
    ]);
    expect(sent.filter((r) => r.url.pathname.endsWith(":sign"))).toHaveLength(
      1,
    );
  });

  it("keeps a port private when another service on it needs a token", async () => {
    const sent = runtime();
    await refreshRuntimeUrls(CONFIG, "sbx_1", [
      amikad,
      { ...web, containerPort: 60999 },
    ]);
    const made = sent.find(
      (r) => r.method === "POST" && r.url.pathname.endsWith("/previews"),
    );
    expect(made?.body).toMatchObject({ port: 60999, visibility: "private" });
  });

  it("route sync makes a public preview private when the service needs a token", async () => {
    const sent = runtime([
      {
        name: "60999-abc.rt.dev",
        port: 60999,
        url: "https://60999-abc.rt.dev/",
        visibility: "public",
      },
    ]);
    await syncRuntimeRoutes(CONFIG, "sbx_1", [
      { ...amikad, authenticatesItself: undefined },
    ]);
    const made = sent.filter(
      (r) => r.method === "POST" && r.url.pathname.endsWith("/previews"),
    );
    expect(made.map((r) => r.body)).toEqual([
      { port: 60999, visibility: "private", ttlSeconds: 604800 },
    ]);
  });

  it("route sync leaves a preview whose visibility already matches", async () => {
    const sent = runtime([
      {
        name: "60999-abc.rt.dev",
        port: 60999,
        url: "https://60999-abc.rt.dev/",
        visibility: "public",
      },
    ]);
    await syncRuntimeRoutes(CONFIG, "sbx_1", [amikad]);
    expect(
      sent.filter(
        (r) => r.method === "POST" && r.url.pathname.endsWith("/previews"),
      ),
    ).toHaveLength(0);
  });

  it("route sync makes an existing private preview public", async () => {
    const sent = runtime([
      {
        name: "60999-abc.rt.dev",
        port: 60999,
        url: "https://60999-abc.rt.dev/",
        visibility: "private",
      },
    ]);
    await syncRuntimeRoutes(CONFIG, "sbx_1", [amikad]);
    const made = sent.filter(
      (r) => r.method === "POST" && r.url.pathname.endsWith("/previews"),
    );
    expect(made.map((r) => r.body)).toEqual([
      { port: 60999, visibility: "public" },
    ]);
  });
});
