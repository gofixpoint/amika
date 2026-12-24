import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { moduleLogger, type SandboxCtx } from "../../../logger";
import { BoatApiError, send } from "./client";
import { leftBehindSandboxId } from "../../provider";
import { boatSnapshotName } from "./names";
import {
  boatTypeFor,
  createBoatSandbox,
  deleteBoatSandbox,
  mapBoatSandboxState,
} from "./operations";
import {
  hostCommand,
  hostedPorts,
  refreshBoatUrls,
  syncBoatRoutes,
} from "./services";
import { collectFrames, exitCodeOf, runBoatScript } from "./shell";

const CONFIG = { apiKey: "boat_test", apiUrl: "https://boat.test/api/v1" };
const logger = moduleLogger({ test: "boat" });
const ctx = { logger, childCtx: () => ctx } as unknown as SandboxCtx;

afterEach(() => vi.unstubAllGlobals());

async function* lines(...frames: object[]): AsyncGenerator<string> {
  for (const frame of frames) yield JSON.stringify(frame);
}

describe("collectFrames", () => {
  it("collects stdout and stderr apart until exit", async () => {
    expect(
      await collectFrames(
        lines(
          { type: "started", commandId: "cmd_1" },
          { type: "stdout", data: "a" },
          { type: "stderr", data: "e" },
          { type: "stdout", data: "b" },
          { type: "exit", exitCode: 2, success: false, timedOut: false },
        ),
      ),
    ).toEqual({ exitCode: 2, stdout: "ab", stderr: "e" });
  });

  it("reports a timed-out command as 124", async () => {
    const result = await collectFrames(
      lines({ type: "exit", exitCode: null, timedOut: true }),
    );
    expect(result.exitCode).toBe(124);
  });

  it("reports a signal, not a time out, for a killed command", () => {
    expect(exitCodeOf({ exitCode: null, signal: "SIGTERM" })).toBe(143);
    expect(exitCodeOf({ exitCode: null, oomKilled: true })).toBe(137);
    expect(exitCodeOf({ exitCode: 0, timedOut: false })).toBe(0);
  });

  it("throws on an error frame or a stream with no exit", async () => {
    await expect(
      collectFrames(lines({ type: "error", error: "boom", message: "bad" })),
    ).rejects.toBeInstanceOf(BoatApiError);
    await expect(
      collectFrames(lines({ type: "stdout", data: "x" })),
    ).rejects.toThrow(/without an exit frame/);
  });
});

describe("sizes, states, names", () => {
  it("maps sizes to boat's four types and refuses others", () => {
    expect(boatTypeFor({ vcpus: 4, memoryGib: 8, diskGib: 20 })).toBe(
      "default",
    );
    expect(boatTypeFor({ vcpus: 16, memoryGib: 32, diskGib: 40 })).toBe(
      "xlarge",
    );
    expect(() =>
      boatTypeFor({ vcpus: 16, memoryGib: 24, diskGib: 40 }),
    ).toThrow(/no machine type/);
  });

  it.each([
    ["provisioning", "starting"],
    ["idle", "running"],
    ["archiving", "stopping"],
    ["archived", "stopped"],
    ["error", "failed"],
    ["mystery", "unknown"],
  ])("maps %s to %s", (raw, status) => {
    expect(mapBoatSandboxState(raw)).toBe(status);
  });

  it("maps snapshot names to boat's rules, never to a reserved word", () => {
    expect(boatSnapshotName("base-1")).toBe("base-1");
    expect(boatSnapshotName("latest")).not.toBe("latest");
    expect(boatSnapshotName("org_1/My Snap")).toMatch(
      /^[a-z0-9][a-z0-9-]{0,62}$/,
    );
  });
});

describe("send", () => {
  it("retries a command refused while the sandbox starts", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return calls === 1
          ? new Response(
              JSON.stringify({
                ok: false,
                code: "sandbox_starting",
                error: { code: "sandbox_starting", message: "wait" },
                retryAfterSeconds: 0,
              }),
              { status: 409 },
            )
          : new Response("{}");
      }),
    );
    await send(CONFIG, "POST", "/sandboxes/bx_1/commands", { json: {} });
    expect(calls).toBe(2);
  });

  it("does not retry a command after an error that may have run it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error: { code: "internal", message: "x" },
              retryable: true,
            }),
            { status: 500 },
          ),
      ),
    );
    await expect(
      send(CONFIG, "POST", "/sandboxes/bx_1/commands", { json: {} }),
    ).rejects.toMatchObject({ status: 500 });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });
});

describe("createBoatSandbox", () => {
  it("creates with no env, a guard deadline it clears at the end, and no monitoring", async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ method: init.method ?? "GET", url, body });
        if (init.method === "POST" && url.endsWith("/sandboxes")) {
          return new Response(
            JSON.stringify({
              sandbox: { id: "bx_1", name: "n", state: "provisioning" },
            }),
            { status: 202 },
          );
        }
        if (url.endsWith("/sandboxes/bx_1")) {
          return new Response(
            JSON.stringify({
              sandbox: { id: "bx_1", name: "n", state: "ready" },
            }),
          );
        }
        if (url.endsWith("/commands")) {
          return new Response(
            `${JSON.stringify({ type: "exit", exitCode: 0 })}\n`,
          );
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    const created = await createBoatSandbox(ctx, CONFIG, {
      name: "rig--sbx_1",
      snapshot: "ubuntu-24.04",
      resources: { vcpus: 2, memoryGib: 4, diskGib: 20 },
      services: [],
      labels: { "amika-org-id": "org_1" },
    });
    expect(created.providerSandboxId).toBe("bx_1");
    const create = requests[0].body as Record<string, unknown>;
    expect(create).toMatchObject({
      name: "rig--sbx_1",
      noEnv: true,
      monitoring: false,
      // Stops a sandbox whose create is cut off; cleared once it is done.
      ttlSeconds: 1800,
      type: "small",
      labels: {
        "amika-org-id": "org_1",
        "amika-sandbox-name": "rig--sbx_1",
        "amika-managed": "true",
      },
    });
    expect(create).not.toHaveProperty("from");
    const command = requests.find((r) => r.url.endsWith("/commands"));
    expect((command?.body as { command: string }).command).toMatch(
      /^bash -c .*useradd/s,
    );
    const last = requests[requests.length - 1];
    expect(last).toMatchObject({
      method: "PATCH",
      body: { ttlSeconds: null },
    });
    expect(last.url).toMatch(/\/sandboxes\/bx_1$/);
  });

  it("keeps the trial's longest deadline where a trial refuses none", async () => {
    const patches: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (init.method === "PATCH") {
          const body = JSON.parse(String(init.body));
          patches.push(body);
          return body.ttlSeconds === null
            ? json(
                {
                  ok: false,
                  code: "trial_auto_stop_required",
                  error: { code: "trial_auto_stop_required" },
                },
                400,
              )
            : json({ sandbox: { id: "bx_1", name: "n", state: "ready" } });
        }
        if (init.method === "POST" && url.endsWith("/sandboxes")) {
          return json(
            { sandbox: { id: "bx_1", name: "n", state: "ready" } },
            202,
          );
        }
        if (url.endsWith("/sandboxes/bx_1")) {
          return json({ sandbox: { id: "bx_1", name: "n", state: "ready" } });
        }
        if (url.endsWith("/commands")) {
          return new Response(
            `${JSON.stringify({ type: "exit", exitCode: 0 })}\n`,
          );
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    await createBoatSandbox(ctx, CONFIG, {
      name: "rig",
      snapshot: "ubuntu-24.04",
      services: [],
    });
    expect(patches).toEqual([{ ttlSeconds: null }, { ttlSeconds: 7200 }]);
  });
});

/** A JSON response with `status`. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** An NDJSON command stream of `frames`. */
function stream(...frames: object[]): Response {
  return new Response(frames.map((f) => `${JSON.stringify(f)}\n`).join(""));
}

describe("exit codes", () => {
  it("reports a time out as 124 even with a code, and any signal by number", () => {
    expect(exitCodeOf({ exitCode: 137, timedOut: true })).toBe(124);
    expect(exitCodeOf({ exitCode: null, signal: "SIGBUS" })).toBe(135);
    expect(exitCodeOf({ exitCode: null, signal: "SIGUSR1" })).toBe(138);
  });
});

describe("runBoatScript", () => {
  it("sends again a command boat says never ran, while the disk restores", async () => {
    vi.useFakeTimers();
    try {
      const answers = [
        stream({
          type: "error",
          error: "restoring",
          message: "x",
          retryable: true,
        }),
        stream({ type: "stdout", data: "ok" }, { type: "exit", exitCode: 0 }),
      ];
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => answers.shift()),
      );
      const ran = runBoatScript(CONFIG, "bx_1", "true");
      await vi.runAllTimersAsync();
      expect(await ran).toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resend once the command wrote output", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        stream(
          { type: "stdout", data: "partial" },
          { type: "error", error: "lost", message: "x", retryable: true },
        ),
      ),
    );
    await expect(runBoatScript(CONFIG, "bx_1", "true")).rejects.toBeInstanceOf(
      BoatApiError,
    );
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });
});

describe("createBoatSandbox settles a create whose answer was lost", () => {
  it("resends with the same key until boat answers with the sandbox", async () => {
    vi.useFakeTimers();
    try {
      const keys: string[] = [];
      let posts = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          if (init.method === "POST" && url.endsWith("/sandboxes")) {
            keys.push(
              (init.headers as Record<string, string>)["Idempotency-Key"],
            );
            posts++;
            if (posts === 1) throw new TypeError("fetch failed");
            if (posts <= 3) {
              return json(
                {
                  ok: false,
                  code: "idempotency_in_progress",
                  error: { code: "idempotency_in_progress", message: "wait" },
                },
                409,
              );
            }
            return json(
              { sandbox: { id: "bx_1", name: "n", state: "provisioning" } },
              202,
            );
          }
          if (url.endsWith("/sandboxes/bx_1")) {
            return json({ sandbox: { id: "bx_1", name: "n", state: "ready" } });
          }
          if (url.endsWith("/commands"))
            return stream({ type: "exit", exitCode: 0 });
          throw new Error(`unexpected ${url}`);
        }),
      );
      const created = createBoatSandbox(ctx, CONFIG, {
        name: "rig",
        snapshot: "ubuntu-24.04",
        services: [],
      });
      await vi.runAllTimersAsync();
      expect((await created).providerSandboxId).toBe("bx_1");
      expect(posts).toBeGreaterThanOrEqual(4);
      // One key throughout, so boat binds at most one sandbox to it.
      expect(new Set(keys).size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createBoatSandbox keeps the rig private and fails fast", () => {
  it("asks for a private sandbox only if a machine is ready, and retries no_ready_machine", async () => {
    vi.useFakeTimers();
    try {
      const bodies: Record<string, unknown>[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          if (init.method === "POST" && url.endsWith("/sandboxes")) {
            bodies.push(JSON.parse(String(init.body)));
            return bodies.length === 1
              ? json(
                  {
                    ok: false,
                    code: "no_ready_machine",
                    error: { code: "no_ready_machine", message: "none" },
                  },
                  503,
                )
              : json(
                  { sandbox: { id: "bx_1", name: "n", state: "ready" } },
                  202,
                );
          }
          if (url.endsWith("/sandboxes/bx_1")) {
            return json({ sandbox: { id: "bx_1", name: "n", state: "ready" } });
          }
          if (url.endsWith("/commands")) {
            return stream({ type: "exit", exitCode: 0 });
          }
          throw new Error(`unexpected ${url}`);
        }),
      );
      const created = createBoatSandbox(ctx, CONFIG, {
        name: "rig",
        snapshot: "ubuntu-24.04",
        services: [],
      });
      await vi.runAllTimersAsync();
      expect((await created).providerSandboxId).toBe("bx_1");
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toMatchObject({
        visibility: "private",
        failFast: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits out a per-minute start limit, but not an hourly one", async () => {
    vi.useFakeTimers();
    try {
      const limited = (retryAfterSeconds: number) =>
        json(
          {
            ok: false,
            code: "rate_limited",
            error: { code: "rate_limited", message: "limit" },
            retryAfterSeconds,
          },
          429,
        );
      let posts = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          if (init.method === "POST" && url.endsWith("/sandboxes")) {
            posts++;
            return posts === 1
              ? limited(30)
              : json(
                  { sandbox: { id: "bx_1", name: "n", state: "ready" } },
                  202,
                );
          }
          if (url.endsWith("/sandboxes/bx_1")) {
            return json({ sandbox: { id: "bx_1", name: "n", state: "ready" } });
          }
          if (url.endsWith("/commands"))
            return stream({ type: "exit", exitCode: 0 });
          throw new Error(`unexpected ${url}`);
        }),
      );
      const created = createBoatSandbox(ctx, CONFIG, {
        name: "rig",
        snapshot: "ubuntu-24.04",
        services: [],
      });
      await vi.runAllTimersAsync();
      expect((await created).providerSandboxId).toBe("bx_1");

      // An hourly limit's wait does not fit the budget: fail at once.
      posts = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          if (init.method === "POST") {
            posts++;
            return limited(3600);
          }
          return json({ sandboxes: [], pageInfo: { hasMore: false } });
        }),
      );
      const refused = createBoatSandbox(ctx, CONFIG, {
        name: "rig",
        snapshot: "ubuntu-24.04",
        services: [],
      }).catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      expect(await refused).toMatchObject({ status: 429 });
      expect(posts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("looks for a sandbox an earlier try made, whatever the last answer", async () => {
    vi.useFakeTimers();
    try {
      let posts = 0;
      const listed: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          if (init.method === "POST" && url.endsWith("/sandboxes")) {
            posts++;
            if (posts === 1) throw new TypeError("fetch failed");
            return json(
              {
                ok: false,
                code: "unauthorized",
                error: { code: "unauthorized" },
              },
              401,
            );
          }
          if ((init.method ?? "GET") === "GET" && url.includes("/sandboxes?")) {
            listed.push(url);
            return json({ sandboxes: [], pageInfo: { hasMore: false } });
          }
          throw new Error(`unexpected ${url}`);
        }),
      );
      const created = createBoatSandbox(ctx, CONFIG, {
        name: "rig",
        snapshot: "ubuntu-24.04",
        services: [],
      }).catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      expect(await created).toMatchObject({ status: 401 });
      expect(listed).toHaveLength(1);
      expect(listed[0]).toContain("amika-create-id");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("deleteBoatSandbox", () => {
  it("is done once boat accepts the deletion, and fails a blocked one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({ operation: { id: "op_1", status: "processing" } }, 202),
      ),
    );
    await deleteBoatSandbox(CONFIG, "bx_1");
    // No polling of the operation.
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({ operation: { id: "op_2", status: "blocked" } }, 202),
      ),
    );
    await expect(deleteBoatSandbox(CONFIG, "bx_1")).rejects.toThrow(/blocked/);
  });
});

describe("services", () => {
  it("reads hosted ports from host list", () => {
    expect(
      hostedPorts(
        [
          "port  url                                          title",
          "3000  https://bx-abc-3000.on.boat.dev?_token=t&_generation=1 (gated) amika:web",
          "60999 https://bx-abc-60999.on.boat.dev amika:amikad",
          // As boat lists a port after `host hide`: no URL.
          "4000  (pending) (gated) (down)                     amika:x",
          // Hosted by the account itself, not by Amika.
          "8080  https://bx-abc-8080.on.boat.dev  my-dashboard",
          "8081  https://bx-abc-8081.on.boat.dev (gated) notes amika:web",
        ].join("\n"),
      ),
    ).toEqual([3000, 60999]);
  });

  it("takes down a hosted port no service wants any more", async () => {
    const commands: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith("/host")) return json({ url: "https://x" });
        const command = (JSON.parse(String(init.body)) as { command: string })
          .command;
        commands.push(command);
        if (command.includes('.ascii/host" list')) {
          return stream(
            {
              type: "stdout",
              data: "3000 https://bx-a-3000.on.boat.dev (gated) amika:web\n4000 https://bx-a-4000.on.boat.dev (gated) amika:old\n8090 https://bx-a-8090.on.boat.dev amika:x\n",
            },
            { type: "exit", exitCode: 0 },
          );
        }
        return stream({ type: "exit", exitCode: 0 });
      }),
    );
    await syncBoatRoutes(CONFIG, "bx_1", [
      {
        name: "web",
        url: "",
        hostPort: 3000,
        containerPort: 3000,
        protocol: "tcp",
      },
    ]);
    // 4000 was revoked; 8090 is boat's own and left alone.
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain('"$h/.ascii/host" list');
    expect(commands[1]).toContain('"$h/.ascii/host" hide 4000');
    expect(commands[1]).not.toContain("8090");
  });
  it("hosts a service that authenticates itself public, others protected", async () => {
    const hosted: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        hosted.push(JSON.parse(String(init.body)));
        return json({ url: `https://x/${hosted.length}` });
      }),
    );
    await refreshBoatUrls(CONFIG, "bx_1", [
      {
        name: "amikad",
        url: "",
        hostPort: 60999,
        containerPort: 60999,
        protocol: "tcp",
        authenticatesItself: true,
      },
      {
        name: "web",
        url: "",
        hostPort: 3000,
        containerPort: 3000,
        protocol: "tcp",
      },
    ]);
    expect(hosted).toEqual([
      { port: 60999, title: "amika:amikad", public: true },
      { port: 3000, title: "amika:web" },
    ]);
  });
});

describe("createBoatSandbox error paths", () => {
  /** A boat that makes bx_1 and answers each step per `patch`/`del`. */
  function boat(patch: () => Response, del: () => Response) {
    const calls: Array<{ method: string; url: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const method = init.method ?? "GET";
        calls.push({ method, url });
        if (method === "PATCH") return patch();
        if (method === "DELETE") return del();
        if (method === "POST" && url.endsWith("/sandboxes")) {
          return json(
            { sandbox: { id: "bx_1", name: "n", state: "ready" } },
            202,
          );
        }
        if (url.endsWith("/sandboxes/bx_1")) {
          return json({ sandbox: { id: "bx_1", name: "n", state: "ready" } });
        }
        if (url.endsWith("/commands"))
          return stream({ type: "exit", exitCode: 0 });
        throw new Error(`unexpected ${method} ${url}`);
      }),
    );
    return calls;
  }
  const create = () =>
    createBoatSandbox(ctx, CONFIG, {
      name: "rig",
      snapshot: "ubuntu-24.04",
      services: [],
    }).catch((e: unknown) => e);
  const refused = () =>
    json(
      { ok: false, code: "bad", error: { code: "bad", message: "no" } },
      400,
    );
  const accepted = () =>
    json({ operation: { id: "op_1", status: "processing" } }, 202);

  it("deletes the sandbox when its guard deadline cannot be cleared", async () => {
    const calls = boat(refused, accepted);
    const err = await create();
    expect(err).toBeInstanceOf(Error);
    expect(leftBehindSandboxId(err)).toBeNull();
    expect(
      calls.some((c) => c.method === "DELETE" && c.url.endsWith("/bx_1")),
    ).toBe(true);
  });

  it("names the sandbox when the clear and the delete both fail", async () => {
    vi.useFakeTimers();
    try {
      boat(refused, () => json({ ok: false, code: "down" }, 503));
      const err = create();
      await vi.runAllTimersAsync();
      expect(leftBehindSandboxId(await err)).toBe("bx_1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resend a create whose answer cannot be read, and deletes only its own", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const method = init.method ?? "GET";
        calls.push({ method, url });
        if (method === "POST") return new Response("not json", { status: 202 });
        if (method === "GET") {
          // A listing that ignored the create-id filter.
          return json({
            sandboxes: [
              {
                id: "bx_other",
                name: "o",
                state: "ready",
                labels: { "amika-create-id": "someone-else" },
              },
            ],
            pageInfo: { hasMore: false },
          });
        }
        return json({ operation: { id: "op", status: "processing" } }, 202);
      }),
    );
    expect(await create()).toBeInstanceOf(Error);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});

describe("hosting a service that authenticates itself", () => {
  const amikad = {
    name: "amikad",
    url: "",
    hostPort: 60999,
    containerPort: 60999,
    protocol: "tcp" as const,
    authenticatesItself: true,
  };

  function fakeBoat(): unknown[] {
    const hosted: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith("/host")) {
          hosted.push(JSON.parse(String(init.body)));
          return json({ url: "https://x" });
        }
        return stream({ type: "exit", exitCode: 0 });
      }),
    );
    return hosted;
  }

  it("route sync hosts it public", async () => {
    const hosted = fakeBoat();
    await syncBoatRoutes(CONFIG, "bx_1", [amikad]);
    expect(hosted).toEqual([
      { port: 60999, title: "amika:amikad", public: true },
    ]);
  });

  it("keeps a port protected when another service on it needs a token", async () => {
    for (const order of [
      [amikad, { ...amikad, name: "web", authenticatesItself: undefined }],
      [{ ...amikad, name: "web", authenticatesItself: undefined }, amikad],
    ]) {
      const hosted = fakeBoat();
      await refreshBoatUrls(CONFIG, "bx_1", order);
      expect(hosted).toHaveLength(1);
      expect(hosted[0]).not.toHaveProperty("public");
    }
  });
});

describe("hostCommand", () => {
  const made: string[] = [];
  /** A temp dir, removed after each test. */
  const tempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  /** Run `hostCommand(args)` in bash with `getent` answering `home`. */
  function run(args: string, home: string) {
    const bin = tempDir("boat-bin-");
    writeFileSync(
      join(bin, "getent"),
      `#!/bin/sh\n[ -n "${home}" ] && echo "user:x:1000:1000::${home}:/bin/bash"\n`,
    );
    chmodSync(join(bin, "getent"), 0o755);
    return spawnSync("bash", ["-c", `${hostCommand(args)}`], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: "/home/amika" },
      encoding: "utf8",
    });
  }

  it("runs boat's host from the login user's home, with that home as HOME", () => {
    const home = tempDir("boat-home-");
    mkdirSync(join(home, ".ascii"));
    writeFileSync(join(home, ".ascii", "host"), '#!/bin/sh\necho "$HOME|$*"\n');
    chmodSync(join(home, ".ascii", "host"), 0o755);
    const r = run("hide 4000", home);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(`${home}|hide 4000`);
  });

  it("fails clearly when the login user has no home", () => {
    const r = run("list", "");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("no home directory");
  });
});
