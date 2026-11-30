import { afterEach, describe, expect, it, vi } from "vitest";
import type { SandboxCtx } from "../../../logger";
import { leftBehindSandboxId, SandboxLeftBehindError } from "../../provider";
import { orbleBoxName } from "./names";
import {
  createOrbleSandbox,
  mapOrbleSandboxState,
  orbleSizeFor,
  stopOrbleSandbox,
} from "./operations";
import { orbleShell, readOrbleFile, runOrbleScript } from "./shell";

const CONFIG = { apiKey: "orble_test", apiUrl: "https://orble.test" };
const logger = { info: vi.fn(), warn: vi.fn() };
const ctx = { logger, childCtx: () => ctx } as unknown as SandboxCtx;

afterEach(() => vi.unstubAllGlobals());

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function stubFetch(answer: (call: Call) => unknown): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const call = {
        method: init.method ?? "GET",
        url,
        body:
          init.body instanceof Uint8Array
            ? init.body
            : init.body
              ? JSON.parse(String(init.body))
              : undefined,
      };
      calls.push(call);
      return new Response(JSON.stringify(answer(call)));
    }),
  );
  return calls;
}

describe("runOrbleScript", () => {
  it("follows a long command's job until it ends", async () => {
    const answers = [
      { running: true, job: "j1", stdout: "a", stderr: "" },
      { running: false, exit_code: 0, stdout: "ab", stderr: "" },
    ];
    const calls = stubFetch(() => answers.shift());
    expect(await runOrbleScript(CONFIG, "box-1", "echo hi")).toEqual({
      exitCode: 0,
      stdout: "ab",
      stderr: "",
    });
    expect(calls[0].body).toEqual({
      command: "bash -c 'echo hi'",
      timeout_s: 600,
    });
    expect(calls[1].body).toEqual({ job: "j1" });
  });

  it("retries a job poll that loses its connection, never the start", async () => {
    vi.useFakeTimers();
    try {
      const answers: Array<unknown> = [
        { running: true, job: "j1" },
        "drop",
        { exit_code: 0, stdout: "ok", stderr: "" },
      ];
      const bodies: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          bodies.push(JSON.parse(String(init.body)));
          const next = answers.shift();
          if (next === "drop") throw new TypeError("fetch failed");
          return new Response(JSON.stringify(next));
        }),
      );
      const ran = runOrbleScript(CONFIG, "b", "sleep 60");
      await vi.runAllTimersAsync();
      expect((await ran).stdout).toBe("ok");
      // Started once; the poll was sent again after the dropped connection.
      expect(bodies.filter((b) => "command" in (b as object))).toHaveLength(1);
      expect(bodies.filter((b) => "job" in (b as object))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never resends the request that starts a command", async () => {
    const fetches = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetches);
    await expect(runOrbleScript(CONFIG, "b", "true")).rejects.toThrow(
      /fetch failed/,
    );
    expect(fetches).toHaveBeenCalledTimes(1);
  });

  it("reports a timed-out command as 124", async () => {
    stubFetch(() => ({ exit_code: 124, timed_out: true }));
    expect((await runOrbleScript(CONFIG, "b", "sleep 999")).exitCode).toBe(124);
  });
});

describe("files", () => {
  it("reads a file chunk by chunk in either encoding", async () => {
    const chunks = [
      { size: 6, offset: 0, bytes: 3, encoding: "utf-8", content: "abc" },
      {
        size: 6,
        offset: 3,
        bytes: 3,
        encoding: "base64",
        content: Buffer.from([0, 255, 10]).toString("base64"),
      },
    ];
    const calls = stubFetch(() => chunks.shift());
    const bytes = await readOrbleFile(CONFIG, "b", "/x");
    expect(Buffer.from(bytes)).toEqual(
      Buffer.concat([Buffer.from("abc"), Buffer.from([0, 255, 10])]),
    );
    expect(new URL(calls[1].url).searchParams.get("offset")).toBe("3");
  });

  it("reads an empty file in one call", async () => {
    stubFetch(() => ({
      size: 0,
      offset: 0,
      bytes: 0,
      encoding: "utf-8",
      content: "",
    }));
    expect((await readOrbleFile(CONFIG, "b", "/x")).byteLength).toBe(0);
  });

  it.each([
    [
      "another offset",
      { size: 6, offset: 3, bytes: 3, encoding: "utf-8", content: "abc" },
    ],
    [
      "a decoded length other than bytes",
      { size: 6, offset: 0, bytes: 4, encoding: "utf-8", content: "abc" },
    ],
    [
      "an empty part before the end",
      { size: 6, offset: 0, bytes: 0, encoding: "utf-8", content: "" },
    ],
    [
      "more bytes than the size",
      { size: 2, offset: 0, bytes: 3, encoding: "utf-8", content: "abc" },
    ],
  ])("refuses a part with %s", async (_label, chunk) => {
    stubFetch(() => chunk);
    await expect(readOrbleFile(CONFIG, "b", "/x")).rejects.toThrow(/\/x/);
  });

  it("refuses an unknown encoding", async () => {
    stubFetch(() => ({
      size: 3,
      offset: 0,
      bytes: 3,
      encoding: "latin1",
      content: "abc",
    }));
    await expect(readOrbleFile(CONFIG, "b", "/x")).rejects.toThrow();
  });

  it("removes the parts when one fails to upload", async () => {
    const posts: string[] = [];
    let puts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        if (init.method === "PUT") {
          puts += 1;
          return puts === 2
            ? new Response("disk full", { status: 507 })
            : new Response(JSON.stringify({ bytes: 1 }));
        }
        posts.push(
          (JSON.parse(String(init.body)) as { command: string }).command,
        );
        return new Response(JSON.stringify({ exit_code: 0 }));
      }),
    );
    const big = new Uint8Array(15 * 1024 * 1024);
    await expect(orbleShell(CONFIG, "b").stage("/s/f", big)).rejects.toThrow();
    // No join after a failed part, and every part is removed.
    expect(posts.some((c) => c.includes("cat "))).toBe(false);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("rm -f");
    expect(posts[0]).toContain("/s/f.part-0000");
    expect(posts[0]).toContain("/s/f.part-0002");
  });

  it("stages a large file in parts and joins them", async () => {
    const calls = stubFetch((call) =>
      call.method === "PUT" ? { bytes: 1 } : { exit_code: 0 },
    );
    const big = new Uint8Array(15 * 1024 * 1024);
    await orbleShell(CONFIG, "b").stage("/s/f", big);
    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(3);
    expect(new URL(puts[2].url).searchParams.get("path")).toBe(
      "/s/f.part-0002",
    );
    const join = calls.find((c) => c.method === "POST")?.body as {
      command: string;
    };
    expect(join.command).toContain("/s/f.part-0000");
  });
});

describe("sizes, states, names", () => {
  it("maps sizes to s, m, l and refuses others", () => {
    expect(orbleSizeFor({ vcpus: 4, memoryGib: 8, diskGib: 20 })).toBe("m");
    expect(() =>
      orbleSizeFor({ vcpus: 16, memoryGib: 32, diskGib: 40 }),
    ).toThrow(/no size/);
  });

  it("keeps suspended apart from stopped", () => {
    expect(mapOrbleSandboxState("suspended")).toBe("suspended");
    expect(mapOrbleSandboxState("stopped")).toBe("stopped");
    expect(mapOrbleSandboxState("running")).toBe("running");
  });

  it("makes box names Orble's API takes: 2 to 32 of a-z, 0-9, -", () => {
    const valid = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
    expect(orbleBoxName("rig-1", "0123456789")).toBe("rig-1-0123456789");
    expect(orbleBoxName("My Rig--sbx_1")).toMatch(valid);
    expect(orbleBoxName("a")).toMatch(valid);
    expect(orbleBoxName("--")).toMatch(/^amika-[0-9a-f]{10}$/);
    // The name Amika sends for a rig: `<rig>--<rig id>`.
    const rigName = "byoc-orble--baa2af16-13fc-42b7-9952-ead9bb55826e";
    expect(orbleBoxName(rigName)).toMatch(valid);
    expect(orbleBoxName(rigName)).toMatch(
      /^byoc-orble-baa2af16-1-[0-9a-f]{10}$/,
    );
  });

  it("gives every create its own box name, even for one Amika name", () => {
    expect(orbleBoxName("rig-1")).not.toBe(orbleBoxName("rig-1"));
  });
});

describe("createOrbleSandbox", () => {
  it("creates by name and size, keeps awake for 0, and makes the rig user", async () => {
    const calls = stubFetch((call) =>
      call.url.endsWith("/exec")
        ? { exit_code: 0 }
        : { name: "rig-1", state: "running" },
    );
    const created = await createOrbleSandbox(ctx, CONFIG, {
      name: "rig-1",
      snapshot: "debian-13",
      resources: { vcpus: 2, memoryGib: 4, diskGib: 20 },
      autoStopInterval: 0,
      services: [],
    });
    expect(created.providerSandboxId).toMatch(/^rig-1-[0-9a-f]{10}$/);
    expect(calls[0].body).toEqual({
      name: created.providerSandboxId,
      size: "s",
    });
    expect(calls[1]).toMatchObject({
      method: "PATCH",
      body: { keep_awake: true },
    });
    expect((calls[2].body as { command: string }).command).toContain("useradd");
  });
});

describe("createOrbleSandbox on an account with no SSH key", () => {
  it("registers a placeholder key and creates again", async () => {
    let boxCreates = 0;
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const call = {
          method: init.method ?? "GET",
          url,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        };
        calls.push(call);
        if (call.method === "POST" && url.endsWith("/boxes")) {
          boxCreates += 1;
          if (boxCreates === 1) {
            return new Response(
              JSON.stringify({ error: "add an SSH key first: orble keys add" }),
              { status: 400 },
            );
          }
          return new Response(JSON.stringify({ name: "b", state: "running" }));
        }
        if (url.endsWith("/ssh-keys")) {
          return new Response(
            JSON.stringify(
              call.method === "GET"
                ? []
                : { ...(call.body as object), fingerprint: "SHA256:x" },
            ),
          );
        }
        return new Response(JSON.stringify({ exit_code: 0 }));
      }),
    );
    await createOrbleSandbox(ctx, CONFIG, {
      name: "rig-1",
      snapshot: "debian-13",
      services: [],
    });
    expect(
      calls
        .filter((c) => !c.url.endsWith("/exec"))
        .map((c) => `${c.method} ${new URL(c.url).pathname}`),
    ).toEqual([
      "POST /v1/boxes",
      "GET /v1/ssh-keys",
      "POST /v1/ssh-keys",
      "POST /v1/boxes",
    ]);
    expect(calls[2]!.body).toMatchObject({ name: "amika-placeholder" });
  });
});

describe("createOrbleSandbox when the placeholder key cannot be added", () => {
  it("throws the key error, not a left-behind box", async () => {
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ method: init.method ?? "GET", url, body: undefined });
        if (url.endsWith("/boxes")) {
          return new Response(
            JSON.stringify({ error: "add an SSH key first" }),
            { status: 400 },
          );
        }
        return new Response(JSON.stringify({ error: "down" }), {
          status: 503,
        });
      }),
    );
    const err = await createOrbleSandbox(ctx, CONFIG, {
      name: "rig-1",
      snapshot: "debian-13",
      services: [],
    }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(SandboxLeftBehindError);
    expect(String(err)).toMatch(/placeholder SSH key/);
    // No box was made, so none is deleted.
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});

describe("createOrbleSandbox after a lost answer", () => {
  it("deletes only the box this create named", async () => {
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const call = {
          method: init.method ?? "GET",
          url,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        };
        calls.push(call);
        if (call.method === "POST" && url.endsWith("/boxes")) {
          throw new TypeError("fetch failed");
        }
        return new Response("{}");
      }),
    );
    await expect(
      createOrbleSandbox(ctx, CONFIG, {
        name: "rig-1",
        snapshot: "debian-13",
        services: [],
      }),
    ).rejects.toThrow(/fetch failed/);
    const sent = (calls[0].body as { name: string }).name;
    const deleted = calls.filter((c) => c.method === "DELETE");
    expect(deleted).toHaveLength(1);
    // The random name this create sent, never the bare Amika name.
    expect(deleted[0].url).toMatch(new RegExp(`/boxes/${sent}$`));
    expect(sent).not.toBe("rig-1");
  });

  it.each([
    [500, 1],
    [400, 0],
  ])("after a %i from create, deletes %i times", async (status, deletes) => {
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ method: init.method ?? "GET", url, body: undefined });
        if (init.method === "POST" && url.endsWith("/boxes")) {
          return new Response(JSON.stringify({ error: "no" }), { status });
        }
        return new Response("{}");
      }),
    );
    await expect(
      createOrbleSandbox(ctx, CONFIG, {
        name: "rig-1",
        snapshot: "debian-13",
        services: [],
      }),
    ).rejects.toThrow();
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(deletes);
  });

  it("deletes the box it made when the rig user cannot be made", async () => {
    const calls = stubFetch((call) =>
      call.url.endsWith("/exec")
        ? { exit_code: 1, stderr: "useradd failed" }
        : { name: "x", state: "running" },
    );
    await expect(
      createOrbleSandbox(ctx, CONFIG, {
        name: "rig-1",
        snapshot: "debian-13",
        services: [],
      }),
    ).rejects.toThrow(/amika user/);
    const sent = (calls[0].body as { name: string }).name;
    const deleted = calls.filter((c) => c.method === "DELETE");
    expect(deleted).toHaveLength(1);
    expect(deleted[0].url).toMatch(new RegExp(`/boxes/${sent}$`));
  });
});

describe("createOrbleSandbox when the clean-up cannot finish", () => {
  /** Lose create's answer, then answer the clean-up DELETE with `del`. */
  function loseCreate(del: () => Response) {
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({
          method: init.method ?? "GET",
          url,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (init.method === "POST") throw new TypeError("fetch failed");
        return del();
      }),
    );
    return calls;
  }
  const create = () =>
    createOrbleSandbox(ctx, CONFIG, {
      name: "rig-1",
      snapshot: "debian-13",
      services: [],
    });

  it.each([
    ["the delete fails", () => new Response("down", { status: 503 })],
    // Orble may not have made the box yet; it may still appear.
    ["Orble has no such box yet", () => new Response("{}", { status: 404 })],
  ])("names the box it may have left when %s", async (_label, del) => {
    vi.useFakeTimers();
    try {
      const calls = loseCreate(del);
      const failed = create().catch((err: unknown) => err);
      await vi.runAllTimersAsync();
      const err = await failed;
      expect(err).toBeInstanceOf(SandboxLeftBehindError);
      const sent = (calls[0].body as { name: string }).name;
      expect((err as SandboxLeftBehindError).providerSandboxId).toBe(sent);
      // The create's own error, kept as the cause and the message.
      expect((err as Error).message).toBe("fetch failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a box it made when the rig user and the delete both fail", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          if (init.method === "DELETE") {
            return new Response("down", { status: 503 });
          }
          if ((init.body as string | undefined)?.includes("useradd")) {
            return new Response(
              JSON.stringify({ exit_code: 1, stderr: "useradd failed" }),
            );
          }
          return new Response(JSON.stringify({ name: "x", state: "running" }));
        }),
      );
      const failed = create().catch((err: unknown) => err);
      await vi.runAllTimersAsync();
      const err = await failed;
      expect(leftBehindSandboxId(err)).toMatch(/^rig-1-[0-9a-f]{10}$/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createOrbleSandbox after a made box fails setup", () => {
  it("takes a 404 from its delete as gone, not left behind", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        if (init.method === "DELETE") {
          return new Response("{}", { status: 404 });
        }
        if ((init.body as string | undefined)?.includes("useradd")) {
          return new Response(
            JSON.stringify({ exit_code: 1, stderr: "useradd failed" }),
          );
        }
        return new Response(JSON.stringify({ name: "x", state: "running" }));
      }),
    );
    const err = await createOrbleSandbox(ctx, CONFIG, {
      name: "rig-1",
      snapshot: "debian-13",
      services: [],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(leftBehindSandboxId(err)).toBeNull();
  });
});

describe("leftBehindSandboxId", () => {
  it("finds the id through wrappers that keep the cause", () => {
    const inner = new SandboxLeftBehindError("box-1", new Error("lost"));
    const wrapped = new Error("orble create: lost", { cause: inner });
    expect(leftBehindSandboxId(wrapped)).toBe("box-1");
    expect(leftBehindSandboxId(new Error("plain"))).toBeNull();
    expect(leftBehindSandboxId(undefined)).toBeNull();
  });
});

describe("stop", () => {
  /** Answer GETs with `states` in turn (the last repeats), else succeed. */
  function boxIn(...states: string[]) {
    return stubFetch((call) => {
      if (call.method === "GET") {
        return {
          name: "b",
          state: states.length > 1 ? states.shift() : states[0],
        };
      }
      if (call.url.endsWith("/exec")) return { exit_code: 0 };
      return { name: "b", state: "running" };
    });
  }

  it("powers the guest off and waits until Orble reports it stopped", async () => {
    vi.useFakeTimers();
    try {
      const calls = boxIn("running", "running", "stopped");
      const stopped = stopOrbleSandbox(CONFIG, "b");
      await vi.runAllTimersAsync();
      await stopped;
      const exec = calls.find((c) => c.url.endsWith("/exec"));
      const command = (exec?.body as { command: string }).command;
      expect(command).toContain("sudo -n setsid sh -c");
      expect(command).toContain("sleep 2; poweroff");
      // No suspend: that would keep memory and programs.
      expect(calls.some((c) => c.url.endsWith("/suspend"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("powers off a suspended box with no resume call; the command wakes it", async () => {
    vi.useFakeTimers();
    try {
      const calls = boxIn("suspended", "stopped");
      const stopped = stopOrbleSandbox(CONFIG, "b");
      await vi.runAllTimersAsync();
      await stopped;
      const posts = calls
        .filter((c) => c.method === "POST")
        .map((c) => new URL(c.url).pathname.split("/").pop());
      expect(posts).toEqual(["exec"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("powers off once more when the first wait ends unstopped", async () => {
    vi.useFakeTimers();
    try {
      // Running through the first 90 s wait, then stopped.
      let reads = 0;
      const calls = stubFetch((call) => {
        if (call.method === "GET") {
          reads += 1;
          return { name: "b", state: reads > 50 ? "stopped" : "suspended" };
        }
        return { exit_code: 0 };
      });
      const stopped = stopOrbleSandbox(CONFIG, "b");
      await vi.runAllTimersAsync();
      await stopped;
      expect(calls.filter((c) => c.url.endsWith("/exec"))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps waiting when a later power-off fails as the guest goes down", async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      let execs = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          if ((init.method ?? "GET") === "GET") {
            reads += 1;
            return new Response(
              JSON.stringify({
                name: "b",
                state: reads > 50 ? "stopped" : "running",
              }),
            );
          }
          execs += 1;
          // The second power-off lands on a guest already shutting down.
          if (execs === 2) throw new TypeError("fetch failed");
          return new Response(JSON.stringify({ exit_code: 0 }));
        }),
      );
      const stopped = stopOrbleSandbox(CONFIG, "b");
      await vi.runAllTimersAsync();
      await expect(stopped).resolves.toBeUndefined();
      expect(execs).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when the power-off cannot be queued", async () => {
    stubFetch((call) =>
      call.method === "GET"
        ? { name: "b", state: "running" }
        : { exit_code: 1, stderr: "sudo: a password is required" },
    );
    await expect(stopOrbleSandbox(CONFIG, "b")).rejects.toThrow(
      /a password is required/,
    );
  });

  it("does nothing to a stopped box", async () => {
    const calls = boxIn("stopped");
    await stopOrbleSandbox(CONFIG, "b");
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("fails when the box never stops", async () => {
    vi.useFakeTimers();
    try {
      boxIn("running");
      const stopped = stopOrbleSandbox(CONFIG, "b");
      const failed = expect(stopped).rejects.toThrow(/did not stop in time/);
      await vi.runAllTimersAsync();
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });
});
