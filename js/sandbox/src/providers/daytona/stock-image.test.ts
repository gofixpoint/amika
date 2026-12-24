import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxCtx } from "../../logger";
import type { DaytonaConfig } from "./config";
import { leftBehindSandboxId } from "../provider";
import { fakeDaytonaSandbox } from "./internal/test-support";

const fake = { current: fakeDaytonaSandbox() };
const uploads: string[] = [];
vi.mock("./internal/client", () => ({
  getDaytonaClient: () => ({
    get: async () => ({
      ...(fake.current.sandbox as object),
      fs: {
        uploadFile: async (_content: Buffer, path: string) => {
          uploads.push(path);
        },
      },
    }),
  }),
}));

const ops = vi.hoisted(() => ({
  createDaytonaSandbox: vi.fn(),
  startDaytonaSandbox: vi.fn(),
  deleteDaytonaSandbox: vi.fn(),
}));
vi.mock("./internal/operations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./internal/operations")>()),
  ...ops,
}));

const { default: daytonaProvider } = await import("./provider");
const { openDaytonaAdapter } = await import("./internal/operations");

const BASE: DaytonaConfig = {
  apiKey: "dtn_test",
  apiUrl: "https://app.daytona.io/api",
  useVm: true,
};
const STOCK: DaytonaConfig = { ...BASE, bootsStockImage: true };
const logger = { info: vi.fn(), warn: vi.fn() };
const ctx = { logger, childCtx: () => ctx } as unknown as SandboxCtx;
const INPUT = { name: "rig", snapshot: "daytona-vm-small", services: [] };

beforeEach(() => {
  vi.clearAllMocks();
  fake.current = fakeDaytonaSandbox();
  uploads.length = 0;
  ops.deleteDaytonaSandbox.mockResolvedValue(undefined);
  ops.startDaytonaSandbox.mockResolvedValue(undefined);
  ops.createDaytonaSandbox.mockResolvedValue({
    provider: "daytona",
    providerSandboxId: "sb-1",
    services: [],
    envVars: {},
  });
});

const ranUseradd = () =>
  fake.current.commands.some((c) => c.command.includes("useradd"));

describe("a Daytona sandbox on Daytona's own image", () => {
  it("makes the amika user at create", async () => {
    await daytonaProvider(STOCK).sandboxes.create(ctx, INPUT);
    expect(ranUseradd()).toBe(true);
  });

  it("deletes the sandbox when the amika user cannot be made", async () => {
    fake.current = fakeDaytonaSandbox((command) =>
      command.includes("useradd")
        ? { exitCode: 1, stderr: "useradd: failed" }
        : {},
    );
    const error = await daytonaProvider(STOCK)
      .sandboxes.create(ctx, INPUT)
      .catch((e: unknown) => e);
    expect(String(error)).toMatch(/amika user/);
    expect(ops.deleteDaytonaSandbox).toHaveBeenCalledWith(STOCK, "sb-1");
    // Deleted, so nothing is left behind to name.
    expect(leftBehindSandboxId(error)).toBeNull();
  });

  it("names the sandbox when it can be neither set up nor deleted", async () => {
    fake.current = fakeDaytonaSandbox((command) =>
      command.includes("useradd")
        ? { exitCode: 1, stderr: "useradd: failed" }
        : {},
    );
    ops.deleteDaytonaSandbox.mockRejectedValue(new Error("delete failed"));
    const error = await daytonaProvider(STOCK)
      .sandboxes.create(ctx, INPUT)
      .catch((e: unknown) => e);
    expect(leftBehindSandboxId(error)).toBe("sb-1");
  });

  it("makes sure of the amika user at start", async () => {
    await daytonaProvider(STOCK).sandboxes.get("sb-1").start();
    expect(ops.startDaytonaSandbox).toHaveBeenCalled();
    expect(ranUseradd()).toBe(true);
  });

  it("runs commands as amika", async () => {
    await daytonaProvider(STOCK).sandboxes.get("sb-1").exec("whoami");
    expect(fake.current.commands.at(-1)!.command).toMatch(/sudo .*-u amika/);
  });

  it("stages file writes outside either user's home", async () => {
    await daytonaProvider(STOCK)
      .sandboxes.get("sb-1")
      .writeFile("/home/amika/notes.txt", "hi");
    expect(uploads[0]).toMatch(/^\/run\/amika-staging\//);
  });

  it("clones over exec rather than Daytona's native clone", () => {
    expect(daytonaProvider(STOCK).sandboxes.get("sb-1").git).toBeNull();
  });

  it("opens a provisioning adapter that runs as amika", async () => {
    const adapter = await openDaytonaAdapter(STOCK, "sb-1");
    await adapter.exec("whoami");
    expect(fake.current.commands.at(-1)!.command).toMatch(/sudo .*-u amika/);
  });
});

describe("a Daytona sandbox on Amika's image", () => {
  it("is left as it was", async () => {
    const provider = daytonaProvider(BASE);
    await provider.sandboxes.create(ctx, INPUT);
    await provider.sandboxes.get("sb-1").exec("whoami");
    expect(ranUseradd()).toBe(false);
    expect(fake.current.commands.at(-1)!.command).not.toMatch(/-u amika/);
    expect(provider.sandboxes.get("sb-1").git).not.toBeNull();
  });
});
