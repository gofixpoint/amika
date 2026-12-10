/** Cover command parsing and dispatch with every side effect injected. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AmikaApiError, HostTransportConflictError } from "./amika-api.js";
import { hostPlatformFor } from "../platforms/index.js";

/** A machine with everything smol needs: glibc 2.34+, KVM and resize2fs. */
const SMOL_READY = {
  glibcVersion: () => "2.39",
  kvm: () => "ok" as const,
  hasResize2fs: () => true,
};
import { RUNTIME_QUESTIONS } from "./runtime-choice.js";
import type { BackgroundImageOptions } from "./lume-setup.js";
import { PromptCancelled, runCli, USAGE, type CliDeps } from "./cli.js";
import {
  ConfigError,
  type HostdConfigFile,
  type HostdConfigWith,
} from "./config.js";
import {
  openSecrets as openSecretStore,
  type RunResult,
} from "./credentials.js";
import { DaemonError, daemonPaths } from "./daemon.js";
import type { MachineRuntime } from "./machine-runtime.js";
import type { PrepullOptions } from "./prepull.js";
import type { RunningServer } from "./server.js";
import type { ManagedSmolvm, SmolvmDeps } from "./smolvm-serve.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const ENV = {
  AMIKA_API_KEY: "api-key",
  AMIKA_HOSTD_HOSTNAME: "builder",
  AMIKA_HOSTD_SECRET_KEY: SECRET,
  XDG_STATE_HOME: "/state",
};
const HOST = {
  id: "host_1",
  hostname: "builder",
  url: "https://builder.example.com" as string | null,
  transport_mode: "listen" as "listen" | "tunnel",
};
const NEW_HOST = { ...HOST, url: null };
/** A host Amika reaches over its own gateway, so it registers no URL. */
const TUNNEL_HOST = {
  ...HOST,
  url: null,
  transport_mode: "tunnel" as const,
};

/** A state directory whose pidfile names a (pretend-live) daemon. */
function pidDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "amika-hostd-"));
  mkdirSync(path.join(dir, "amika-hostd"));
  writeFileSync(path.join(dir, "amika-hostd", "amika-hostd.pid"), "999999\n");
  return dir;
}

/** A credential store that never touches the keychain or disk. */
function memoryStore(value?: string, description = "the test store") {
  const store = {
    description,
    value,
    get: vi.fn(() => store.value),
    set: vi.fn((next: string) => {
      store.value = next;
    }),
  };
  return store;
}

/**
 * Fake secret stores that never touch a keychain or disk: `credentials` holds
 * the API key in either store, `keychainSecret` the secret key when the
 * config chooses the keychain (with the file store it is in config.toml), and
 * `attachmentCredential` the host's tunnel credential, which lives outside
 * config.toml in both stores.
 */
function memorySecrets() {
  const credentials = memoryStore();
  const keychainSecret = memoryStore(undefined, "the test keychain");
  const attachmentCredential = memoryStore();
  const openSecrets = vi.fn((kind: "keychain" | "file") =>
    kind === "file"
      ? { kind, apiKey: credentials, attachmentCredential }
      : {
          kind,
          apiKey: credentials,
          secretKey: keychainSecret,
          attachmentCredential,
        },
  );
  return { credentials, keychainSecret, attachmentCredential, openSecrets };
}

/**
 * A host listening on a port, which most of these tests exercise, unless
 * `env` sets AMIKA_HOSTD_TRANSPORT. The default itself is `config.test`'s.
 */
function harness(env: NodeJS.ProcessEnv = ENV) {
  env = { AMIKA_HOSTD_TRANSPORT: "listen", ...env };
  const out: string[] = [];
  const err: string[] = [];
  const server: RunningServer = { port: 3020, close: vi.fn(async () => {}) };
  const release = vi.fn();
  let smolvmExit: (reason: string) => void = () => {};
  // By default the shutdown signal arrives once the daemon is ready.
  let signalReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => (signalReady = resolve));
  let smolvmRunning = true;
  const smolvm: ManagedSmolvm = {
    pid: 88,
    binary: "/usr/local/bin/smolvm",
    apiUrl: "http://127.0.0.1:23020",
    exited: new Promise((resolve) => (smolvmExit = resolve)),
    get running() {
      return smolvmRunning;
    },
    stop: vi.fn(async () => true),
  };
  const deps = {
    env,
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
    self: ["node", "cli.js"],
    shutdownSignal: vi.fn(() => ready),
    loadConfigFile: vi.fn((): HostdConfigFile | undefined => undefined),
    startServer: vi.fn(
      async (
        _config: HostdConfigWith<"secretKey">,
        _runtime: MachineRuntime,
        _options?: {
          servicesFile?: string;
          hiddenMachines?: () => ReadonlySet<string>;
          pullingImages?: () => ReadonlySet<string>;
          buildingLumeImages?: () => ReadonlySet<string>;
        },
      ) => server,
    ),
    startInBackground: vi.fn(async () => ({ pid: 77, port: 4000 })),
    startTunnel: vi.fn(() => ({
      whenAttached: async () => ({
        hostId: "host_1",
        connectionId: "c_1",
        rttMs: 12,
      }),
      close: async () => {},
    })),
    startSmolvm: vi.fn(
      async (
        _url: string | undefined,
        _paths,
        _env: NodeJS.ProcessEnv,
        _options?: SmolvmDeps,
      ): Promise<ManagedSmolvm | undefined> => smolvm,
    ),
    stopProcess: vi.fn(
      async (
        _pid: number,
        _isRunning: (pid: number) => boolean,
        _options: { timeoutMs: number },
      ) => true,
    ),
    isSmolvmRunning: vi.fn(() => false),
    isAmikadRunning: vi.fn(() => false),
    // smol's installs are there, so `up` and setup install nothing.
    findSmolvm: vi.fn(() => "/opt/smolvm/smolvm"),
    engineFiles: vi.fn(() => undefined),
    smolvmVersion: vi.fn(
      async (_env: NodeJS.ProcessEnv): Promise<string | undefined> => "1.25.0",
    ),
    prepull: vi.fn(
      async (_apiUrl: string, _options: Omit<PrepullOptions, "runtime">) => {},
    ),
    claimPidFile: vi.fn(() => release),
    notifyReady: vi.fn(async (_ready: { port?: number }) => signalReady()),
    isRunning: vi.fn(() => false),
    ...memorySecrets(),
    registerHost: vi.fn(async () => ({ host: HOST, created: true })),
    setHostReport: vi.fn(async () => HOST),
    setHostTransport: vi.fn(
      async (
        _api,
        host: { id: string; hostname: string },
        transportMode: "listen" | "tunnel",
      ) => ({
        ...HOST,
        ...host,
        url: transportMode === "tunnel" ? null : HOST.url,
        transport_mode: transportMode,
      }),
    ),
    setHostSecret: vi.fn(async () => HOST),
    setHostUrl: vi.fn(
      async (_api, host: { hostname: string }, url: string) => ({
        ...HOST,
        hostname: host.hostname,
        url,
      }),
    ),
  } satisfies CliDeps;
  return {
    deps,
    out,
    err,
    server,
    release,
    smolvm,
    smolvmExit: (reason: string) => {
      smolvmRunning = false;
      smolvmExit(reason);
    },
  };
}

/**
 * Run a command, then list machines through the runtime it handed
 * `startServer`, returning the URL that listing requested. The runtime takes
 * the global `fetch` when it is built, so it is stubbed around both.
 */
async function smolvmUrl(
  args: string[],
  deps: ReturnType<typeof harness>["deps"],
): Promise<string> {
  const fetcher = vi.fn(async (_url: string | URL | Request) =>
    Response.json({ machines: [] }),
  );
  vi.stubGlobal("fetch", fetcher);
  try {
    expect(await runCli(args, deps)).toBe(0);
    expect(await deps.startServer.mock.calls[0][1].list()).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(fetcher).toHaveBeenCalledTimes(1);
  return String(fetcher.mock.calls[0][0]);
}

describe("runCli", () => {
  it("backgrounds `up` by default, forwarding only the given flags", async () => {
    const { deps, out } = harness();
    expect(await runCli(["up", "--port", "4000"], deps)).toBe(0);
    expect(deps.startInBackground).toHaveBeenCalledWith(
      [
        "node",
        "cli.js",
        "serve",
        "--smolvm",
        "--secret-key-from-up",
        "--port",
        "4000",
      ],
      {
        pidFile: "/state/amika-hostd/amika-hostd.pid",
        logFile: "/state/amika-hostd/log/amika-hostd.log",
        smolvmPidFile: "/state/amika-hostd/smolvm.pid",
        smolvmUrlFile: "/state/amika-hostd/smolvm.url",
        smolvmLogFile: "/state/amika-hostd/log/smolvm.log",
        servicesFile: "/state/amika-hostd/services.json",
        prepullFile: "/state/amika-hostd/prepull.json",
        machineIndexFile: "/state/amika-hostd/machines.json",
        lumeStateDir: "/state/amika-hostd/lume",
        reloadResultFile: "/state/amika-hostd/reload-result.json",
        snapshotIndexFile: "/state/amika-hostd/snapshots.json",
        snapshotDir: "/state/amika-hostd/snapshots",
        bareMetalRigFile: "/state/amika-hostd/bare-metal-rig.json",
        amikadStateDir: "/state/amika-hostd/amikad",
        amikadLogFile: "/state/amika-hostd/log/amikad.log",
        amikadPidFile: "/state/amika-hostd/amikad.pid",
      },
      { isRunning: deps.isRunning, env: expect.any(Object), secretKey: SECRET },
    );
    expect(deps.startServer).not.toHaveBeenCalled();
    // The background daemon starts smolvm, not `up` itself.
    expect(deps.startSmolvm).not.toHaveBeenCalled();
    expect(out.slice(0, 2)).toEqual([
      "Registered host builder with https://app.amika.dev (host_1)",
      "amika-hostd started in the background on port 4000 (pid 77)",
    ]);
  });

  it.each([["up", "--fg"], ["serve"]])(
    "serves %s in the foreground until shutdown",
    async (...args) => {
      const { deps, out, server, release } = harness();
      expect(await runCli([...args, "--host", "0.0.0.0"], deps)).toBe(0);
      out.splice(0, args[0] === "up" ? 2 : 0);
      expect(deps.startServer).toHaveBeenCalledWith(
        expect.objectContaining({ host: "0.0.0.0", port: 3020 }),
        expect.anything(),
        {
          servicesFile: "/state/amika-hostd/services.json",
          hiddenMachines: expect.any(Function),
          pullingImages: expect.any(Function),
          buildingLumeImages: expect.any(Function),
          // Only a daemon that started smolvm knows its log.
          smolvmLogFile:
            args[0] === "up" ? "/state/amika-hostd/log/smolvm.log" : undefined,
          machine: expect.any(Function),
          // Snapshots are served only by a daemon running its own smolvm:
          // a pack is a subprocess of that binary. Plain `serve` forwards to
          // a smolvm it did not start, so it offers none.
          snapshots:
            args[0] === "up"
              ? {
                  directory: "/state/amika-hostd/snapshots",
                  indexFile: "/state/amika-hostd/snapshots.json",
                  smolvm: "/usr/local/bin/smolvm",
                  env: expect.any(Object),
                  err: expect.any(Function),
                  signal: expect.any(AbortSignal),
                }
              : undefined,
        },
      );
      expect(deps.claimPidFile).toHaveBeenCalledWith(
        "/state/amika-hostd/amika-hostd.pid",
        deps.isRunning,
      );
      expect(deps.notifyReady).toHaveBeenCalledWith({ port: 3020 });
      expect(out).toEqual([
        "amika-hostd listening on http://0.0.0.0:3020",
        ...(args[0] === "up"
          ? [
              "Amika reaches this host at https://builder.example.com; make sure it is exposed there and forwards to http://0.0.0.0:3020.",
              "Stopping smolvm (pid 88) and its machines",
            ]
          : []),
      ]);
      expect(deps.shutdownSignal).toHaveBeenCalled();
      expect(server.close).toHaveBeenCalled();
      expect(release).toHaveBeenCalled();
      expect(deps.startInBackground).not.toHaveBeenCalled();
    },
  );

  it("prefers --port over the environment and TOML", async () => {
    const { deps } = harness({ ...ENV, AMIKA_HOSTD_PORT: "5000" });
    deps.loadConfigFile.mockReturnValue({
      path: "/etc/amika-hostd/config.toml",
      contents: "port = 6000",
    } as never);
    await runCli(["serve", "--port", "7000"], deps);
    expect(deps.startServer.mock.calls[0][0].port).toBe(7000);
    await runCli(["serve"], deps);
    expect(deps.startServer.mock.calls[1][0].port).toBe(5000);
  });

  it("serves over a tunnel when the transport says so", async () => {
    // A tunnel host binds nothing, so the listener must not start: a
    // bound port on a host Amika reaches by tunnel is a second address
    // nobody routes to, and on a machine behind a home router it is the
    // one an operator would try first.
    const { deps, out } = harness({ ...ENV, AMIKA_HOSTD_TRANSPORT: "tunnel" });

    await runCli(["serve"], deps);

    expect(deps.startTunnel).toHaveBeenCalledTimes(1);
    expect(deps.startServer).not.toHaveBeenCalled();
    expect(out.some((line) => line.includes("over a tunnel"))).toBe(true);
    expect(out.some((line) => line.includes("listening on"))).toBe(false);
  });

  it("reports readiness without a port, and names the connection", async () => {
    // `up` waits on this. A port here would be a lie -- there is none --
    // and the connection id is what lets an operator match this daemon
    // against the gateway's logs.
    const { deps } = harness({ ...ENV, AMIKA_HOSTD_TRANSPORT: "tunnel" });

    await runCli(["serve"], deps);

    expect(deps.notifyReady).toHaveBeenCalledWith({ connectionId: "c_1" });
  });

  it("releases the pidfile and reports a port that cannot be bound", async () => {
    const { deps, err, release } = harness();
    deps.startServer.mockRejectedValueOnce(
      Object.assign(new Error("in use"), { code: "EADDRINUSE" }),
    );
    expect(await runCli(["serve"], deps)).toBe(1);
    expect(err).toEqual([
      "amika-hostd: cannot listen on 127.0.0.1:3020: EADDRINUSE",
    ]);
    expect(release).toHaveBeenCalled();
    expect(deps.notifyReady).not.toHaveBeenCalled();
  });

  it("shuts down and releases the pidfile if `up` went away before ready", async () => {
    const { deps, err, release, server } = harness();
    deps.notifyReady.mockRejectedValueOnce(
      new DaemonError(
        "the launching `amika-hostd up` exited before startup finished",
      ),
    );
    expect(await runCli(["serve"], deps)).toBe(1);
    expect(err).toEqual([
      "amika-hostd: the launching `amika-hostd up` exited before startup finished",
    ]);
    expect(server.close).toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it("fails before starting anything without a secret key", async () => {
    const { deps, err } = harness({ XDG_STATE_HOME: "/state" });
    expect(await runCli(["serve"], deps)).toBe(1);
    expect(err[0]).toMatch(/^amika-hostd: Missing required configuration:/);
    expect(deps.startServer).not.toHaveBeenCalled();
  });

  it("registers the hostname, secret and sizes with the resolved API", async () => {
    const { deps } = harness({
      ...ENV,
      AMIKA_API_URL: "http://localhost:3000",
    });
    await runCli(["up"], deps);
    expect(deps.registerHost).toHaveBeenCalledWith(
      { apiUrl: "http://localhost:3000", apiKey: "api-key" },
      {
        hostname: "builder",
        secretKey: SECRET,
        sizes: {},
        capabilities: {
          runtimes: { smol: expect.objectContaining({ os: "linux" }) },
          presets: {},
        },
        transportMode: "listen",
      },
    );
    // A new host was registered with its sizes; nothing to update.
    expect(deps.setHostReport).not.toHaveBeenCalled();
    expect(deps.setHostTransport).not.toHaveBeenCalled();
  });

  it("updates an existing host's sizes from the config", async () => {
    const { deps, out } = harness();
    deps.loadConfigFile.mockReturnValue({
      path: "/etc/amika-hostd/config.toml",
      contents: `[sizes.large]\nvcpus = 8\nmemory_gib = 32\ndisk_gib = 100`,
    });
    deps.registerHost.mockResolvedValueOnce({ host: HOST, created: false });
    await runCli(["up", "--fg"], deps);
    const large = {
      vcpus: 8,
      memoryGib: 32,
      diskGib: 100,
      diskGrowOnly: false,
    };
    expect(deps.setHostReport).toHaveBeenCalledWith(
      { apiUrl: "https://app.amika.dev", apiKey: "api-key" },
      HOST,
      {
        sizes: { large },
        capabilities: {
          runtimes: {
            smol: expect.objectContaining({
              kind: "vm",
              os: "linux",
              // The report is snake_case, unlike the older `sizes`.
              sizes: { large: { vcpus: 8, memory_gib: 32, disk_gib: 100 } },
            }),
          },
          presets: {},
        },
      },
    );
    expect(out).toContain("Updated the runtimes of host builder (smol)");
  });

  it("reports a host that was already registered", async () => {
    const { deps, out } = harness();
    deps.registerHost.mockResolvedValueOnce({ host: HOST, created: false });
    await runCli(["up", "--fg"], deps);
    expect(out.slice(0, 2)).toEqual([
      "Host builder is already registered with https://app.amika.dev (host_1)",
      "Amika keeps the secret key stored when the host was first registered; if yours has changed since, Amika's requests to this host will be rejected.",
    ]);
  });

  it("keeps both secrets out of the background daemon's environment", async () => {
    const { deps } = harness({
      ...ENV,
      AMIKA_API_KEY: "general-key",
      AMIKA_HOSTD_API_KEY: "general-key",
      PATH: "/usr/bin",
    });
    await runCli(["up"], deps);
    const [, , { env }] = deps.startInBackground.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { env: NodeJS.ProcessEnv },
    ];
    expect(env).not.toHaveProperty("AMIKA_API_KEY");
    expect(env).not.toHaveProperty("AMIKA_HOSTD_API_KEY");
    // The secret key goes over IPC instead.
    expect(env).not.toHaveProperty("AMIKA_HOSTD_SECRET_KEY");
    expect(env).toMatchObject({
      AMIKA_HOSTD_HOSTNAME: "builder",
      PATH: "/usr/bin",
    });
  });

  it("does not register for `serve`", async () => {
    const { deps } = harness({ AMIKA_HOSTD_SECRET_KEY: SECRET });
    expect(await runCli(["serve"], deps)).toBe(0);
    expect(deps.registerHost).not.toHaveBeenCalled();
  });

  it("requires the API key and hostname for `up`", async () => {
    const { deps, err } = harness({ AMIKA_HOSTD_SECRET_KEY: SECRET });
    expect(await runCli(["up"], deps)).toBe(1);
    expect(err[0]).toContain("API key: run `amika-hostd setup`");
    expect(err[0]).toContain("hostname: run `amika-hostd setup`");
    expect(deps.registerHost).not.toHaveBeenCalled();
  });

  it("starts nothing when registration fails", async () => {
    const { deps, err } = harness();
    deps.registerHost.mockRejectedValueOnce(
      new AmikaApiError("Amika rejected the API key"),
    );
    expect(await runCli(["up"], deps)).toBe(1);
    expect(err).toEqual(["amika-hostd: Amika rejected the API key"]);
    expect(deps.startInBackground).not.toHaveBeenCalled();
    expect(deps.startServer).not.toHaveBeenCalled();
  });

  it("fails without calling Amika while a daemon is running", async () => {
    const { deps, err } = harness();
    deps.isRunning.mockReturnValue(true);
    const cli = runCli(["up"], {
      ...deps,
      env: { ...ENV, XDG_STATE_HOME: pidDir() },
    });
    expect(await cli).toBe(1);
    expect(err[0]).toMatch(/is already running \(pid 999999\)/);
    expect(deps.registerHost).not.toHaveBeenCalled();
  });

  it.each([
    [[], "missing command"],
    [["start"], "unknown command: start"],
    [["down", "extra"], "unexpected argument: extra"],
    [["down", "--port", "1"], "--port does not apply to `down`"],
    [["status", "extra"], "unexpected argument: extra"],
    [["status", "--fg"], "--fg does not apply to `status`"],
    [["up", "--smolvm"], "--smolvm does not apply to `up`"],
    [["up", "extra"], "unexpected argument: extra"],
    [["serve", "--fg"], "--fg does not apply to `serve`"],
    [["version", "extra"], "unexpected argument: extra"],
    [["register-url"], "missing <url>"],
    [["register-url", "a", "b"], "unexpected argument: b"],
    [["register-url", "ftp://x"], "not an http(s) URL: ftp://x"],
    [
      ["register-url", "https://user:pw@x.example"],
      "not an http(s) URL: https://user:pw@x.example",
    ],
    [
      ["register-url", "https://x.example", "--port", "1"],
      "--port does not apply to `register-url`",
    ],
  ])("rejects %j with usage", async (args, message) => {
    const { deps, err } = harness();
    expect(await runCli(args, deps)).toBe(2);
    expect(err).toEqual([`amika-hostd: ${message}`, USAGE]);
  });

  it("rejects unknown options with usage", async () => {
    const { deps, err } = harness();
    expect(await runCli(["up", "--prot", "1"], deps)).toBe(2);
    expect(err[0]).toMatch(/Unknown option '--prot'/);
  });

  it("prints help without requiring configuration", async () => {
    const { deps, out } = harness({});
    expect(await runCli(["--help"], deps)).toBe(0);
    expect(out).toEqual([USAGE]);
  });

  it("prints a dev build's version without requiring configuration", async () => {
    const { deps, out } = harness({});
    expect(await runCli(["version"], deps)).toBe(0);
    expect(out).toEqual(["version: dev\ncommit: unknown\ndate: unknown"]);
  });
});

describe("completing registration", () => {
  function unregistered(answers?: (string | undefined)[]) {
    const h = harness();
    h.deps.registerHost.mockResolvedValue({ host: NEW_HOST, created: true });
    const prompt = answers
      ? vi.fn(async (_question: string) => answers.shift())
      : undefined;
    return { ...h, deps: { ...h.deps, prompt } };
  }

  it("register-url registers idempotently, then sets the URL", async () => {
    const { deps, out } = unregistered();
    expect(await runCli(["register-url", "https://abc.ngrok.app/"], deps)).toBe(
      0,
    );
    expect(deps.setHostUrl).toHaveBeenCalledWith(
      { apiUrl: "https://app.amika.dev", apiKey: "api-key" },
      NEW_HOST,
      "https://abc.ngrok.app",
    );
    expect(out).toEqual([
      "Registered host builder with https://app.amika.dev (host_1)",
      "Set the public URL of host builder to https://abc.ngrok.app",
    ]);
    expect(deps.startInBackground).not.toHaveBeenCalled();
    expect(deps.startServer).not.toHaveBeenCalled();
  });

  it("register-url keeps a path the tunnel needs", async () => {
    const { deps } = unregistered();
    await runCli(["register-url", "https://example.com/hostd/"], deps);
    expect(deps.setHostUrl.mock.calls[0][2]).toBe("https://example.com/hostd/");
  });

  it.each([
    ["https://abc.ngrok.app/", undefined],
    ["http://localhost:4000", "no browser login cookie on a loopback address"],
    ["https://127.0.0.1:4000", "no browser login cookie on a loopback address"],
    [
      "https://[::ffff:127.0.0.1]:4000",
      "no browser login cookie on a loopback address",
    ],
    ["https://example.com/hostd/", "serves hostd under /hostd/"],
    ["http://host.example", "drop hostd's login cookie over plain http"],
    [
      "https://preview.example:8443",
      "no browser login cookie on an explicit port",
    ],
  ])(
    "register-url %s warns only when browsers cannot open previews",
    async (url, warning) => {
      const { deps, err } = unregistered();
      expect(await runCli(["register-url", url], deps)).toBe(0);
      // The URL is kept either way: service tokens still work.
      expect(deps.setHostUrl).toHaveBeenCalled();
      if (warning) expect(err.join("\n")).toContain(warning);
      else expect(err).toEqual([]);
    },
  );

  it("register-url requires the same settings as `up`", async () => {
    const { deps, err } = unregistered();
    const run = runCli(["register-url", "https://x.example"], {
      ...deps,
      env: { AMIKA_HOSTD_SECRET_KEY: SECRET },
    });
    expect(await run).toBe(1);
    expect(err[0]).toContain("API key: run `amika-hostd setup`");
    expect(deps.registerHost).not.toHaveBeenCalled();
  });

  /** Shut down only after `afterStart` has had time to finish. */
  const shutdownLater = () =>
    vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

  const EXPOSE =
    "To complete registration, expose http://127.0.0.1:4000 to the internet (e.g. `ngrok http 4000` or `cloudflared tunnel --url http://127.0.0.1:4000`) and give Amika its public URL.";
  const LATER =
    "Run `amika-hostd register-url <url>` to complete registration.";

  it("register-url refuses a tunnelled host instead of relaying a 400", async () => {
    // The API would refuse it anyway; relaying a bare 400 leaves the
    // operator decoding why. Name the host and the reason instead. The
    // idempotent register still runs, since that is how the transport is
    // learned; it is only the URL that never goes out.
    const h = harness({ ...ENV, AMIKA_HOSTD_TRANSPORT: "tunnel" });
    h.deps.registerHost.mockResolvedValue({
      host: TUNNEL_HOST,
      created: false,
    });
    expect(
      await runCli(["register-url", "https://abc.ngrok.app"], h.deps),
    ).toBe(1);
    expect(h.deps.registerHost).toHaveBeenCalled();
    expect(h.deps.setHostUrl).not.toHaveBeenCalled();
    expect(h.err.join("\n")).toContain("assigns the address of host builder");
  });

  it("`up` asks a tunnelled host for nothing: it has no URL to register", async () => {
    // Amika assigns the address, and `register-url` on such a host is
    // refused, so prompting would walk the operator into the one action the
    // transport forbids and then fail them for taking it.
    const h = harness({ ...ENV, AMIKA_HOSTD_TRANSPORT: "tunnel" });
    h.deps.registerHost.mockResolvedValue({
      host: TUNNEL_HOST,
      created: true,
    });
    const prompt = vi.fn(async (_question: string) => "https://nope.example");
    const deps = {
      ...h.deps,
      prompt,
      enrol: vi.fn(async () => ({
        credential: "amkht_b3JnXzE.s3cret",
        generation: 1,
        gateway_url: "wss://gateway.example/v2/host-tunnel",
        transport_mode: "tunnel" as const,
      })),
      write: () => {},
    };

    expect(await runCli(["up"], deps)).toBe(0);
    expect(prompt).not.toHaveBeenCalled();
    expect(deps.setHostUrl).not.toHaveBeenCalled();
    expect(h.out.join("\n")).not.toContain("register-url");
    expect(h.out.join("\n")).not.toContain("ngrok");
    expect(h.out).toContain(
      "Amika assigns this host's address; it needs no public URL and nothing exposed.",
    );
    // ...without claiming the host is reachable. Nothing in this daemon
    // opens the outbound connection, so saying the operator is done would
    // promise something it cannot see.
    expect(h.out).toContain(
      "Amika reports whether it can reach the host; this daemon does not.",
    );
  });

  it("`up` starts the daemon, then asks for the URL, retrying until valid", async () => {
    const { deps, out, err } = unregistered([
      "not a url",
      " https://abc.trycloudflare.com ",
    ]);
    expect(await runCli(["up"], deps)).toBe(0);
    // The daemon is running before the operator is asked to expose it.
    expect(deps.startInBackground.mock.invocationCallOrder[0]).toBeLessThan(
      deps.prompt!.mock.invocationCallOrder[0],
    );
    expect(deps.prompt).toHaveBeenCalledTimes(2);
    expect(err).toEqual(["Not an http(s) URL: not a url"]);
    expect(deps.setHostUrl.mock.calls[0][2]).toBe(
      "https://abc.trycloudflare.com",
    );
    expect(out.slice(1, 2)).toEqual([
      "amika-hostd started in the background on port 4000 (pid 77)",
    ]);
    expect(out.slice(4)).toEqual([
      "",
      EXPOSE,
      "Set the public URL of host builder to https://abc.trycloudflare.com",
    ]);
  });

  it("`up --fg` serves, then asks for the URL, then keeps serving", async () => {
    const { deps, out, server } = unregistered(["https://abc.ngrok.app"]);
    deps.shutdownSignal = shutdownLater();
    expect(await runCli(["up", "--fg"], deps)).toBe(0);
    expect(deps.startServer.mock.invocationCallOrder[0]).toBeLessThan(
      deps.prompt!.mock.invocationCallOrder[0],
    );
    expect(out.slice(1)).toEqual([
      "smolvm serving at http://127.0.0.1:23020 (pid 88); logs: /state/amika-hostd/log/smolvm.log",
      "amika-hostd listening on http://127.0.0.1:3020",
      "",
      EXPOSE.replaceAll("4000", "3020"),
      "Set the public URL of host builder to https://abc.ngrok.app",
      "Stopping smolvm (pid 88) and its machines",
    ]);
    expect(deps.shutdownSignal).toHaveBeenCalled();
    expect(server.close).toHaveBeenCalled();
  });

  it.each([[""], [undefined]])(
    "`up` keeps the daemon running when the prompt is skipped with %j",
    async (answer) => {
      const { deps, out } = unregistered([answer]);
      expect(await runCli(["up"], deps)).toBe(0);
      expect(deps.setHostUrl).not.toHaveBeenCalled();
      expect(out.at(-1)).toBe(`Skipped. ${LATER}`);
      expect(deps.startInBackground).toHaveBeenCalled();
    },
  );

  it("`up` leaves the background daemon running when the prompt is cancelled", async () => {
    const { deps, err } = unregistered();
    const prompt = vi.fn(async (_question: string): Promise<string> => {
      throw new PromptCancelled();
    });
    expect(await runCli(["up"], { ...deps, prompt })).toBe(130);
    expect(err).toEqual([
      `amika-hostd: cancelled; the daemon is still running. ${LATER}`,
    ]);
    expect(deps.startInBackground).toHaveBeenCalled();
    expect(deps.setHostUrl).not.toHaveBeenCalled();
  });

  it("`up --fg` stops the server when the prompt is cancelled", async () => {
    const { deps, err, server, release } = unregistered();
    const prompt = vi.fn(async (_question: string): Promise<string> => {
      throw new PromptCancelled();
    });
    const shutdownSignal = vi.fn(() => new Promise<void>(() => {}));
    expect(
      await runCli(["up", "--fg"], { ...deps, prompt, shutdownSignal }),
    ).toBe(130);
    expect(err).toEqual([
      `amika-hostd: cancelled; the daemon stopped. ${LATER}`,
    ]);
    expect(server.close).toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it("`up` without a terminal starts the daemon and explains how to finish", async () => {
    const { deps, out } = unregistered();
    expect(await runCli(["up"], deps)).toBe(0);
    expect(deps.startInBackground).toHaveBeenCalled();
    expect(out.slice(-2)).toEqual([EXPOSE, LATER]);
  });

  it.each([
    ["::1", "http://[::1]:3020"],
    ["0.0.0.0", "http://0.0.0.0:3020"],
  ])("`up --fg --host %s` prints a usable local URL", async (host, url) => {
    const { deps, out } = unregistered();
    expect(await runCli(["up", "--fg", "--host", host], deps)).toBe(0);
    expect(out[2]).toBe(`amika-hostd listening on ${url}`);
    expect(out[3]).toBe("");
    expect(out[4]).toContain(`expose ${url} to the internet`);
  });

  it("`up` with a registered URL starts the daemon and says where it is expected", async () => {
    const h = harness();
    const prompt = vi.fn(async () => "https://other.example");
    expect(await runCli(["up"], { ...h.deps, prompt })).toBe(0);
    expect(prompt).not.toHaveBeenCalled();
    expect(h.deps.setHostUrl).not.toHaveBeenCalled();
    expect(h.deps.startInBackground).toHaveBeenCalled();
    expect(h.out.at(-1)).toBe(
      "Amika reaches this host at https://builder.example.com; make sure it is exposed there and forwards to http://127.0.0.1:4000.",
    );
  });

  it("`up` reports a failed save and leaves the daemon running", async () => {
    const { deps, err } = unregistered(["https://abc.ngrok.app"]);
    deps.setHostUrl.mockRejectedValueOnce(
      new AmikaApiError("failed to set the host URL (HTTP 500)"),
    );
    expect(await runCli(["up"], deps)).toBe(1);
    expect(err).toEqual([
      "amika-hostd: failed to set the host URL (HTTP 500)",
      `The daemon is still running. ${LATER}`,
    ]);
    expect(deps.startInBackground).toHaveBeenCalled();
  });

  it("`up --fg` keeps serving after a failed save", async () => {
    const { deps, err, server } = unregistered(["https://abc.ngrok.app"]);
    deps.shutdownSignal = shutdownLater();
    deps.setHostUrl.mockRejectedValueOnce(
      new AmikaApiError("failed to set the host URL (HTTP 500)"),
    );
    expect(await runCli(["up", "--fg"], deps)).toBe(0);
    expect(err).toEqual([
      "amika-hostd: failed to set the host URL (HTTP 500)",
      "The daemon is still running. Run `amika-hostd register-url <url>` to complete registration.",
    ]);
    // Still serving after the failure: the server closed only on shutdown.
    expect(vi.mocked(server.close).mock.invocationCallOrder[0]).toBeGreaterThan(
      deps.setHostUrl.mock.invocationCallOrder[0],
    );
    expect(deps.shutdownSignal).toHaveBeenCalled();
    expect(server.close).toHaveBeenCalled();
  });
});

describe("enrolling a tunnel host", () => {
  const ENROLMENT = {
    credential: "amkht_b3JnXzE.s3cret",
    generation: 2,
    gateway_url: "wss://gateway.staging-amika.run/v2/host-tunnel",
    transport_mode: "tunnel" as const,
  };

  /** A host configured for tunnel mode at `/etc/amika-hostd`. */
  function tunnelHost() {
    const h = harness({ ...ENV, AMIKA_HOSTD_TRANSPORT: "tunnel" });
    h.deps.loadConfigFile.mockReturnValue({
      path: "/etc/amika-hostd/config.toml",
      contents: 'transport = "tunnel"',
    } as never);
    h.deps.registerHost.mockResolvedValue({ host: TUNNEL_HOST, created: true });
    const written: Array<[string, unknown]> = [];
    const enrol = vi.fn(async () => ENROLMENT);
    const deps = {
      ...h.deps,
      enrol,
      write: (file: string, record: unknown) => written.push([file, record]),
    };
    return { ...h, deps, enrol, written };
  }

  it("registers a new host in the tunnel, not as a listener", async () => {
    const h = tunnelHost();

    expect(await runCli(["up"], h.deps)).toBe(0);

    expect(h.deps.registerHost).toHaveBeenCalledTimes(1);
    expect(h.deps.registerHost).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ transportMode: "tunnel" }),
    );
    expect(h.deps.setHostTransport).not.toHaveBeenCalled();
  });

  it("switches a host Amika has as a listener, then enrols it", async () => {
    // A host registered before its config chose the tunnel. Amika refuses
    // to move it on registration, and refuses to enrol it while it listens.
    const h = tunnelHost();
    h.deps.registerHost.mockReset();
    h.deps.registerHost
      .mockRejectedValueOnce(
        new HostTransportConflictError("failed to register the host"),
      )
      .mockResolvedValueOnce({ host: NEW_HOST, created: false });

    expect(await runCli(["up"], h.deps)).toBe(0);

    // Asked again without a transport, to learn which host it is.
    const calls = h.deps.registerHost.mock.calls as unknown as Array<
      [unknown, Record<string, unknown>]
    >;
    expect(calls[0]![1]).toHaveProperty("transportMode", "tunnel");
    expect(calls[1]![1]).not.toHaveProperty("transportMode");
    expect(h.deps.setHostTransport).toHaveBeenCalledWith(
      { apiUrl: "https://app.amika.dev", apiKey: "api-key" },
      NEW_HOST,
      "tunnel",
    );
    expect(h.out).toContain("Switched host builder from listen to tunnel mode");
    expect(h.deps.setHostTransport.mock.invocationCallOrder[0]).toBeLessThan(
      h.enrol.mock.invocationCallOrder[0]!,
    );
  });

  it("does not retry a registration refused for another reason", async () => {
    const h = tunnelHost();
    h.deps.registerHost.mockReset();
    h.deps.registerHost.mockRejectedValueOnce(
      new AmikaApiError("failed to register the host (forbidden: no)"),
    );

    expect(await runCli(["up"], h.deps)).toBe(1);

    expect(h.deps.registerHost).toHaveBeenCalledTimes(1);
    expect(h.deps.setHostTransport).not.toHaveBeenCalled();
    expect(h.enrol).not.toHaveBeenCalled();
  });

  it("enrols on `up`, after registering, whatever setup did", async () => {
    // A host set up fresh never rotates its key, and enrolment used to
    // ride on the rotation, so such a host never got a credential.
    const h = tunnelHost();

    expect(await runCli(["up"], h.deps)).toBe(0);

    expect(h.enrol).toHaveBeenCalledTimes(1);
    expect(h.deps.registerHost.mock.invocationCallOrder[0]).toBeLessThan(
      h.enrol.mock.invocationCallOrder[0]!,
    );
    expect(h.written).toEqual([
      [
        "/etc/amika-hostd/tunnel-enrolment.json",
        {
          hostId: TUNNEL_HOST.id,
          generation: 2,
          gatewayUrl: ENROLMENT.gateway_url,
        },
      ],
    ]);
    expect(h.deps.attachmentCredential.get()).toBe(ENROLMENT.credential);
  });

  it("puts the record beside the config it loaded, not the first candidate", async () => {
    // An install loaded from `/etc/amika-hostd/config.toml` must find its
    // record there; the first candidate is a user-config path.
    const h = tunnelHost();

    await runCli(["up"], h.deps);

    expect(h.written[0]![0]).toBe("/etc/amika-hostd/tunnel-enrolment.json");
  });

  it("does not enrol a listening host", async () => {
    // Enrolment mints a credential; on a host that binds a port nothing
    // would use it.
    const h = harness();
    const enrol = vi.fn(async () => ENROLMENT);

    expect(await runCli(["up"], { ...h.deps, enrol, write: () => {} })).toBe(0);

    expect(enrol).not.toHaveBeenCalled();
  });

  it("fails `up` on a failed enrolment, and leaves the secret key alone", async () => {
    // Enrolment is apart from the secret key's rotation, so its failure
    // cannot roll back a key Amika already took.
    const h = tunnelHost();
    h.enrol.mockRejectedValueOnce(
      new AmikaApiError("enrolment failed (HTTP 500)"),
    );

    expect(await runCli(["up"], h.deps)).toBe(1);

    expect(h.deps.keychainSecret.set).not.toHaveBeenCalled();
    expect(h.deps.startInBackground).not.toHaveBeenCalled();
  });

  it("serves the same features over the tunnel as over a port", async () => {
    // Snapshots, and pre-pull's throwaway machines kept out of the list,
    // are what the daemon serves, not how it is reached.
    const h = tunnelHost();

    await runCli(["serve", "--smolvm"], h.deps);

    const calls = h.deps.startTunnel.mock.calls as unknown as Array<
      [unknown, unknown, unknown, unknown, Record<string, unknown>]
    >;
    const options = calls[0]![4];
    expect(options.snapshots).toBeDefined();
    expect(options.hiddenMachines).toEqual(expect.any(Function));
    expect(options.servicesFile).toEqual(expect.any(String));
  });
});

describe("a tunnel daemon", () => {
  /** A harness whose config chooses the tunnel. */
  function tunnelled() {
    const h = harness({ ...ENV, AMIKA_HOSTD_TRANSPORT: "tunnel" });
    return h;
  }

  it("is handed its credential by `up`, and says it is not on a port", async () => {
    // The detached child has no one to answer a keychain prompt, so `up`
    // reads the credential and sends it with the secret key. A tunnel
    // daemon reports no port, and the message must not say "port undefined".
    const h = tunnelled();
    h.deps.registerHost.mockResolvedValue({ host: TUNNEL_HOST, created: true });
    h.deps.startInBackground.mockResolvedValue({ pid: 77 } as never);
    const deps = {
      ...h.deps,
      enrol: vi.fn(async () => ({
        credential: "amkht_b3JnXzE.s3cret",
        generation: 1,
        gateway_url: "wss://gateway.example/v2/host-tunnel",
        transport_mode: "tunnel" as const,
      })),
      write: () => {},
    };

    expect(await runCli(["up"], deps)).toBe(0);

    const background = h.deps.startInBackground.mock.calls as unknown as Array<
      [unknown, unknown, Record<string, unknown>]
    >;
    expect(background[0]![2]).toMatchObject({
      secretKey: SECRET,
      attachmentCredential: "amkht_b3JnXzE.s3cret",
    });
    expect(h.out).toContain(
      "amika-hostd started in the background over a tunnel (pid 77)",
    );
  });

  it("never opens the secret store when `up` started it", async () => {
    const h = tunnelled();
    const receiveSecrets = vi.fn(async () => ({
      secretKey: SECRET,
      attachmentCredential: "handed-credential",
    }));

    await runCli(["serve", "--secret-key-from-up"], {
      ...h.deps,
      receiveSecrets,
    });

    expect(h.deps.openSecrets).not.toHaveBeenCalled();
    const calls = h.deps.startTunnel.mock.calls as unknown as Array<
      [unknown, unknown, { attachmentCredential: { get(): unknown } }]
    >;
    expect(calls[0]![2].attachmentCredential.get()).toBe("handed-credential");
  });

  it("logs what the tunnel does for as long as it runs", async () => {
    // A gateway that later refuses this host stops the tunnel for good
    // while the daemon runs on; without this nothing says why.
    const h = tunnelled();

    await runCli(["serve"], h.deps);

    const calls = h.deps.startTunnel.mock.calls as unknown as Array<
      [unknown, unknown, unknown, unknown, { onEvent?: (e: unknown) => void }]
    >;
    calls[0]![4].onEvent?.({ type: "rejected", reason: "credential revoked" });
    calls[0]![4].onEvent?.({
      type: "waiting",
      attempt: 2,
      delayMs: 4_000,
      reason: "connection refused",
    });
    expect(h.err).toContain(
      "amika-hostd: the gateway refused this host and it will not retry: credential revoked",
    );
    expect(h.err).toContain(
      "amika-hostd: reconnecting to the gateway in 4s (attempt 2): connection refused",
    );
  });

  it("stops at once when shut down while the gateway is unreachable", async () => {
    // Waiting out the attach timeout would keep a foreground daemon alive
    // for half a minute after Ctrl-C.
    const h = tunnelled();
    const close = vi.fn(async () => {});
    h.deps.startTunnel.mockReturnValue({
      whenAttached: () => new Promise<never>(() => {}),
      close,
    });
    h.deps.shutdownSignal.mockReturnValue(Promise.resolve());

    const started = Date.now();
    expect(await runCli(["serve"], h.deps)).toBe(0);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(close).toHaveBeenCalled();
  });
});

describe("starting an enrolled tunnel host without an API key", () => {
  // After a reboot, an end-user's app may have no token to hand hostd, and
  // hostd keeps none of its own: an enrolled host must start from what the
  // last `up` with a key stored.
  const CREDENTIAL = "amkht_b3JnXzE.s3cret";
  const { AMIKA_API_KEY: _apiKey, ...NO_KEY } = ENV;

  /**
   * A host whose config, at a real path, says `transport`, with the
   * enrolment record beside it when `enrolled`, and the credential in the
   * store when `credential`. No API key anywhere.
   */
  function storedHost({
    transport = "tunnel",
    enrolled = true,
    credential = true,
  }: {
    transport?: "tunnel" | "listen";
    enrolled?: boolean;
    credential?: boolean;
  } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "amika-hostd-"));
    const h = harness({ ...NO_KEY, AMIKA_HOSTD_TRANSPORT: transport });
    h.deps.loadConfigFile.mockReturnValue({
      path: path.join(dir, "config.toml"),
      contents: `transport = "${transport}"`,
    });
    if (enrolled) {
      writeFileSync(
        path.join(dir, "tunnel-enrolment.json"),
        JSON.stringify({
          host_id: "host_1",
          generation: 2,
          gateway_url: "wss://gateway.example/v2/host-tunnel",
        }),
      );
    }
    if (credential) h.deps.attachmentCredential.value = CREDENTIAL;
    h.deps.startInBackground.mockResolvedValue({ pid: 77 } as never);
    const enrol = vi.fn();
    return { ...h, deps: { ...h.deps, enrol, write: vi.fn() }, enrol };
  }

  it("starts the daemon without calling Amika", async () => {
    const h = storedHost();

    expect(await runCli(["up"], h.deps)).toBe(0);

    expect(h.deps.registerHost).not.toHaveBeenCalled();
    expect(h.deps.setHostReport).not.toHaveBeenCalled();
    expect(h.deps.setHostTransport).not.toHaveBeenCalled();
    expect(h.enrol).not.toHaveBeenCalled();
    // The same handover as any `up`: secrets over IPC, none in the env.
    const background = h.deps.startInBackground.mock.calls as unknown as Array<
      [string[], unknown, { env: NodeJS.ProcessEnv } & Record<string, unknown>]
    >;
    expect(background[0]![2]).toMatchObject({
      secretKey: SECRET,
      attachmentCredential: CREDENTIAL,
    });
    expect(background[0]![2].env).not.toHaveProperty("AMIKA_HOSTD_SECRET_KEY");
    expect(h.out).toContain(
      "No Amika API key, so this host started from its stored tunnel enrolment without contacting Amika.",
    );
    expect(h.out).toContain(
      "Config changes (sizes, runtimes, transport) were not sent to Amika; the next `amika-hostd up` with an API key sends them.",
    );
  });

  it("does not run setup at a terminal", async () => {
    const h = storedHost();
    const prompt = vi.fn(async () => undefined);
    const promptSecret = vi.fn(async () => undefined);

    expect(await runCli(["up"], { ...h.deps, prompt, promptSecret })).toBe(0);

    expect(prompt).not.toHaveBeenCalled();
    expect(promptSecret).not.toHaveBeenCalled();
    expect(h.out).not.toContain(
      "amika-hostd is not set up yet, so running setup first.",
    );
    expect(h.deps.startInBackground).toHaveBeenCalledTimes(1);
  });

  it("still needs a key for a listening host", async () => {
    const h = storedHost({ transport: "listen" });

    expect(await runCli(["up"], h.deps)).toBe(1);

    expect(h.err.join("\n")).toMatch(
      /^amika-hostd: Missing required configuration:\n.*API key/,
    );
    expect(h.deps.startInBackground).not.toHaveBeenCalled();
  });

  it("still needs a key for a host never enrolled", async () => {
    const h = storedHost({ enrolled: false });

    expect(await runCli(["up"], h.deps)).toBe(1);

    expect(h.err.join("\n")).toMatch(
      /^amika-hostd: Missing required configuration:\n.*API key/,
    );
    expect(h.deps.startInBackground).not.toHaveBeenCalled();
  });

  it("still needs a key when the credential is gone", async () => {
    const h = storedHost({ credential: false });

    expect(await runCli(["up"], h.deps)).toBe(1);

    expect(h.err.join("\n")).toMatch(/API key/);
    expect(h.deps.startInBackground).not.toHaveBeenCalled();
  });

  // Setup supplies the secret key, so a host without one goes the way of
  // an unset-up host rather than failing on the secret key alone.
  it("still needs a key when the secret key is gone", async () => {
    const h = storedHost();
    const { AMIKA_HOSTD_SECRET_KEY: _secret, ...env } = h.deps.env;

    expect(await runCli(["up"], { ...h.deps, env })).toBe(1);

    expect(h.err.join("\n")).toMatch(
      /^amika-hostd: Missing required configuration:\n.*API key/,
    );
    expect(h.deps.startInBackground).not.toHaveBeenCalled();
  });

  it("registers and enrols as before when a key is set", async () => {
    const h = storedHost();
    h.deps.registerHost.mockResolvedValue({ host: TUNNEL_HOST, created: true });
    h.enrol.mockResolvedValue({
      credential: CREDENTIAL,
      generation: 2,
      gateway_url: "wss://gateway.example/v2/host-tunnel",
      transport_mode: "tunnel" as const,
    });
    const deps = {
      ...h.deps,
      env: { ...h.deps.env, AMIKA_API_KEY: "api-key" },
    };

    expect(await runCli(["up"], deps)).toBe(0);

    expect(h.deps.registerHost).toHaveBeenCalledTimes(1);
    expect(h.enrol).toHaveBeenCalledTimes(1);
    expect(h.out.some((line) => line.includes("stored tunnel enrolment"))).toBe(
      false,
    );
  });
});

describe("managing smolvm", () => {
  it("`up --fg` starts smolvm before serving and stops it after", async () => {
    const { deps, server, release, smolvm } = harness({
      ...ENV,
      AMIKA_HOSTD_SECRET_KEY: undefined,
      AMIKA_SECRET_KEY: SECRET,
      SMOL_API_URL: "http://127.0.0.1:9090",
      OTHER: "kept",
    });
    expect(await runCli(["up", "--fg"], deps)).toBe(0);
    const [url, paths, env] = deps.startSmolvm.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:9090");
    expect(paths.smolvmPidFile).toBe("/state/amika-hostd/smolvm.pid");
    // smolvm needs neither the API key nor the secret key.
    expect(env).not.toHaveProperty("AMIKA_API_KEY");
    expect(env).not.toHaveProperty("AMIKA_SECRET_KEY");
    expect(env.OTHER).toBe("kept");
    const order = (fn: { mock: { invocationCallOrder: number[] } }) =>
      fn.mock.invocationCallOrder[0];
    expect(order(deps.startSmolvm)).toBeLessThan(order(deps.startServer));
    expect(order(vi.mocked(server.close))).toBeLessThan(
      order(vi.mocked(smolvm.stop)),
    );
    expect(order(vi.mocked(smolvm.stop))).toBeLessThan(order(release));
  });

  it("forwards to the port smolvm ended up on", async () => {
    const { deps, out, smolvm } = harness();
    smolvm.apiUrl = "http://127.0.0.1:23021";
    expect(await smolvmUrl(["serve", "--smolvm"], deps)).toBe(
      "http://127.0.0.1:23021/api/v1/machines",
    );
    expect(deps.startServer).toHaveBeenCalledWith(
      expect.objectContaining({ smolApiUrl: "http://127.0.0.1:23021" }),
      expect.anything(),
      expect.anything(),
    );
    expect(out[0]).toBe(
      "smolvm serving at http://127.0.0.1:23021 (pid 88); logs: /state/amika-hostd/log/smolvm.log",
    );
  });

  it("`up --fg` runs machines on the smolvm it started", async () => {
    const { deps, smolvm } = harness({
      ...ENV,
      SMOL_API_URL: "http://127.0.0.1:9090",
    });
    smolvm.apiUrl = "http://127.0.0.1:9091";
    expect(await smolvmUrl(["up", "--fg"], deps)).toBe(
      "http://127.0.0.1:9091/api/v1/machines",
    );
  });

  it("plain `serve` forwards to SMOL_API_URL or the fixed default", async () => {
    const { deps } = harness();
    expect(await smolvmUrl(["serve"], deps)).toBe(
      "http://127.0.0.1:23020/api/v1/machines",
    );
    expect(deps.startServer.mock.calls[0][0].smolApiUrl).toBeUndefined();

    const custom = harness({ ...ENV, SMOL_API_URL: "http://127.0.0.1:9090" });
    expect(await smolvmUrl(["serve"], custom.deps)).toBe(
      "http://127.0.0.1:9090/api/v1/machines",
    );
  });

  it("starts smolvm for `serve` only with --smolvm", async () => {
    const { deps } = harness();
    await runCli(["serve"], deps);
    expect(deps.startSmolvm).not.toHaveBeenCalled();
    await runCli(["serve", "--smolvm"], deps);
    expect(deps.startSmolvm).toHaveBeenCalledTimes(1);
  });

  it("serves nothing and releases the pidfile when smolvm cannot start", async () => {
    const { deps, err, release } = harness();
    deps.startSmolvm.mockRejectedValueOnce(
      new DaemonError("smolvm not found on PATH"),
    );
    expect(await runCli(["serve", "--smolvm"], deps)).toBe(1);
    expect(err).toEqual(["amika-hostd: smolvm not found on PATH"]);
    expect(deps.startServer).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it("stops smolvm when the daemon cannot listen", async () => {
    const { deps, release, smolvm } = harness();
    deps.startServer.mockRejectedValueOnce(
      Object.assign(new Error("in use"), { code: "EADDRINUSE" }),
    );
    expect(await runCli(["serve", "--smolvm"], deps)).toBe(1);
    expect(smolvm.stop).toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it("stops serving when smolvm exits on its own", async () => {
    const { deps, err, server, smolvm, smolvmExit } = harness();
    deps.shutdownSignal = vi.fn(() => new Promise<void>(() => {}));
    const cli = runCli(["serve", "--smolvm"], deps);
    await vi.waitFor(() => expect(deps.notifyReady).toHaveBeenCalled());
    smolvmExit("exited with code 1");
    expect(await cli).toBe(1);
    expect(err).toEqual([
      "amika-hostd: smolvm exited with code 1, so amika-hostd stopped too; see /state/amika-hostd/log/smolvm.log",
    ]);
    expect(server.close).toHaveBeenCalled();
    // It is already gone, so there is nothing to stop.
    expect(smolvm.stop).not.toHaveBeenCalled();
  });

  it("stops smolvm, without serving, when signalled while it starts", async () => {
    const { deps, smolvm, release } = harness();
    let signal: () => void = () => {};
    deps.shutdownSignal = vi.fn(
      () => new Promise<void>((resolve) => (signal = resolve)),
    );
    // The signal arrives while smolvm is starting, which then returns early.
    deps.startSmolvm.mockImplementationOnce(
      async (_url, _paths, _env, options) => {
        signal();
        await vi.waitFor(() => expect(options?.signal?.aborted).toBe(true));
        return smolvm;
      },
    );
    expect(await runCli(["serve", "--smolvm"], deps)).toBe(0);
    expect(deps.startServer).not.toHaveBeenCalled();
    expect(deps.notifyReady).not.toHaveBeenCalled();
    expect(smolvm.stop).toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it("serves nothing when signalled before smolvm is spawned", async () => {
    const { deps, out, release } = harness();
    let signal: () => void = () => {};
    deps.shutdownSignal = vi.fn(
      () => new Promise<void>((resolve) => (signal = resolve)),
    );
    // Signalled during the port scan: no smolvm was ever started.
    deps.startSmolvm.mockImplementationOnce(
      async (_url, _paths, _env, options) => {
        signal();
        await vi.waitFor(() => expect(options?.signal?.aborted).toBe(true));
        return undefined;
      },
    );
    expect(await runCli(["serve", "--smolvm"], deps)).toBe(0);
    expect(deps.startServer).not.toHaveBeenCalled();
    expect(deps.notifyReady).not.toHaveBeenCalled();
    expect(out).toEqual([]);
    expect(release).toHaveBeenCalled();
  });

  it("says so when smolvm is still stopping its machines", async () => {
    const { deps, err, smolvm } = harness();
    vi.mocked(smolvm.stop).mockResolvedValueOnce(false);
    expect(await runCli(["serve", "--smolvm"], deps)).toBe(0);
    expect(err).toEqual([
      "amika-hostd: smolvm (pid 88) is still stopping its machines; `amika-hostd down` waits for it",
    ]);
  });
});

describe("pre-pulling images", () => {
  const IMAGES = `[presets.coder.runtimes.smol]
image = "ghcr.io/gofixpoint/amika-coder:latest"
[presets.alias.runtimes.smol]
image = "ghcr.io/gofixpoint/amika-coder:latest"
[presets.coder-plus-docker.runtimes.smol]
image = "ghcr.io/gofixpoint/amika-coder-plus-docker:latest"
`;

  /** A harness with a real state directory and `contents` as its config. */
  function configured(contents = IMAGES) {
    const state = mkdtempSync(path.join(tmpdir(), "amika-hostd-"));
    const h = harness({ ...ENV, XDG_STATE_HOME: state });
    h.deps.loadConfigFile.mockReturnValue({
      path: "/etc/amika-hostd/config.toml",
      contents,
    });
    return {
      ...h,
      prepullFile: path.join(state, "amika-hostd", "prepull.json"),
    };
  }

  it("`up` says which images the daemon downloads, after it starts", async () => {
    const { deps, out } = configured();
    expect(await runCli(["up"], deps)).toBe(0);
    const start = out.indexOf(
      "Downloading this host's rig images in the background:",
    );
    expect(start).toBeGreaterThan(
      out.indexOf(
        "amika-hostd started in the background on port 4000 (pid 77)",
      ),
    );
    expect(out.slice(start + 1, start + 3)).toEqual([
      "  coder, alias       ghcr.io/gofixpoint/amika-coder:latest",
      "  coder-plus-docker  ghcr.io/gofixpoint/amika-coder-plus-docker:latest",
    ]);
    expect(out).toContain(`Progress: ${daemonPaths(deps.env).logFile}`);
  });

  it("`up` says nothing of images already pulled, and names only new ones", async () => {
    const { deps, out, prepullFile } = configured();
    mkdirSync(path.dirname(prepullFile), { recursive: true });
    writeFileSync(
      prepullFile,
      JSON.stringify({ images: ["ghcr.io/gofixpoint/amika-coder:latest"] }),
    );
    expect(await runCli(["up"], deps)).toBe(0);
    expect(out).toContain(
      "  coder-plus-docker  ghcr.io/gofixpoint/amika-coder-plus-docker:latest",
    );
    expect(out.join("\n")).not.toContain("amika-coder:latest");

    writeFileSync(
      prepullFile,
      JSON.stringify({
        images: [
          "ghcr.io/gofixpoint/amika-coder:latest",
          "ghcr.io/gofixpoint/amika-coder-plus-docker:latest",
        ],
      }),
    );
    const again = configured();
    again.deps.env = deps.env;
    expect(await runCli(["up"], again.deps)).toBe(0);
    expect(again.out.join("\n")).not.toContain("Downloading");
  });

  it("the daemon pre-pulls on the smolvm it started, once it is ready", async () => {
    const { deps, smolvm, prepullFile } = configured();
    smolvm.apiUrl = "http://127.0.0.1:23021";
    expect(await runCli(["up", "--fg"], deps)).toBe(0);
    expect(deps.prepull).toHaveBeenCalledWith("http://127.0.0.1:23021", {
      images: {
        coder: "ghcr.io/gofixpoint/amika-coder:latest",
        alias: "ghcr.io/gofixpoint/amika-coder:latest",
        "coder-plus-docker":
          "ghcr.io/gofixpoint/amika-coder-plus-docker:latest",
      },
      stateFile: prepullFile,
      out: deps.out,
      err: deps.err,
      signal: expect.any(AbortSignal),
      used: expect.any(Set),
      pulling: expect.any(Set),
    });
    // The machine API reads the images being downloaded from the very set
    // the pre-pull fills.
    const { pulling } = deps.prepull.mock.calls[0][1];
    expect(deps.startServer.mock.calls[0][2]?.pullingImages?.()).toBe(pulling);
    expect(deps.prepull.mock.invocationCallOrder[0]).toBeGreaterThan(
      deps.notifyReady.mock.invocationCallOrder[0],
    );
    // Stopping the daemon stops the pre-pull before its next image.
    expect(deps.prepull.mock.calls[0][1].signal?.aborted).toBe(true);
  });

  it("`up --fg` says progress follows in the terminal, not the log", async () => {
    const { deps, out } = configured();
    expect(await runCli(["up", "--fg"], deps)).toBe(0);
    expect(out).toContain("Progress is reported below.");
    expect(out.join("\n")).not.toContain("Progress: ");
  });

  it("stops the pre-pull when smolvm exits, not only on a signal", async () => {
    const { deps, smolvmExit } = configured();
    // No shutdown signal: smolvm exiting stops the daemon instead.
    deps.shutdownSignal.mockReturnValue(new Promise(() => {}));
    deps.prepull.mockImplementation(async () =>
      smolvmExit("exited with code 1"),
    );
    expect(await runCli(["up", "--fg"], deps)).toBe(1);
    expect(deps.prepull.mock.calls[0][1].signal?.aborted).toBe(true);
  });

  it("reports a pre-pull that fails, and keeps serving", async () => {
    const { deps, err, server } = configured();
    deps.prepull.mockRejectedValue(new Error("stdout closed"));
    expect(await runCli(["up", "--fg"], deps)).toBe(0);
    expect(err).toContain(
      "amika-hostd: pre-pulling images stopped: stdout closed",
    );
    expect(server.close).toHaveBeenCalled();
  });

  it("asks smolvm its version without either secret in its environment", async () => {
    const { deps } = configured();
    expect(await runCli(["up"], deps)).toBe(0);
    const [env] = deps.smolvmVersion.mock.calls[0];
    expect(env).not.toHaveProperty("AMIKA_API_KEY");
    expect(env).not.toHaveProperty("AMIKA_HOSTD_SECRET_KEY");
    expect(env.XDG_STATE_HOME).toBe(deps.env.XDG_STATE_HOME);
  });

  it("hides every throwaway machine the pre-pull used, and any left recorded", async () => {
    const { deps, prepullFile } = configured();
    mkdirSync(path.dirname(prepullFile), { recursive: true });
    writeFileSync(
      prepullFile,
      JSON.stringify({ images: [], machines: ["amika-hostd-prepull-left"] }),
    );
    // A name used and already deleted, as the pre-pull reports it.
    deps.prepull.mockImplementation(async (_url, { used }) => {
      used?.add("amika-hostd-prepull-done");
    });
    expect(await runCli(["up", "--fg"], deps)).toBe(0);
    const { hiddenMachines } = deps.startServer.mock.calls[0][2] ?? {};
    expect(hiddenMachines?.()).toEqual(
      new Set(["amika-hostd-prepull-done", "amika-hostd-prepull-left"]),
    );
  });

  it("plain `serve` runs no smolvm, so pre-pulls nothing", async () => {
    const { deps } = configured();
    expect(await runCli(["serve"], deps)).toBe(0);
    expect(deps.prepull).not.toHaveBeenCalled();
  });

  it("`up` warns about sizes whose rigs smolvm cannot start from its cache", async () => {
    const { deps, err } = configured(`[sizes.tiny]
vcpus = 1
memory_gib = 2
disk_gib = 10

[sizes.small]
vcpus = 2
memory_gib = 4
disk_gib = 16

[sizes.medium]
vcpus = 4
memory_gib = 8
disk_gib = 20
`);
    expect(await runCli(["up"], deps)).toBe(0);
    expect(err).toContain(
      "amika-hostd: rigs of size tiny (10 GiB), small (16 GiB) download their image on every create, since smolvm caches images only for disks of at least 20 GiB; set disk_gib = 20 or more in /etc/amika-hostd/config.toml to start them from the cache.",
    );
  });

  it("`up` warns about a smolvm older than its image cache needs", async () => {
    const { deps, err } = configured();
    deps.smolvmVersion.mockResolvedValue("1.23.7");
    expect(await runCli(["up"], deps)).toBe(0);
    expect(err).toContainEqual(
      expect.stringContaining(
        "amika-hostd: smolvm 1.23.7 is older than 1.24.0",
      ),
    );
  });

  it.each(["1.24.0", "1.25.1", undefined])(
    "`up` does not warn about smolvm %s",
    async (version) => {
      const { deps, err } = configured();
      deps.smolvmVersion.mockResolvedValue(version);
      expect(await runCli(["up"], deps)).toBe(0);
      expect(err).toEqual([]);
    },
  );
});

describe("down", () => {
  /** A state directory whose pidfiles name a daemon and a smolvm. */
  function running() {
    const dir = pidDir();
    writeFileSync(path.join(dir, "amika-hostd", "smolvm.pid"), "888888\n");
    writeFileSync(
      path.join(dir, "amika-hostd", "smolvm.url"),
      "http://127.0.0.1:23020\n",
    );
    const h = harness({ XDG_STATE_HOME: dir });
    return { ...h, dir };
  }

  it("says so when nothing is running", async () => {
    const { deps, out } = harness();
    expect(await runCli(["down"], deps)).toBe(0);
    expect(out).toEqual(["amika-hostd is not running"]);
    expect(deps.stopProcess).not.toHaveBeenCalled();
  });

  it("stops the daemon, which stops its smolvm", async () => {
    const { deps, out } = running();
    deps.isRunning.mockReturnValue(true);
    expect(await runCli(["down"], deps)).toBe(0);
    expect(deps.stopProcess).toHaveBeenCalledTimes(1);
    expect(deps.stopProcess.mock.calls[0]).toEqual([
      999999,
      deps.isRunning,
      { timeoutMs: expect.any(Number) },
    ]);
    expect(out).toEqual([
      "Stopping amika-hostd (pid 999999)",
      "Stopped amika-hostd",
    ]);
  });

  it("stops a smolvm the daemon left behind", async () => {
    const { deps, out, dir } = running();
    deps.isSmolvmRunning.mockReturnValue(true);
    expect(await runCli(["down"], deps)).toBe(0);
    expect(deps.stopProcess.mock.calls.map((call) => call[0])).toEqual([
      888888,
    ]);
    expect(out).toEqual([
      "Stopping smolvm (pid 888888) and its machines",
      "Stopped smolvm",
    ]);
    // No daemon is left to remove its pidfile or URL file.
    expect(existsSync(path.join(dir, "amika-hostd", "smolvm.pid"))).toBe(false);
    expect(existsSync(path.join(dir, "amika-hostd", "smolvm.url"))).toBe(false);
  });

  it("stops an amikad a crashed daemon left behind", async () => {
    const { deps, out, dir } = running();
    writeFileSync(path.join(dir, "amika-hostd", "amikad.pid"), "777777\n");
    deps.isAmikadRunning.mockReturnValue(true);
    expect(await runCli(["down"], deps)).toBe(0);
    expect(deps.stopProcess.mock.calls.map((call) => call[0])).toEqual([
      777777,
    ]);
    expect(out).toEqual(["Stopping amikad (pid 777777)", "Stopped amikad"]);
    expect(existsSync(path.join(dir, "amika-hostd", "amikad.pid"))).toBe(false);
  });

  it("removes smolvm files a dead run left behind", async () => {
    const { deps, out, dir } = running();
    // Far above any real pid, so certainly not running.
    writeFileSync(path.join(dir, "amika-hostd", "smolvm.pid"), "999999999\n");
    expect(await runCli(["down"], deps)).toBe(0);
    expect(deps.stopProcess).not.toHaveBeenCalled();
    expect(out).toEqual(["amika-hostd is not running"]);
    expect(existsSync(path.join(dir, "amika-hostd", "smolvm.pid"))).toBe(false);
    expect(existsSync(path.join(dir, "amika-hostd", "smolvm.url"))).toBe(false);
  });

  it("leaves a pidfile naming another live process, and says so", async () => {
    const dir = pidDir();
    writeFileSync(
      path.join(dir, "amika-hostd", "amika-hostd.pid"),
      `${process.pid}\n`,
    );
    const { deps, out, err } = harness({ XDG_STATE_HOME: dir });
    expect(await runCli(["down"], deps)).toBe(0);
    expect(deps.stopProcess).not.toHaveBeenCalled();
    expect(out).toEqual(["amika-hostd is not running"]);
    if (!existsSync(`/proc/${process.pid}/cmdline`)) {
      expect(err[0]).toMatch(/names pid \d+, which is not amika-hostd/);
    }
  });

  it("fails when the daemon does not exit", async () => {
    const { deps, err, dir } = running();
    deps.isRunning.mockReturnValue(true);
    deps.stopProcess.mockResolvedValueOnce(false);
    expect(await runCli(["down"], deps)).toBe(1);
    expect(err).toEqual([
      `amika-hostd: amika-hostd (pid 999999) did not exit within 70s; see ${path.join(dir, "amika-hostd", "log", "amika-hostd.log")}`,
    ]);
  });

  it("does not need a valid configuration", async () => {
    const { deps } = harness();
    deps.loadConfigFile.mockReturnValue({
      path: "/etc/amika-hostd/config.toml",
      contents: "not toml [",
    });
    expect(await runCli(["down"], deps)).toBe(0);
  });
});

describe("capabilities get", () => {
  function withConfig(contents: string) {
    const h = harness();
    h.deps.loadConfigFile.mockReturnValue({
      path: "/config/amika-hostd/config.toml",
      contents,
    });
    return h;
  }
  const CONFIG = `
[sizes.m]
vcpus = 4
memory_gib = 8
disk_gib = 20
[runtimes.smol]
max_running = 4
[presets.coder.runtimes.smol]
image = "ghcr.io/gofixpoint/amika-coder:latest"
`;

  it("prints the report the config gives, as JSON for agents", async () => {
    const { deps, out } = withConfig(CONFIG);
    expect(await runCli(["capabilities", "get", "--json"], deps)).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({
      runtimes: {
        smol: {
          kind: "vm",
          os: "linux",
          max_running: 4,
          sizes: { m: { vcpus: 4, memory_gib: 8, disk_gib: 20 } },
        },
      },
      presets: {
        coder: { os: "linux", default_runtime: "smol", runtimes: ["smol"] },
      },
    });
  });

  it("prints it for a person", async () => {
    const { deps, out } = withConfig(CONFIG);
    expect(await runCli(["capabilities", "get"], deps)).toBe(0);
    expect(out).toContain("  coder  linux, on smol (default smol)");
    expect(out).toContain("    sizes: m (4 vCPU, 8 GiB, 20 GiB disk)");
  });

  it("refuses a runtime this machine cannot run, as `up` would", async () => {
    const { deps, err } = withConfig(
      `[runtimes.lume]\nstorage_dir = "/srv/lume"`,
    );
    expect(
      await runCli(["capabilities", "get"], {
        ...deps,
        platform: hostPlatformFor("linux", SMOL_READY),
      }),
    ).toBe(1);
    expect(err.join("\n")).toContain("runtime lume cannot run on this machine");
  });

  it("takes --json only with capabilities", async () => {
    const { deps } = harness();
    expect(await runCli(["status", "--json"], deps)).toBe(2);
  });
});

describe("reloading runtimes", () => {
  const BASE = `
[presets.coder.runtimes.smol]
image = "ghcr.io/gofixpoint/amika-coder:latest"
`;
  const MAC = hostPlatformFor("darwin", {
    ...SMOL_READY,
    arch: () => "arm64",
  } as never);

  /** A harness with a real state directory, a config file, and a Mac. */
  function reloadable(contents = BASE) {
    const state = mkdtempSync(path.join(tmpdir(), "amika-hostd-reload-"));
    const h = harness({ ...ENV, XDG_STATE_HOME: state, HOME: state });
    const files = { config: contents };
    const paths = daemonPaths(h.deps.env);
    mkdirSync(path.dirname(paths.pidFile), { recursive: true });
    const lume = {
      list: vi.fn(async () => []),
      create: vi.fn(async (m: { name: string }) => ({
        name: m.name,
        state: "running",
        cpus: 2,
        memoryMb: 4096,
        ports: [],
      })),
      shutdown: vi.fn(async () => {}),
    };
    const deps = {
      ...h.deps,
      platform: MAC,
      loadConfigFile: vi.fn(() => ({
        path: "/config/amika-hostd/config.toml",
        contents: files.config,
      })),
      writeConfigFile: vi.fn((_file: string, contents: string) => {
        files.config = contents;
      }),
      smolRuntime: () =>
        ({ list: async () => [] }) as unknown as MachineRuntime,
      lumeRuntime: vi.fn(() => lume as never),
      findLume: () => "/usr/local/bin/lume",
      installLume: vi.fn(async () => {}),
      // Lume has every image unless a test says otherwise.
      missingMacosImages: vi.fn(async (): Promise<string[]> => []),
      buildMacosImages: vi.fn(async (_options: BackgroundImageOptions) => {}),
    };
    return { ...h, deps, files, paths, lume };
  }

  it("`reload` refuses an invalid config without signalling the daemon", async () => {
    const { deps, err } = reloadable(`[runtimes.docker]`);
    const kill = vi.fn();
    expect(await runCli(["reload"], { ...deps, kill })).toBe(1);
    expect(err.join("\n")).toContain('unknown runtime "docker"');
    expect(kill).not.toHaveBeenCalled();
  });

  it("`reload` says when no daemon runs", async () => {
    const { deps, err } = reloadable();
    expect(await runCli(["reload"], deps)).toBe(3);
    expect(err.join("\n")).toContain("amika-hostd is not running");
  });

  it("`reload` signals the daemon and prints the result it writes", async () => {
    const { deps, out, err, paths } = reloadable();
    writeFileSync(paths.pidFile, "4242\n");
    const result = (ok: boolean, seq: number) =>
      writeFileSync(
        paths.reloadResultFile,
        JSON.stringify({
          seq,
          ok,
          warnings: [],
          ...(ok
            ? {}
            : { error: "lume has 1 rig (mac). Delete it, then try again." }),
        }),
      );
    const kill = vi.fn((_pid: number, _signal: string) => result(true, 1));
    const running = { ...deps, kill, isRunning: () => true };
    expect(await runCli(["reload"], running)).toBe(0);
    expect(kill).toHaveBeenCalledWith(4242, "SIGHUP");
    expect(out).toContain("amika-hostd reloaded its runtime settings.");
    // The daemon holds no API key, so `reload` tells Amika.
    expect(deps.setHostReport).toHaveBeenCalledWith(
      expect.anything(),
      HOST,
      expect.objectContaining({ capabilities: expect.any(Object) }),
    );
    expect(out.at(-1)).toBe(
      "Sent the new capabilities to https://app.amika.dev.",
    );

    kill.mockImplementation(() => result(false, 2));
    expect(await runCli(["reload"], running)).toBe(1);
    expect(err.at(-1)).toContain("kept its old settings: lume has 1 rig");
  });

  it("the daemon adds lume on SIGHUP, with no restart, and keeps old settings on a bad reload", async () => {
    const { deps, files, paths, lume } = reloadable();
    let stop: () => void = () => {};
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    let reload: () => void = () => {};
    let registered: () => void = () => {};
    const ready = new Promise<void>((resolve) => (registered = resolve));
    const serving = runCli(["serve"], {
      ...deps,
      shutdownSignal: () => stopped,
      reloadSignal: (handler: () => void) => {
        reload = handler;
        registered();
        return () => {};
      },
    } as CliDeps);
    await ready;
    const router = deps.startServer.mock.calls[0][1];
    const waitFor = async (seq: number) => {
      for (let i = 0; i < 100; i++) {
        if (existsSync(paths.reloadResultFile)) {
          const result = JSON.parse(
            readFileSync(paths.reloadResultFile, "utf8"),
          );
          if (result.seq === seq) return result;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("no reload result");
    };

    files.config = `${BASE}
[runtimes.smol]
[runtimes.lume]
storage_dir = "/srv/lume"
[presets.macos-coder.runtimes.lume]
image = "amika-macos-coder"
`;
    // Started with smol only, so nothing to build yet.
    expect(deps.buildMacosImages).not.toHaveBeenCalled();
    reload();
    expect(await waitFor(1)).toMatchObject({ ok: true });
    // The reload turned Lume on, so the daemon builds its images now.
    await vi.waitFor(() =>
      expect(deps.buildMacosImages).toHaveBeenCalledOnce(),
    );
    expect(deps.buildMacosImages.mock.calls[0][0]).toMatchObject({
      templates: ["amika-macos-coder"],
    });
    await router.create({
      name: "mac",
      image: "amika-macos-coder",
      network: true,
      runtime: "lume",
    });
    expect(lume.create).toHaveBeenCalledOnce();

    // Removing lume while it has a rig is refused, and lume stays on.
    files.config = BASE;
    reload();
    expect(await waitFor(2)).toMatchObject({
      ok: false,
      error: "lume has 1 rig (mac). Delete it, then try again.",
    });
    await router.create({
      name: "mac2",
      image: "amika-macos-coder",
      network: true,
      runtime: "lume",
    });
    expect(lume.create).toHaveBeenCalledTimes(2);
    expect(deps.startServer).toHaveBeenCalledOnce();

    stop();
    expect(await serving).toBe(0);
    expect(lume.shutdown).toHaveBeenCalled();
  });

  it("the daemon builds Lume's missing images in the background, refusing their rigs meanwhile", async () => {
    const { deps } = reloadable(`${BASE}
[runtimes.smol]
[runtimes.lume]
storage_dir = "/srv/lume"
[presets.macos-coder.runtimes.lume]
image = "amika-macos-coder"
`);
    let finish: () => void = () => {};
    const built = new Promise<void>((resolve) => (finish = resolve));
    const buildMacosImages = vi.fn(async (options: BackgroundImageOptions) => {
      options.building?.add("amika-macos-coder");
      await built;
      options.building?.delete("amika-macos-coder");
    });
    let stop: () => void = () => {};
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const serving = runCli(["serve"], {
      ...deps,
      buildMacosImages,
      shutdownSignal: () => stopped,
    } as CliDeps);
    await vi.waitFor(() => expect(buildMacosImages).toHaveBeenCalledOnce());
    // Serving already: the build holds nothing up but the rigs of its image.
    const pulling = deps.startServer.mock.calls[0][2]?.buildingLumeImages?.();
    expect(pulling?.has("amika-macos-coder")).toBe(true);
    // Lume's own set: smol's pre-pull set never holds a Lume template.
    expect(
      deps.startServer.mock.calls[0][2]
        ?.pullingImages?.()
        .has("amika-macos-coder"),
    ).toBe(false);
    const options = buildMacosImages.mock.calls[0][0];
    expect(options.templates).toEqual(["amika-macos-coder"]);
    expect(options.signal?.aborted).toBe(false);
    finish();
    await vi.waitFor(() => expect(pulling?.size).toBe(0));
    stop();
    expect(await serving).toBe(0);
  });

  describe("the background Lume build across reloads", () => {
    const LUME_ON = `${BASE}
[runtimes.smol]
[runtimes.lume]
storage_dir = "/srv/lume"
[presets.macos-coder.runtimes.lume]
image = "amika-macos-coder"
`;

    /** A daemon serving `contents`, whose builds wait until released. */
    function serving(contents: string) {
      const h = reloadable(contents);
      const releases: (() => void)[] = [];
      const buildMacosImages = vi.fn(
        (_options: BackgroundImageOptions) =>
          new Promise<void>((resolve) => releases.push(resolve)),
      );
      let reload: () => void = () => {};
      let stop: () => void = () => {};
      const stopped = new Promise<void>((resolve) => (stop = resolve));
      const running = runCli(["serve"], {
        ...h.deps,
        buildMacosImages,
        shutdownSignal: () => stopped,
        reloadSignal: (handler: () => void) => {
          reload = handler;
          return () => {};
        },
      } as CliDeps);
      const reloaded = async (seq: number) => {
        await vi.waitFor(() => {
          const result = JSON.parse(
            readFileSync(h.paths.reloadResultFile, "utf8"),
          );
          expect(result.seq).toBe(seq);
        });
      };
      return {
        ...h,
        buildMacosImages,
        releases,
        reload: () => reload(),
        reloaded,
        finish: async () => {
          stop();
          expect(await running).toBe(0);
        },
      };
    }

    it("looks again once a build is done when a reload came during it", async () => {
      const d = serving(LUME_ON);
      await vi.waitFor(() => expect(d.buildMacosImages).toHaveBeenCalledOnce());
      d.files.config = `${LUME_ON}
[presets.macos-xcode.runtimes.lume]
image = "amika-macos-xcode"
`;
      d.reload();
      await d.reloaded(1);
      // One build at a time: the reload does not start a second.
      expect(d.buildMacosImages).toHaveBeenCalledOnce();
      d.releases[0]();
      await vi.waitFor(() =>
        expect(d.buildMacosImages).toHaveBeenCalledTimes(2),
      );
      expect(d.buildMacosImages.mock.calls[1][0].templates).toEqual([
        "amika-macos-coder",
        "amika-macos-xcode",
      ]);
      d.releases[1]();
      await d.finish();
    });

    it("stops a build still running when the daemon stops, and waits for its cleanup", async () => {
      const d = serving(LUME_ON);
      await vi.waitFor(() => expect(d.buildMacosImages).toHaveBeenCalledOnce());
      const { signal } = d.buildMacosImages.mock.calls[0][0];
      let done = false;
      const finished = d.finish().then(() => (done = true));
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      // The build is still cleaning up, so the daemon has not stopped.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(done).toBe(false);
      d.releases[0]();
      await finished;
      expect(done).toBe(true);
    });

    it("stops the build when a reload turns Lume off", async () => {
      const d = serving(LUME_ON);
      await vi.waitFor(() => expect(d.buildMacosImages).toHaveBeenCalledOnce());
      const { signal } = d.buildMacosImages.mock.calls[0][0];
      expect(signal?.aborted).toBe(false);
      d.files.config = `${BASE}
[runtimes.smol]
`;
      d.reload();
      await d.reloaded(1);
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      d.releases[0]();
      await d.finish();
    });
  });

  describe("capabilities update", () => {
    it("--dry-run prints the plan and changes nothing", async () => {
      const { deps, out, files } = reloadable();
      expect(
        await runCli(
          ["capabilities", "update", "--enable", "lume", "--dry-run"],
          deps,
        ),
      ).toBe(0);
      expect(out).toContain("  - Turn on lume");
      expect(files.config).toBe(BASE);
      expect(deps.installLume).not.toHaveBeenCalled();
    });

    it("needs --yes or --dry-run with no terminal", async () => {
      const { deps, err, files } = reloadable();
      expect(
        await runCli(["capabilities", "update", "--enable", "lume"], deps),
      ).toBe(1);
      expect(err.join("\n")).toContain("pass --yes to apply, or --dry-run");
      expect(files.config).toBe(BASE);
    });

    it("--yes writes the config, installs Lume when it is missing, and then makes no change", async () => {
      const { deps, out, files } = reloadable();
      const missing = { ...deps, findLume: () => undefined };
      expect(
        await runCli(
          ["capabilities", "update", "--enable", "lume", "--yes"],
          missing,
        ),
      ).toBe(0);
      expect(deps.installLume).toHaveBeenCalledOnce();
      expect(files.config).toContain("[runtimes.lume]");
      expect(out).toContain(
        "  - amika-hostd is not running; `amika-hostd up` applies it",
      );
      const written = files.config;
      expect(
        await runCli(
          ["capabilities", "update", "--enable", "lume", "--yes", "--json"],
          deps,
        ),
      ).toBe(0);
      expect(files.config).toBe(written);
      expect(JSON.parse(out.at(-1)!)).toMatchObject({
        applied: false,
        plan: { changes: [], install: [] },
      });
    });

    describe("--enable lume, with its image missing", () => {
      const missingImage = (deps: ReturnType<typeof reloadable>["deps"]) => ({
        ...deps,
        missingMacosImages: vi.fn(async () => ["amika-macos-coder"]),
      });

      it("plans the background build with what it costs, and turns Lume on without waiting for it", async () => {
        const { deps, out, files } = reloadable();
        const missing = missingImage(deps);
        expect(
          await runCli(
            ["capabilities", "update", "--enable", "lume", "--yes"],
            missing,
          ),
        ).toBe(0);
        expect(out.join("\n")).toMatch(
          /- Build the macOS image amika-macos-coder in amika-hostd's background, refusing macOS rigs until it is done\. This downloads .*about 20 GB/,
        );
        expect(files.config).toContain("[runtimes.lume]");
        // The daemon builds it, not this command.
        expect(missing.buildMacosImages).not.toHaveBeenCalled();
      });

      it("with Lume already on, changes no file and leaves the build to the next start", async () => {
        const { deps, out, files } = reloadable(`${BASE}
[runtimes.smol]
[runtimes.lume]
storage_dir = "/srv/lume"

[presets.macos-coder.runtimes.lume]
image = "amika-macos-coder"
`);
        const before = files.config;
        const missing = missingImage(deps);
        expect(
          await runCli(
            ["capabilities", "update", "--enable", "lume", "--yes"],
            missing,
          ),
        ).toBe(0);
        expect(missing.writeConfigFile).not.toHaveBeenCalled();
        expect(out).toContain(
          "  - amika-hostd is not running; `amika-hostd up` applies it",
        );
        expect(files.config).toBe(before);
      });
    });

    describe("with no runtime named", () => {
      it("asks about each runtime this machine can run", async () => {
        const { deps, files } = reloadable();
        // smol: keep; lume: no; bare_metal: yes; then apply.
        const answers = ["", "n", "y", "y"];
        const asking = {
          ...deps,
          prompt: vi.fn(async (_q: string) => answers.shift()),
          installAmikad: vi.fn(async () => "/data/amikad/amikad"),
          strictModesViolation: vi.fn(() => undefined),
          platform: hostPlatformFor("darwin", {
            ...SMOL_READY,
            arch: () => "arm64",
            path: "",
            isExecutable: (file) => file === "/usr/sbin/sshd",
          }),
        };
        expect(await runCli(["capabilities", "update"], asking)).toBe(0);
        expect(asking.prompt.mock.calls.map(([q]) => q)).toEqual([
          `${RUNTIME_QUESTIONS.smol} [Y/n] `,
          `${RUNTIME_QUESTIONS.lume} [y/N] `,
          `${RUNTIME_QUESTIONS.bare_metal} [y/N] `,
          "Apply this plan? [y/N] ",
        ]);
        expect(files.config).toContain("[runtimes.bare_metal]");
        expect(files.config).not.toContain("[runtimes.lume]");
      });

      it("needs a terminal", async () => {
        const { deps, err, files } = reloadable();
        expect(await runCli(["capabilities", "update"], deps)).toBe(1);
        expect(err.join("\n")).toContain(
          "with no terminal, pass --enable <runtime> or --disable <runtime>",
        );
        expect(files.config).toBe(BASE);
      });
    });

    describe("--enable bare_metal", () => {
      /** A Mac with an sshd, unless `sshd` is false. */
      const mac = ({ sshd = true } = {}) =>
        hostPlatformFor("darwin", {
          ...SMOL_READY,
          arch: () => "arm64",
          path: "",
          isExecutable: (file) => sshd && file === "/usr/sbin/sshd",
        });
      const bareMetalDeps = (
        deps: ReturnType<typeof reloadable>["deps"],
        sshd = true,
      ) => ({
        ...deps,
        platform: mac({ sshd }),
        installAmikad: vi.fn(async () => "/data/amikad/amikad"),
        strictModesViolation: vi.fn(() => undefined),
      });

      it("checks the machine, installs amikad, and keeps smol on", async () => {
        const { deps, out, files } = reloadable();
        const metal = bareMetalDeps(deps);
        expect(
          await runCli(
            ["capabilities", "update", "--enable", "bare_metal", "--yes"],
            metal,
          ),
        ).toBe(0);
        expect(metal.strictModesViolation).toHaveBeenCalled();
        expect(metal.installAmikad).toHaveBeenCalledOnce();
        expect(files.config).toContain("[runtimes.smol]");
        expect(files.config).toContain("[runtimes.bare_metal]");
        expect(out.join("\n")).toMatch(/Install amikad \S+ into .*no sudo/);
      });

      it("refuses a machine with no sshd, changing nothing", async () => {
        const { deps, err, files } = reloadable();
        const metal = bareMetalDeps(deps, false);
        expect(
          await runCli(
            ["capabilities", "update", "--enable", "bare_metal", "--yes"],
            metal,
          ),
        ).toBe(1);
        expect(err.join("\n")).toMatch(/needs an sshd binary/);
        expect(files.config).toBe(BASE);
        expect(metal.installAmikad).not.toHaveBeenCalled();
      });
    });

    it("refuses to turn off a runtime that has rigs, and lists them", async () => {
      const { deps, err, paths } = reloadable(`${BASE}
[runtimes.smol]
[runtimes.lume]
storage_dir = "/srv/lume"
`);
      writeFileSync(
        paths.machineIndexFile,
        JSON.stringify({ machines: { "ios-build": "lume" } }),
      );
      expect(
        await runCli(
          ["capabilities", "update", "--disable", "lume", "--yes"],
          deps,
        ),
      ).toBe(1);
      expect(err.join("\n")).toContain(
        "lume has 1 rig (ios-build). Delete it, then try again.",
      );
    });
  });
});

describe("uninstall", () => {
  it("stops the daemon first, but not on a dry run", async () => {
    const dir = pidDir();
    const env = { XDG_STATE_HOME: dir, HOME: dir };
    const dry = harness(env);
    dry.deps.isRunning.mockReturnValue(true);
    expect(await runCli(["uninstall", "--dry-run"], dry.deps)).toBe(0);
    expect(dry.deps.stopProcess).not.toHaveBeenCalled();

    const real = harness(env);
    real.deps.isRunning.mockReturnValue(true);
    // No Lume here, so nothing reaches this machine's own.
    const noLume = { ...real.deps, findLume: () => undefined };
    expect(await runCli(["uninstall", "--yes"], noLume)).toBe(0);
    expect(real.deps.stopProcess.mock.calls[0][0]).toBe(999999);
  });

  it("refuses options it does not take", async () => {
    const { deps } = harness();
    expect(await runCli(["uninstall", "--enable", "smol"], deps)).toBe(2);
  });
});

describe("status", () => {
  /** A state directory whose pidfiles name a daemon and a smolvm. */
  function running() {
    const dir = pidDir();
    writeFileSync(path.join(dir, "amika-hostd", "smolvm.pid"), "888888\n");
    return { ...harness({ XDG_STATE_HOME: dir }), dir };
  }

  it("exits 3 when nothing is running", async () => {
    const { deps, out, err } = harness();
    expect(await runCli(["status"], deps)).toBe(3);
    expect(out).toEqual(["amika-hostd is not running"]);
    expect(err).toEqual([]);
  });

  it("exits 0 with the pids and log when the daemon is up", async () => {
    const { deps, out, dir } = running();
    deps.isRunning.mockReturnValue(true);
    deps.isSmolvmRunning.mockReturnValue(true);
    expect(await runCli(["status"], deps)).toBe(0);
    expect(out).toEqual([
      "amika-hostd is running (pid 999999)",
      "smolvm is running (pid 888888)",
      `Log: ${path.join(dir, "amika-hostd", "log", "amika-hostd.log")}`,
    ]);
  });

  it("points at `down` for a smolvm the daemon left behind", async () => {
    const { deps, out } = running();
    deps.isSmolvmRunning.mockReturnValue(true);
    expect(await runCli(["status"], deps)).toBe(3);
    expect(out).toEqual([
      "amika-hostd is not running",
      "smolvm (pid 888888) is still running without it; `amika-hostd down` stops it",
    ]);
  });

  it("does not count a pidfile naming another live process", async () => {
    const dir = pidDir();
    writeFileSync(
      path.join(dir, "amika-hostd", "amika-hostd.pid"),
      `${process.pid}\n`,
    );
    const { deps, out, err } = harness({ XDG_STATE_HOME: dir });
    expect(await runCli(["status"], deps)).toBe(3);
    expect(out).toEqual(["amika-hostd is not running"]);
    if (!existsSync(`/proc/${process.pid}/cmdline`)) {
      expect(err[0]).toMatch(/names pid \d+, which is not amika-hostd/);
    }
  });

  it("changes nothing on disk", async () => {
    const { deps, dir } = running();
    expect(await runCli(["status"], deps)).toBe(3);
    expect(existsSync(path.join(dir, "amika-hostd", "amika-hostd.pid"))).toBe(
      true,
    );
    expect(existsSync(path.join(dir, "amika-hostd", "smolvm.pid"))).toBe(true);
  });

  it("does not need a valid configuration", async () => {
    const { deps } = harness();
    deps.loadConfigFile.mockReturnValue({
      path: "/etc/amika-hostd/config.toml",
      contents: "not toml [",
    });
    expect(await runCli(["status"], deps)).toBe(3);
  });
});

describe("setup", () => {
  const CONFIG_PATH = "/config/amika-hostd/config.toml";

  /** A harness whose config file `setup` writes, and `up` then reads. */
  function unconfigured(
    answers: (string | undefined)[],
    keys: string[] = [],
    env: NodeJS.ProcessEnv = {},
  ) {
    const h = harness({
      XDG_STATE_HOME: "/state",
      XDG_CONFIG_HOME: "/config",
      ...env,
    });
    const files: Record<string, string> = {};
    const deps = {
      ...h.deps,
      prompt: vi.fn(async (_question: string) => answers.shift()),
      promptSecret: vi.fn(async (_question: string) => keys.shift()),
      loadConfigFile: vi.fn((): HostdConfigFile | undefined =>
        CONFIG_PATH in files
          ? { path: CONFIG_PATH, contents: files[CONFIG_PATH] }
          : undefined,
      ),
      writeConfigFile: vi.fn((file: string, contents: string) => {
        files[file] = contents;
      }),
      systemHostname: () => "builder",
      generateSecretKey: () => SECRET,
    };
    return { ...h, deps, files };
  }

  it("`setup` keeps both secrets in the keychain by default", async () => {
    const { deps, files, out } = unconfigured([""], ["amk_123"]);
    expect(await runCli(["setup"], deps)).toBe(0);
    expect(files[CONFIG_PATH]).toContain('hostname = "builder"');
    expect(files[CONFIG_PATH]).not.toMatch(/^\s*secret_key\s*=/m);
    expect(deps.keychainSecret.value).toBe(SECRET);
    expect(deps.credentials.value).toBe("amk_123");
    expect(deps.openSecrets).toHaveBeenCalledWith("keychain", deps.env);
    expect(out.at(-1)).toBe(
      "To stop the daemon and its VMs, run `amika-hostd down`.",
    );
    expect(deps.registerHost).not.toHaveBeenCalled();
  });

  describe("an old [preset_images] table", () => {
    const OLD = `hostname = "builder"
[preset_images]
amika-coder = "ghcr.io/gofixpoint/amika-coder:latest"
`;

    it("`up` refuses it, naming the command that rewrites it", async () => {
      const { deps, files, err } = unconfigured([]);
      files[CONFIG_PATH] = OLD;
      expect(await runCli(["up"], deps)).toBe(1);
      expect(err.join("\n")).toContain(
        "has the old [preset_images] table; run `amika-hostd config upgrade`",
      );
    });

    it("`config upgrade` rewrites it once, and then has nothing to do", async () => {
      const { deps, files, out } = unconfigured([]);
      files[CONFIG_PATH] = OLD;
      expect(await runCli(["config", "upgrade"], deps)).toBe(0);
      expect(files[CONFIG_PATH]).toBe(`hostname = "builder"
[presets.coder.runtimes.smol]
image = "ghcr.io/gofixpoint/amika-coder:latest"
`);
      expect(out.at(-1)).toBe(
        `Rewrote [preset_images] in ${CONFIG_PATH} as [presets.<name>.runtimes.smol] tables.`,
      );
      deps.writeConfigFile.mockClear();
      expect(await runCli(["config", "upgrade"], deps)).toBe(0);
      expect(deps.writeConfigFile).not.toHaveBeenCalled();
      expect(out.at(-1)).toBe(`${CONFIG_PATH} is current; nothing to upgrade.`);
    });

    it("`setup` rewrites it as it writes the file", async () => {
      const { deps, files } = unconfigured([""], ["amk_123"]);
      files[CONFIG_PATH] = OLD;
      expect(await runCli(["setup"], deps)).toBe(0);
      expect(files[CONFIG_PATH]).not.toContain("[preset_images]");
      expect(files[CONFIG_PATH]).toContain("[presets.coder.runtimes.smol]");
    });
  });

  it("`setup` keeps the secret key in the config with the file store", async () => {
    const { deps, files } = unconfigured([""], ["amk_123"], {
      AMIKA_HOSTD_SECRET_STORE: "file",
    });
    expect(await runCli(["setup"], deps)).toBe(0);
    expect(files[CONFIG_PATH]).toContain(`secret_key = "${SECRET}"`);
    expect(deps.keychainSecret.value).toBeUndefined();
    expect(deps.credentials.value).toBe("amk_123");
  });

  it("`setup` refuses before asking anything when there is no keychain", async () => {
    const { deps, err } = unconfigured([""], ["amk_123"]);
    deps.openSecrets.mockImplementation(() => {
      throw new ConfigError(
        'No keychain on this machine to keep amika-hostd\'s secrets in. To keep them in files only you can read instead, set `secret_store = "file"`',
      );
    });
    expect(await runCli(["setup"], deps)).toBe(1);
    expect(err[0]).toMatch(/^amika-hostd: No keychain on this machine/);
    expect(deps.prompt).not.toHaveBeenCalled();
    expect(deps.writeConfigFile).not.toHaveBeenCalled();
  });

  it("`setup` on Linux without a session bus refuses with the real secret store, naming the override", async () => {
    const { deps, err } = unconfigured([""], ["amk_123"]);
    const run = vi.fn();
    const linux: CliDeps = {
      ...deps,
      openSecrets: (kind, env) =>
        openSecretStore(kind, env, { platform: "linux", run }),
    };
    expect(await runCli(["setup"], linux)).toBe(1);
    expect(err[0]).toMatch(
      /^amika-hostd: No keychain on this machine .* set `secret_store = "file"` in .*config\.toml, or AMIKA_HOSTD_SECRET_STORE=file$/,
    );
    expect(run).not.toHaveBeenCalled();
    expect(deps.prompt).not.toHaveBeenCalled();
    expect(deps.writeConfigFile).not.toHaveBeenCalled();
  });

  it("`setup` on a locked Linux keyring refuses, rather than replace the secret key", async () => {
    const { deps, err } = unconfigured([""], ["amk_123"], {
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/bus",
    });
    // A locked item: `lookup` exits 1 silently, `search --all` still lists it.
    const run = vi.fn(
      (_command: string, args: readonly string[]): RunResult =>
        args[0] === "search"
          ? {
              status: 0,
              stdout: "[/org/freedesktop/secrets/collection/login/1]\n",
            }
          : { status: 1, stdout: "", stderr: "" },
    );
    const linux: CliDeps = {
      ...deps,
      openSecrets: (kind, env) =>
        openSecretStore(kind, env, { platform: "linux", run }),
    };
    expect(await runCli(["setup"], linux)).toBe(1);
    expect(err[0]).toMatch(
      /^amika-hostd: The amika-hostd secret key is in your desktop keyring \(Secret Service\), but it is locked/,
    );
    expect(run.mock.calls.map(([, args]) => args[0])).not.toContain("store");
    expect(deps.writeConfigFile).not.toHaveBeenCalled();
  });

  it("`setup` needs a terminal", async () => {
    const { deps, err } = harness({});
    expect(await runCli(["setup"], deps)).toBe(1);
    expect(err).toEqual([
      "amika-hostd: `amika-hostd setup` asks questions, so run it in a terminal",
    ]);
  });

  describe("--non-interactive", () => {
    /** An unconfigured host whose stdin holds `stdin`. */
    const piped = (stdin: string) => {
      const h = unconfigured([]);
      const deps = { ...h.deps, readStdin: vi.fn(async () => stdin) };
      return { ...h, deps };
    };

    it("sets the host up with no questions, keeping both secrets in the keychain", async () => {
      const { deps, files } = piped("amk_123\n");
      expect(
        await runCli(
          ["setup", "--non-interactive", "--hostname", "my-host"],
          deps,
        ),
      ).toBe(0);
      expect(deps.prompt).not.toHaveBeenCalled();
      expect(deps.promptSecret).not.toHaveBeenCalled();
      expect(files[CONFIG_PATH]).toContain('hostname = "my-host"');
      expect(files[CONFIG_PATH]).toContain('secret_store = "keychain"');
      expect(files[CONFIG_PATH]).toContain("[sizes.tiny]");
      expect(deps.keychainSecret.value).toBe(SECRET);
      expect(deps.credentials.value).toBe("amk_123");
    });

    it("turns runtimes on and off with --enable and --disable, asking nothing", async () => {
      const h = piped("amk_123");
      const deps = {
        ...h.deps,
        platform: hostPlatformFor("darwin", {
          ...SMOL_READY,
          arch: () => "arm64",
        } as never),
        findLume: () => "/usr/local/bin/lume",
      };
      expect(
        await runCli(["setup", "--non-interactive", "--enable", "lume"], deps),
      ).toBe(0);
      expect(h.files[CONFIG_PATH]).toContain("[runtimes.lume]");
      expect(h.files[CONFIG_PATH]).toContain("[runtimes.smol]");
    });

    it("refuses --enable for a runtime this machine cannot run, writing nothing", async () => {
      const h = piped("amk_123");
      const deps = {
        ...h.deps,
        platform: hostPlatformFor("linux", SMOL_READY),
      };
      expect(
        await runCli(["setup", "--non-interactive", "--enable", "lume"], deps),
      ).toBe(1);
      expect(h.err.join("\n")).toContain("This machine cannot run lume");
      expect(h.files).toEqual({});
    });

    it("takes no --enable with --skill", async () => {
      const { deps, err } = piped("");
      expect(await runCli(["setup", "--skill", "--enable", "lume"], deps)).toBe(
        2,
      );
      expect(err[0]).toContain("--skill takes no --enable or --disable");
    });

    it("defaults to this machine's hostname", async () => {
      const { deps, files } = piped("amk_123");
      expect(await runCli(["setup", "--non-interactive"], deps)).toBe(0);
      expect(files[CONFIG_PATH]).toContain('hostname = "builder"');
    });

    it("keeps what is set up on a rerun, reading nothing from stdin", async () => {
      const { deps, files } = piped("");
      deps.credentials.value = "amk_stored";
      deps.keychainSecret.value = SECRET;
      files[CONFIG_PATH] = 'hostname = "builder"\nsecret_store = "keychain"\n';
      expect(await runCli(["setup", "--non-interactive"], deps)).toBe(0);
      expect(deps.keychainSecret.set).not.toHaveBeenCalled();
      expect(deps.credentials.set).not.toHaveBeenCalled();
      expect(deps.readStdin).not.toHaveBeenCalled();
      expect(deps.registerHost).not.toHaveBeenCalled();
    });

    it("stops, changing nothing, without an API key on stdin", async () => {
      const { deps, err } = piped("");
      expect(await runCli(["setup", "--non-interactive"], deps)).toBe(1);
      expect(err).toContain(
        "amika-hostd: pipe the Amika API key into `amika-hostd setup --non-interactive`",
      );
      expect(deps.writeConfigFile).not.toHaveBeenCalled();
      expect(deps.keychainSecret.set).not.toHaveBeenCalled();
    });

    it("stops, changing nothing, on an invalid hostname", async () => {
      const { deps, err } = piped("amk_123");
      expect(
        await runCli(
          ["setup", "--non-interactive", "--hostname", "Not_Valid"],
          deps,
        ),
      ).toBe(1);
      expect(err.join("\n")).toContain('Invalid hostname: "Not_Valid"');
      expect(err).toContain(
        "amika-hostd: pass this host's name with --hostname",
      );
      expect(deps.writeConfigFile).not.toHaveBeenCalled();
    });

    it("never replaces a secret key the keychain may only be hiding", async () => {
      const { deps, err } = piped("amk_123");
      // Marked as keeping its key in the keychain, which shows none.
      deps.loadConfigFile.mockReturnValue({
        path: CONFIG_PATH,
        contents: 'hostname = "builder"\nsecret_store = "keychain"\n',
      });
      expect(await runCli(["setup", "--non-interactive"], deps)).toBe(1);
      expect(err.join("\n")).toContain("Stopped without changing anything");
      expect(deps.keychainSecret.set).not.toHaveBeenCalled();
    });

    it("uses an API key from the environment, reading nothing from stdin and storing nothing", async () => {
      const { deps } = piped("amk_ignored");
      deps.env = { ...deps.env, AMIKA_API_KEY: "amk_env" };
      expect(await runCli(["setup", "--non-interactive"], deps)).toBe(0);
      expect(deps.readStdin).not.toHaveBeenCalled();
      expect(deps.credentials.set).not.toHaveBeenCalled();
    });

    it("stops, changing nothing, on an invalid API key, without echoing it", async () => {
      const { deps, err, out } = piped("not a key");
      expect(await runCli(["setup", "--non-interactive"], deps)).toBe(1);
      expect(deps.writeConfigFile).not.toHaveBeenCalled();
      expect([...err, ...out].join("\n")).not.toContain("not a key");
    });

    it("does not take --skill with --non-interactive", async () => {
      const { deps } = harness();
      expect(
        await runCli(["setup", "--skill", "--non-interactive"], deps),
      ).toBe(2);
    });

    it("needs --non-interactive for --hostname", async () => {
      const { deps, err } = harness();
      expect(await runCli(["setup", "--hostname", "x"], deps)).toBe(2);
      expect(err[0]).toBe("amika-hostd: --hostname needs --non-interactive");
    });
  });

  it("`setup --skill` prints instructions for an agent, without a terminal", async () => {
    const { deps, out } = harness({
      XDG_CONFIG_HOME: "/config",
      XDG_STATE_HOME: "/state",
    });
    expect(await runCli(["setup", "--skill"], deps)).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^---\nname: amika-hostd-setup\n/);
    expect(out[0]).toContain("/config/amika-hostd/config.toml");
    expect(out[0]).toContain("/state/amika-hostd/log/amika-hostd.log");
    expect(deps.registerHost).not.toHaveBeenCalled();
  });

  it("`setup --skill` uses the configured address, even with a placeholder secret or an invalid config", async () => {
    const { deps, out } = harness({});
    deps.loadConfigFile.mockReturnValue({
      path: "/c.toml",
      contents: 'secret_key = "REPLACE_ME"\nhost = "0.0.0.0"\nport = 4100\n',
    });
    expect(await runCli(["setup", "--skill"], deps)).toBe(0);
    expect(out[0]).toContain("cloudflared tunnel --url http://127.0.0.1:4100");
    deps.loadConfigFile.mockReturnValue({
      path: "/etc/x.toml",
      contents: "not toml [",
    });
    expect(await runCli(["setup", "--skill"], deps)).toBe(0);
    expect(out[1]).toContain("    /etc/x.toml");
  });

  it.each([
    ["up", "--skill"],
    ["down", "--non-interactive"],
    ["serve", "--hostname=x"],
  ])("only `setup` takes its options (%s %s)", async (command, option) => {
    const { deps } = harness();
    expect(await runCli([command, option], deps)).toBe(2);
  });

  it("`setup` takes no daemon options", async () => {
    const { deps } = harness({});
    expect(await runCli(["setup", "--port", "1"], deps)).toBe(2);
  });

  it("`setup` reports Ctrl-C as a change to nothing", async () => {
    const { deps, err } = unconfigured([]);
    deps.prompt.mockRejectedValueOnce(new PromptCancelled());
    expect(await runCli(["setup"], deps)).toBe(130);
    expect(err).toEqual(["amika-hostd: setup cancelled; nothing was changed."]);
    expect(deps.writeConfigFile).not.toHaveBeenCalled();
  });

  it("`up` runs setup first when unconfigured, then registers with the stored key", async () => {
    const { deps, out } = unconfigured([""], ["amk_123"]);
    expect(await runCli(["up"], deps)).toBe(0);
    expect(out[0]).toBe(
      "amika-hostd is not set up yet, so running setup first.",
    );
    expect(out.join("\n")).not.toContain("Start the daemon with");
    expect(deps.registerHost).toHaveBeenCalledWith(
      { apiUrl: "https://app.amika.dev", apiKey: "amk_123" },
      expect.objectContaining({ hostname: "builder", secretKey: SECRET }),
    );
    expect(deps.startInBackground).toHaveBeenCalled();
  });

  it("`up` runs setup when only the API key is missing", async () => {
    const { deps } = unconfigured([""], ["amk_123"], {
      AMIKA_HOSTD_HOSTNAME: "builder",
      AMIKA_HOSTD_SECRET_KEY: SECRET,
    });
    expect(await runCli(["up"], deps)).toBe(0);
    expect(deps.promptSecret).toHaveBeenCalled();
    expect(deps.registerHost).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "amk_123" }),
      expect.anything(),
    );
  });

  it("`up` without a terminal fails, naming setup", async () => {
    const { deps, err } = harness({ XDG_STATE_HOME: "/state" });
    expect(await runCli(["up"], deps)).toBe(1);
    expect(err[0]).toContain("API key: run `amika-hostd setup`");
  });

  /** A config copied by hand from an older example: `REPLACE_ME` intact. */
  const EXAMPLE = `secret_key = "REPLACE_ME"\n${readFileSync(
    path.join(import.meta.dirname, "../../config.example.toml"),
    "utf8",
  )}`;

  it("`up` runs setup to replace a placeholder secret instead of failing", async () => {
    const { deps, files } = unconfigured(["builder"], [], {
      AMIKA_API_KEY: "api-key",
      AMIKA_HOSTD_SECRET_STORE: "keychain",
    });
    files[CONFIG_PATH] = EXAMPLE;
    expect(await runCli(["up"], deps)).toBe(0);
    expect(files[CONFIG_PATH]).not.toMatch(/^\s*secret_key\s*=/m);
    expect(deps.keychainSecret.value).toBe(SECRET);
    expect(deps.registerHost).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ hostname: "builder", secretKey: SECRET }),
    );
  });

  it("`up` sets up a config that names only a hostname without asking about the secret key", async () => {
    const seeded = readFileSync(
      path.join(import.meta.dirname, "../../config.example.toml"),
      "utf8",
    ).replace('# hostname = "my-host"', 'hostname = "builder"');
    const { deps: base, files } = unconfigured([""], ["amk_123"]);
    const deps = { ...base, platform: hostPlatformFor("linux", SMOL_READY) };
    files[CONFIG_PATH] = seeded;
    expect(await runCli(["up"], deps)).toBe(0);
    expect(deps.prompt.mock.calls.map(([question]) => question)).toEqual([
      "Hostname [builder]: ",
      `\n${RUNTIME_QUESTIONS.smol} [Y/n] `,
      `\n${RUNTIME_QUESTIONS.bare_metal} [y/N] `,
    ]);
    expect(deps.keychainSecret.value).toBe(SECRET);
    expect(files[CONFIG_PATH]).toMatch(/^secret_store = "keychain"$/m);
    expect(deps.registerHost).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ hostname: "builder", secretKey: SECRET }),
    );
  });

  it("`up` without a terminal names setup for a placeholder secret", async () => {
    const { deps, err } = harness({
      AMIKA_API_KEY: "api-key",
      AMIKA_HOSTD_HOSTNAME: "builder",
      XDG_STATE_HOME: "/state",
    });
    deps.loadConfigFile.mockReturnValue({ path: "/c.toml", contents: EXAMPLE });
    expect(await runCli(["up"], deps)).toBe(1);
    expect(err[0]).toContain("secret key: run `amika-hostd setup`");
  });

  it("other commands still reject a placeholder secret outright", async () => {
    const { deps, err } = harness({ XDG_STATE_HOME: "/state" });
    deps.loadConfigFile.mockReturnValue({ path: "/c.toml", contents: EXAMPLE });
    expect(await runCli(["serve"], deps)).toBe(1);
    expect(err[0]).toMatch(/secret key must be at least 32/);
  });

  it("`up` without a terminal says to move a secret_key into the keychain", async () => {
    const { deps, err } = harness({
      AMIKA_API_KEY: "api-key",
      AMIKA_HOSTD_SECRET_STORE: "keychain",
      AMIKA_HOSTD_HOSTNAME: "builder",
      XDG_STATE_HOME: "/state",
    });
    deps.loadConfigFile.mockReturnValue({
      path: "/c.toml",
      contents: `secret_key = "${SECRET}"\n`,
    });
    expect(await runCli(["up"], deps)).toBe(1);
    expect(err[0]).toBe(
      'amika-hostd: /c.toml holds secret_key, but secrets are kept in the keychain: run `amika-hostd setup` to move it there, or set `secret_store = "file"` to keep it in the file',
    );
    expect(deps.registerHost).not.toHaveBeenCalled();
  });

  it.each([
    ["the keychain", { AMIKA_HOSTD_HOSTNAME: "builder" }, SECRET],
    [
      "the environment",
      { AMIKA_HOSTD_HOSTNAME: "builder", AMIKA_HOSTD_SECRET_KEY: SECRET },
      undefined,
    ],
  ])(
    "`up` without a terminal warns about an unused secret_key when %s has the key",
    async (_where, env, inKeychain) => {
      const { deps, err } = harness({
        AMIKA_API_KEY: "api-key",
        AMIKA_HOSTD_SECRET_STORE: "keychain",
        XDG_STATE_HOME: "/state",
        ...env,
      });
      deps.keychainSecret.value = inKeychain;
      deps.loadConfigFile.mockReturnValue({
        path: "/c.toml",
        contents: `secret_key = "${"f".repeat(64)}"\n`,
      });
      expect(await runCli(["up"], deps)).toBe(0);
      expect(err).toContain(
        "amika-hostd: /c.toml still holds a secret_key, which is not used since secrets are kept in the keychain; run `amika-hostd setup` to remove it.",
      );
      expect(deps.registerHost).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ secretKey: SECRET }),
      );
    },
  );

  it("`up` with a terminal runs setup to clear an unused secret_key", async () => {
    const { deps, files } = unconfigured([""], [], {
      AMIKA_API_KEY: "api-key",
      AMIKA_HOSTD_SECRET_STORE: "keychain",
    });
    files[CONFIG_PATH] =
      `hostname = "builder"\nsecret_key = "${"f".repeat(64)}"\n`;
    deps.keychainSecret.value = SECRET;
    expect(await runCli(["up"], deps)).toBe(0);
    expect(files[CONFIG_PATH]).not.toMatch(/^\s*secret_key\s*=/m);
    expect(deps.keychainSecret.value).toBe(SECRET);
  });

  it.each([["serve"], ["register-url", "https://x.example"], ["up"]])(
    "`%s` needs no keychain when the secrets are exported",
    async (...args) => {
      // ENV exports the API key, the hostname and the secret key.
      const { deps } = harness();
      deps.openSecrets.mockImplementation(() => {
        throw new ConfigError("No keychain on this machine");
      });
      expect(await runCli(args, deps)).toBe(0);
      expect(deps.openSecrets).not.toHaveBeenCalled();
    },
  );

  it("the daemon `up` starts ignores a placeholder secret_key in the file", async () => {
    const { deps } = harness({ XDG_STATE_HOME: "/state" });
    deps.loadConfigFile.mockReturnValue({
      path: "/c.toml",
      contents: 'secret_store = "file"\nsecret_key = "REPLACE_ME"\n',
    });
    const receiveSecrets = vi.fn(async () => ({ secretKey: SECRET }));
    expect(
      await runCli(["serve", "--smolvm", "--secret-key-from-up"], {
        ...deps,
        receiveSecrets,
      }),
    ).toBe(0);
    expect(deps.startServer).toHaveBeenCalledWith(
      expect.objectContaining({ secretKey: SECRET }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("`up` uses the secret key from the keychain", async () => {
    const { deps } = harness({
      AMIKA_API_KEY: "api-key",
      AMIKA_HOSTD_SECRET_STORE: "keychain",
      AMIKA_HOSTD_HOSTNAME: "builder",
      XDG_STATE_HOME: "/state",
    });
    deps.keychainSecret.value = SECRET;
    expect(await runCli(["up"], deps)).toBe(0);
    expect(deps.registerHost).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ secretKey: SECRET }),
    );
    expect(deps.startInBackground).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ secretKey: SECRET }),
    );
  });

  it("the environment's secret key wins over the keychain's", async () => {
    const { deps } = harness();
    deps.keychainSecret.value = "k".repeat(64);
    await runCli(["up"], deps);
    expect(deps.registerHost).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ secretKey: SECRET }),
    );
    expect(deps.keychainSecret.get).not.toHaveBeenCalled();
  });

  it("`register-url` reads both secrets from the keychain", async () => {
    const { deps } = harness({
      AMIKA_HOSTD_HOSTNAME: "builder",
      AMIKA_HOSTD_SECRET_STORE: "keychain",
    });
    deps.credentials.value = "amk_stored";
    deps.keychainSecret.value = SECRET;
    expect(await runCli(["register-url", "https://x.example"], deps)).toBe(0);
    expect(deps.registerHost).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "amk_stored" }),
      expect.objectContaining({ secretKey: SECRET }),
    );
  });

  it("a daemon `up` started takes the secret key from it, not the keychain", async () => {
    const { deps } = harness({ XDG_STATE_HOME: "/state" });
    const receiveSecrets = vi.fn(async () => ({ secretKey: SECRET }));
    expect(
      await runCli(["serve", "--smolvm", "--secret-key-from-up"], {
        ...deps,
        receiveSecrets,
      }),
    ).toBe(0);
    expect(receiveSecrets).toHaveBeenCalled();
    expect(deps.openSecrets).not.toHaveBeenCalled();
    expect(deps.startServer).toHaveBeenCalledWith(
      expect.objectContaining({ secretKey: SECRET }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("`serve` run by hand reads the secret key from the keychain", async () => {
    const { deps } = harness({
      XDG_STATE_HOME: "/state",
      AMIKA_HOSTD_SECRET_STORE: "keychain",
    });
    deps.keychainSecret.value = SECRET;
    expect(await runCli(["serve"], deps)).toBe(0);
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(deps.startServer).toHaveBeenCalledWith(
      expect.objectContaining({ secretKey: SECRET }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("only `serve` takes --secret-key-from-up", async () => {
    const { deps } = harness();
    expect(await runCli(["up", "--secret-key-from-up"], deps)).toBe(2);
  });

  it("`up` stops if setup is cancelled", async () => {
    const { deps } = unconfigured([]);
    deps.prompt.mockRejectedValueOnce(new PromptCancelled());
    expect(await runCli(["up"], deps)).toBe(130);
    expect(deps.registerHost).not.toHaveBeenCalled();
  });

  it("`up` uses a stored API key without running setup", async () => {
    const { deps } = harness({
      AMIKA_HOSTD_HOSTNAME: "builder",
      AMIKA_HOSTD_SECRET_KEY: SECRET,
      XDG_STATE_HOME: "/state",
    });
    deps.credentials.value = "amk_stored";
    expect(await runCli(["up"], deps)).toBe(0);
    expect(deps.registerHost.mock.calls[0]).toEqual([
      { apiUrl: "https://app.amika.dev", apiKey: "amk_stored" },
      expect.anything(),
    ]);
  });

  it("the environment's API key wins over the stored one", async () => {
    const { deps } = harness();
    deps.credentials.value = "amk_stored";
    await runCli(["up"], deps);
    expect(deps.registerHost).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "api-key" }),
      expect.anything(),
    );
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  it("`register-url` uses the stored API key", async () => {
    const { deps } = harness({
      AMIKA_HOSTD_HOSTNAME: "builder",
      AMIKA_HOSTD_SECRET_KEY: SECRET,
    });
    deps.credentials.value = "amk_stored";
    expect(await runCli(["register-url", "https://x.example"], deps)).toBe(0);
    expect(deps.setHostUrl.mock.calls[0][0]).toMatchObject({
      apiKey: "amk_stored",
    });
  });

  it("the background daemon never gets the stored API key", async () => {
    const { deps } = unconfigured([""], ["amk_123"]);
    await runCli(["up"], deps);
    const env = deps.startInBackground.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { env: NodeJS.ProcessEnv },
    ];
    expect(Object.values(env[2].env)).not.toContain("amk_123");
  });
});

describe("the bare_metal runtime", () => {
  const PLATFORM = hostPlatformFor("linux", {
    ...SMOL_READY,
    isExecutable: (file) => file === "/usr/sbin/sshd",
    availableParallelism: () => 8,
    totalmem: () => 16 * 1024 ** 3,
    statfs: () => ({ bsize: 4096, blocks: (500 * 1024 ** 3) / 4096 }),
    arch: () => "x64",
  });
  const SIZES = "[sizes.small]\nvcpus = 2\nmemory_gib = 4\ndisk_gib = 20\n";
  const BARE_METAL_ENTRY = {
    kind: "host",
    os: "linux",
    arch: expect.any(String),
    snapshots: false,
    sizes: {},
    resources: { vcpus: 8, memory_gib: 16, disk_gib: 500 },
    ssh_user: "jakub",
  };

  /** `harness` with a config file of `contents`, on a fake Linux machine. */
  function configured(contents: string) {
    const state = mkdtempSync(path.join(tmpdir(), "amika-hostd-state-"));
    const h = harness({ ...ENV, XDG_STATE_HOME: state });
    h.deps.loadConfigFile.mockReturnValue({
      path: "/config/amika-hostd/config.toml",
      contents,
    });
    const installAmikad = vi.fn(async () => "/data/amikad/0.3.0/amikad");
    const deps = {
      ...h.deps,
      platform: PLATFORM,
      sshUser: () => "jakub",
      strictModesViolation: vi.fn(() => undefined),
      installAmikad,
    };
    return { ...h, deps, installAmikad, state };
  }

  it("registers bare_metal as a runtime, with this machine's facts", async () => {
    const h = configured(`[runtimes.bare_metal]\n${SIZES}`);
    expect(await runCli(["up"], h.deps)).toBe(0);
    const [, input] = h.deps.registerHost.mock.calls[0] as unknown as [
      unknown,
      { capabilities: { runtimes: Record<string, unknown> } },
    ];
    expect(input.capabilities.runtimes).toEqual({
      bare_metal: BARE_METAL_ENTRY,
    });
    expect(h.installAmikad).toHaveBeenCalled();
    // No smolvm: not checked, not started, nothing pre-pulled.
    expect(h.deps.smolvmVersion).not.toHaveBeenCalled();
    expect(h.deps.startSmolvm).not.toHaveBeenCalled();
    expect(h.out.join("\n")).not.toMatch(/Downloading this host's rig images/);
  });

  it("reports the machine again on every `up`, beside smol", async () => {
    const h = configured(`[runtimes.smol]\n[runtimes.bare_metal]\n${SIZES}`);
    h.deps.registerHost.mockResolvedValue({ host: HOST, created: false });
    expect(await runCli(["up"], h.deps)).toBe(0);
    const [, , report] = h.deps.setHostReport.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { capabilities: { runtimes: Record<string, unknown> } },
    ];
    expect(Object.keys(report.capabilities.runtimes)).toEqual([
      "smol",
      "bare_metal",
    ]);
    expect(report.capabilities.runtimes.bare_metal).toEqual(BARE_METAL_ENTRY);
    expect(h.out).toContain(
      "Updated the runtimes of host builder (smol, bare_metal)",
    );
  });

  it("serves bare_metal in the foreground, without smolvm", async () => {
    const h = configured("[runtimes.bare_metal]\n");
    expect(await runCli(["up", "--fg"], h.deps)).toBe(0);
    expect(h.deps.startSmolvm).not.toHaveBeenCalled();
    expect(h.deps.prepull).not.toHaveBeenCalled();
    const [, runtime, options] = h.deps.startServer.mock.calls[0];
    expect(options).toMatchObject({
      machine: expect.any(Function),
      snapshots: undefined,
    });
    expect(await runtime.list()).toEqual([]);
  });

  it("routes a bare_metal rig to this machine, beside smol, behind the allowlist", async () => {
    const h = configured("[runtimes.smol]\n[runtimes.bare_metal]\n");
    const smol = { list: vi.fn(async () => []), create: vi.fn() };
    const deps = {
      ...h.deps,
      smolRuntime: () => smol as unknown as MachineRuntime,
    };
    expect(await runCli(["up", "--fg"], deps)).toBe(0);
    const [, runtime] = deps.startServer.mock.calls[0];
    await runtime.create({
      name: "laptop",
      image: "bare-metal",
      runtime: "bare_metal",
      network: true,
      services: [{ name: "amikad", port: 60999 }],
    });
    expect(smol.create).not.toHaveBeenCalled();
    expect(await runtime.list()).toEqual([
      expect.objectContaining({ name: "laptop", runtime: "bare_metal" }),
    ]);
    await expect(
      runtime.exec("laptop", { command: ["/bin/sh", "-c", "id"] }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("refuses bare_metal on an OS that cannot run it, before registering", async () => {
    const h = configured("[runtimes.bare_metal]\n");
    expect(
      await runCli(["up"], { ...h.deps, platform: hostPlatformFor("win32") }),
    ).toBe(1);
    expect(h.err.join("\n")).toMatch(
      /runtime bare_metal cannot run on this machine/,
    );
    expect(h.deps.registerHost).not.toHaveBeenCalled();
  });

  it("installs no amikad for a host without bare_metal", async () => {
    const h = configured(SIZES);
    expect(await runCli(["up"], h.deps)).toBe(0);
    expect(h.installAmikad).not.toHaveBeenCalled();
  });

  it("installs no engine on `up`, which the daemon does not load", async () => {
    const h = configured(SIZES);
    const installEngine = vi.fn(async () => {});
    const deps = {
      ...h.deps,
      engineFiles: () => ({
        dir: "/nonexistent/hostd",
        checksums: `${"a".repeat(64)}  smolmachines-linux-x64-gnu-1.22.2.tgz\n`,
      }),
      installEngine,
    };
    expect(await runCli(["up"], deps)).toBe(0);
    expect(installEngine).not.toHaveBeenCalled();
  });
});
