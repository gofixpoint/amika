import { describe, expect, it, vi } from "vitest";
import type { SandboxService } from "../../types";
import type { SandboxCapability, ServiceCapability } from "../provider";
import { selfAuthOnlyCreate, selfAuthOnlyServices } from "./self-auth-services";

const AMIKAD: SandboxService = {
  name: "amikad",
  url: "",
  hostPort: 60999,
  containerPort: 60999,
  protocol: "tcp",
  authenticatesItself: true,
};
const WEB: SandboxService = {
  name: "web",
  url: "https://stale.example",
  hostPort: 3000,
  containerPort: 3000,
  protocol: "tcp",
};
const SERVED = { ...AMIKAD, url: "https://rig.example", hostPort: 443 };

describe("selfAuthOnlyServices", () => {
  const provider = {
    refreshUrls: vi.fn(async () => ({ services: [SERVED] })),
    syncRoutes: vi.fn(async () => undefined),
  } satisfies ServiceCapability;
  const services = selfAuthOnlyServices(provider);

  it("refreshes only the self-authenticating services", async () => {
    const { services: refreshed } = await services.refreshUrls("sb-1", [
      WEB,
      AMIKAD,
    ]);
    expect(provider.refreshUrls).toHaveBeenCalledWith("sb-1", [AMIKAD]);
    expect(refreshed).toEqual([{ ...WEB, url: "" }, SERVED]);
  });

  it("serves no port another kind of service also claims", async () => {
    const shared = { ...WEB, containerPort: AMIKAD.containerPort };
    provider.refreshUrls.mockClear();
    const { services: refreshed } = await services.refreshUrls("sb-1", [
      AMIKAD,
      shared,
    ]);
    expect(provider.refreshUrls).toHaveBeenCalledWith("sb-1", []);
    expect(refreshed).toEqual([
      { ...AMIKAD, url: "" },
      { ...shared, url: "" },
    ]);
  });

  it("syncs routes for the self-authenticating services only", async () => {
    await services.syncRoutes("sb-1", [WEB, AMIKAD]);
    expect(provider.syncRoutes).toHaveBeenCalledWith("sb-1", [AMIKAD]);
  });
});

describe("selfAuthOnlyCreate", () => {
  it("creates with the served services and returns the rest unserved", async () => {
    const create = vi.fn<SandboxCapability["create"]>(async (_ctx, input) => ({
      provider: "boxd",
      providerSandboxId: "vm-1",
      services: input.services,
    }));
    const sandbox = selfAuthOnlyCreate({ create, delete: vi.fn() });
    const created = await sandbox.create({} as never, {
      name: "rig",
      snapshot: "ubuntu:24.04",
      services: [WEB, AMIKAD],
    });
    expect(create.mock.calls[0]![1].services).toEqual([AMIKAD]);
    expect(created.services).toEqual([{ ...WEB, url: "" }, AMIKAD]);
  });
});
