import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxCtx } from "../../../logger";

const machines = {
  create: vi.fn(),
  get: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  wake: vi.fn(),
  delete: vi.fn(),
  list: vi.fn(),
  exec: vi.fn(),
  waitUntilReady: vi.fn(),
  setAutoSuspendTimeout: vi.fn(),
  fs: { write: vi.fn() },
  proxies: {
    list: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
    setPort: vi.fn(),
  },
};

/**
 * boxd's routes for one machine, in memory: the default route (name null)
 * and named ones, served at `<name>.<machine>.boxd.sh`.
 */
let routes: Array<{ name: string | null; port: number; domain: string }> = [];

function fakeRoutes(machine = "rig-1"): void {
  routes = [{ name: null, port: 3000, domain: `${machine}.boxd.sh` }];
  machines.proxies.list.mockImplementation(async () =>
    routes.map((r) => ({ ...r })),
  );
  machines.proxies.create.mockImplementation(
    async (_id: string, name: string, port: number) => {
      if (routes.some((r) => r.name === name)) {
        throw Object.assign(new Error("exists"), { name: "ConflictError" });
      }
      routes.push({ name, port, domain: `${name}.${machine}.boxd.sh` });
      return { name, port };
    },
  );
  machines.proxies.delete.mockImplementation(
    async (_id: string, name: string) => {
      routes = routes.filter((r) => r.name !== name);
    },
  );
  machines.proxies.setPort.mockImplementation(
    async (_id: string, port: number, params?: { name?: string }) => {
      const route = routes.find((r) => r.name === (params?.name ?? null));
      if (route) route.port = port;
    },
  );
}
const orgs = { getMachineDefaults: vi.fn() };

vi.mock("@boxd-sh/sdk", () => ({
  Boxd: class {
    machines = machines;
    orgs = orgs;
  },
}));

const {
  boxdSizeFor,
  createBoxdSandbox,
  listBoxdSizes,
  mapBoxdSandboxState,
  startBoxdSandbox,
  stopBoxdSandbox,
} = await import("./operations");
const { refreshBoxdUrls, syncBoxdRoutes } = await import("./services");

const CONFIG = { apiKey: "bxd_test" };
const AMIKAD = {
  name: "amikad",
  url: "",
  hostPort: 60999,
  containerPort: 60999,
  protocol: "tcp" as const,
  authenticatesItself: true,
};
const WEB = {
  name: "web",
  url: "",
  hostPort: 3000,
  containerPort: 3000,
  protocol: "tcp" as const,
};
const logger = { info: vi.fn(), warn: vi.fn() };
const ctx = { logger, childCtx: () => ctx } as unknown as SandboxCtx;

beforeEach(() => {
  vi.clearAllMocks();
  fakeRoutes();
  machines.exec.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
});

describe("createBoxdSandbox", () => {
  it("creates an isolated, labeled machine and makes the rig user", async () => {
    machines.create.mockResolvedValue({ id: "vm-1", name: "rig-1" });
    const created = await createBoxdSandbox(ctx, CONFIG, {
      name: "rig-1",
      snapshot: "ubuntu:24.04",
      resources: { vcpus: 4, memoryGib: 16, diskGib: 100 },
      autoStopInterval: 30,
      services: [],
      labels: { "amika-org-id": "org_1", "Bad Key": "x" },
    });
    expect(created.providerSandboxId).toBe("vm-1");
    expect(machines.create).toHaveBeenCalledWith({
      name: "rig-1",
      isolated: true,
      labels: {
        "amika-org-id": "org_1",
        "amika-sandbox-name": "rig-1",
        "amika-create-id": expect.stringMatching(/^[0-9a-f-]{36}$/),
        "amika-managed": "true",
      },
      config: { vcpu: 4, memory: "16G", autoSuspendTimeout: 1800 },
    });
    expect(machines.waitUntilReady).toHaveBeenCalledWith("vm-1", {
      timeout: 300_000,
    });
    expect(machines.exec.mock.calls[0][1].command).toMatch(
      /^bash -c .*useradd/s,
    );
  });

  it("finds and deletes a machine whose create answer was lost", async () => {
    machines.create.mockRejectedValue(new Error("connection reset"));
    machines.list.mockResolvedValue([{ id: "vm-lost" }]);
    await expect(
      createBoxdSandbox(ctx, CONFIG, {
        name: "rig-3",
        snapshot: "ubuntu:24.04",
        services: [],
      }),
    ).rejects.toThrow(/connection reset/);
    const createId = machines.create.mock.calls[0][0].labels["amika-create-id"];
    expect(machines.list).toHaveBeenCalledWith({
      labels: { "amika-create-id": createId },
    });
    expect(machines.delete).toHaveBeenCalledWith("vm-lost");
  });

  it("routes each service and closes the default route before boot", async () => {
    machines.create.mockResolvedValue({ id: "vm-4", name: "rig-4" });
    let routedBeforeReady: Array<string | null> = [];
    machines.waitUntilReady.mockImplementationOnce(async () => {
      routedBeforeReady = routes.map((r) => r.name);
    });
    const created = await createBoxdSandbox(ctx, CONFIG, {
      name: "rig-4",
      snapshot: "ubuntu:24.04",
      services: [AMIKAD],
    });
    expect(created.services).toEqual([AMIKAD]);
    expect(machines.proxies.setPort).toHaveBeenCalledWith("vm-4", 1);
    expect(machines.proxies.create).toHaveBeenCalledWith(
      "vm-4",
      "amika-60999",
      60999,
    );
    expect(routedBeforeReady).toEqual([null, "amika-60999"]);
  });

  it("deletes the machine when the rig user cannot be made", async () => {
    machines.create.mockResolvedValue({ id: "vm-2", name: "rig-2" });
    machines.exec.mockResolvedValue({ stdout: "", stderr: "no", exitCode: 1 });
    await expect(
      createBoxdSandbox(ctx, CONFIG, {
        name: "rig-2",
        snapshot: "ubuntu:24.04",
        services: [],
      }),
    ).rejects.toThrow(/amika user/);
    expect(machines.delete).toHaveBeenCalledWith("vm-2");
  });
});

describe("run state", () => {
  it("wakes a sleeping machine on start and before stop", async () => {
    machines.get.mockResolvedValue({ status: "hibernated" });
    await startBoxdSandbox(CONFIG, "vm-1", 0);
    expect(machines.wake).toHaveBeenCalledWith("vm-1");
    expect(machines.setAutoSuspendTimeout).toHaveBeenCalledWith("vm-1", 0);

    vi.clearAllMocks();
    machines.get.mockResolvedValue({ status: "suspended" });
    await stopBoxdSandbox(CONFIG, "vm-1");
    expect(machines.wake).toHaveBeenCalled();
    expect(machines.stop).toHaveBeenCalledWith("vm-1");
  });

  it("flushes the guest's writes before stopping a running machine", async () => {
    machines.get.mockResolvedValue({ status: "running" });
    const order: string[] = [];
    machines.exec.mockImplementation(async () => {
      order.push("sync");
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    machines.stop.mockImplementation(async () => {
      order.push("stop");
    });
    await stopBoxdSandbox(CONFIG, "vm-1");
    expect(machines.exec).toHaveBeenCalledWith("vm-1", {
      command: "bash -c 'sync'",
      timeout: 60_000,
    });
    expect(order).toEqual(["sync", "stop"]);
  });

  it("waits for a woken machine to be ready before flushing it", async () => {
    machines.get.mockResolvedValue({ status: "suspended" });
    const order: string[] = [];
    machines.wake.mockImplementation(async () => {
      order.push("wake");
    });
    machines.waitUntilReady.mockImplementation(async () => {
      order.push("ready");
    });
    machines.exec.mockImplementation(async () => {
      order.push("sync");
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    machines.stop.mockImplementation(async () => {
      order.push("stop");
    });
    await stopBoxdSandbox(CONFIG, "vm-1");
    expect(order).toEqual(["wake", "ready", "sync", "stop"]);
  });

  it("stops a woken machine that never becomes ready", async () => {
    machines.get.mockResolvedValue({ status: "hibernated" });
    machines.waitUntilReady.mockRejectedValueOnce(new Error("not ready"));
    await stopBoxdSandbox(CONFIG, "vm-1");
    expect(machines.stop).toHaveBeenCalledWith("vm-1");
  });

  it("stops even when the flush fails", async () => {
    machines.get.mockResolvedValue({ status: "running" });
    machines.exec.mockRejectedValue(new Error("exec timed out"));
    await stopBoxdSandbox(CONFIG, "vm-1");
    expect(machines.stop).toHaveBeenCalledWith("vm-1");
  });

  it("skips the flush on a machine that is not running", async () => {
    machines.get.mockResolvedValue({ status: "failed" });
    await stopBoxdSandbox(CONFIG, "vm-1");
    expect(machines.exec).not.toHaveBeenCalled();
    expect(machines.stop).toHaveBeenCalledWith("vm-1");

    vi.clearAllMocks();
    machines.get.mockResolvedValue({ status: "stopped" });
    await stopBoxdSandbox(CONFIG, "vm-1");
    expect(machines.exec).not.toHaveBeenCalled();
    expect(machines.stop).not.toHaveBeenCalled();
  });

  it.each([
    ["pending", "starting"],
    ["running", "running"],
    ["hibernated", "suspended"],
    ["stopped", "stopped"],
    ["failed", "failed"],
    ["destroyed", "unknown"],
  ])("maps %s to %s", (raw, status) => {
    expect(mapBoxdSandboxState(raw)).toBe(status);
  });
});

describe("services", () => {
  it("serves each port on its own named route", async () => {
    const { services } = await refreshBoxdUrls(CONFIG, "vm-1", [AMIKAD, WEB]);
    expect(services).toEqual([
      {
        ...AMIKAD,
        url: "https://amika-60999.rig-1.boxd.sh",
        hostPort: 443,
      },
      { ...WEB, url: "https://amika-3000.rig-1.boxd.sh", hostPort: 443 },
    ]);
    // The default route no longer follows the machine's ports.
    expect(routes.find((r) => r.name === null)?.port).toBe(1);
  });

  it("reuses a route made by a racing call", async () => {
    routes.push({
      name: "amika-3000",
      port: 3000,
      domain: "amika-3000.rig-1.boxd.sh",
    });
    machines.proxies.list.mockResolvedValueOnce([
      { name: null, port: 3000, domain: "rig-1.boxd.sh" },
    ]);
    const { services } = await refreshBoxdUrls(CONFIG, "vm-1", [WEB]);
    expect(services[0]!.url).toBe("https://amika-3000.rig-1.boxd.sh");
  });

  it("removes only Amika's routes on ports no service wants", async () => {
    await syncBoxdRoutes(CONFIG, "vm-1", [AMIKAD, WEB]);
    routes.push({ name: "mine", port: 8080, domain: "mine.rig-1.boxd.sh" });
    await syncBoxdRoutes(CONFIG, "vm-1", [AMIKAD]);
    expect(routes.map((r) => r.name).sort()).toEqual([
      "amika-60999",
      "mine",
      null,
    ]);
  });

  it("points Amika's route back at its port", async () => {
    routes.push({
      name: "amika-3000",
      port: 8080,
      domain: "amika-3000.rig-1.boxd.sh",
    });
    await refreshBoxdUrls(CONFIG, "vm-1", [WEB]);
    expect(machines.proxies.setPort).toHaveBeenCalledWith("vm-1", 3000, {
      name: "amika-3000",
    });
    expect(routes.find((r) => r.name === "amika-3000")?.port).toBe(3000);
  });

  it("leaves routes whose names only look like Amika's", async () => {
    routes.push(
      { name: "amika-080", port: 80, domain: "amika-080.rig-1.boxd.sh" },
      { name: "amika-99999", port: 9, domain: "amika-99999.rig-1.boxd.sh" },
    );
    await syncBoxdRoutes(CONFIG, "vm-1", []);
    expect(routes.map((r) => r.name).sort()).toEqual([
      "amika-080",
      "amika-99999",
      null,
    ]);
  });

  it("refuses a service a route cannot carry", async () => {
    await expect(
      refreshBoxdUrls(CONFIG, "vm-1", [{ ...WEB, protocol: "udp" as const }]),
    ).rejects.toThrow(/HTTP only/);
  });
});

describe("sizes", () => {
  it("takes only boxd's classes", () => {
    expect(boxdSizeFor({ vcpus: 2, memoryGib: 8, diskGib: 100 })).toEqual({
      vcpu: 2,
      memory: "8G",
    });
    expect(() => boxdSizeFor({ vcpus: 2, memoryGib: 4, diskGib: 10 })).toThrow(
      /no machine/,
    );
  });

  it("lists the classes under the org's quota", async () => {
    orgs.getMachineDefaults.mockResolvedValue({
      ceilingVcpu: 4,
      ceilingMemoryBytes: 16 * 1024 ** 3,
    });
    expect((await listBoxdSizes(CONFIG)).map((s) => s.vcpus)).toEqual([
      1, 2, 4,
    ]);
  });
});
