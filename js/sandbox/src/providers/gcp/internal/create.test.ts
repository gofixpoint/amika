import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxCtx } from "../../../logger";
import { SandboxLeftBehindError } from "../../provider";
import { gcpTarget } from "./client";
import { createGcpSandbox } from "./operations";
import { TEST_CONFIG } from "./test-key";

vi.mock("./firewall", async (orig) => ({
  ...(await orig<typeof import("./firewall")>()),
  ensureGcpSshFirewall: vi.fn(async () => {}),
}));
vi.mock("./ssh", async (orig) => ({
  ...(await orig<typeof import("./ssh")>()),
  waitForGcpSsh: vi.fn(async () => {}),
  closeGcpSsh: vi.fn(),
}));
vi.mock("./exec", () => ({
  execGcpCommand: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
}));

const ssh = await import("./ssh");
const exec = await import("./exec");

const target = gcpTarget(TEST_CONFIG);
const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
const ctx = { logger, childCtx: () => ctx } as unknown as SandboxCtx;
const INPUT = { name: "rig", snapshot: "", services: [] };

interface Fake {
  /** What the instance insert's operation answers. */
  insert: () => Response;
  /** The VM a GET finds: "ours", "another" create's, or none. */
  instance: "ours" | "another" | "none";
  deleteStatus: number;
}

/** Stub Google's token and Compute APIs; return the requests sent. */
function fakeGoogle(fake: Fake): Array<{ method: string; url: string }> {
  const sent: Array<{ method: string; url: string }> = [];
  let createId = "";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      // The client passes a URL object; the token request, a string.
      const url = String(input);
      const method = init?.method ?? "GET";
      sent.push({ method, url });
      if (url.startsWith("https://oauth2.googleapis.com/token")) {
        return Response.json({ access_token: "t", expires_in: 3600 });
      }
      if (method === "POST" && /\/instances\?/.test(url)) {
        const body = JSON.parse(String(init?.body)) as {
          metadata: { items: Array<{ key: string; value: string }> };
        };
        createId =
          body.metadata.items.find((i) => i.key === "amika-create-id")?.value ??
          "";
        return fake.insert();
      }
      if (method === "GET" && /\/instances\/[^/?]+(\?|$)/.test(url)) {
        if (fake.instance === "none") {
          return Response.json(
            { error: { code: 404, message: "not found" } },
            { status: 404 },
          );
        }
        return Response.json({
          name: "rig",
          status: "RUNNING",
          metadata: {
            items: [
              {
                key: "amika-create-id",
                value: fake.instance === "ours" ? createId : "someone-else",
              },
            ],
          },
        });
      }
      if (method === "DELETE") {
        return fake.deleteStatus === 200
          ? Response.json({ name: "op-del", status: "RUNNING", zone: "z" })
          : Response.json(
              { error: { code: 403, message: "denied" } },
              { status: fake.deleteStatus },
            );
      }
      throw new Error(`unexpected ${method} ${url}`);
    }),
  );
  return sent;
}

const done = () => Response.json({ name: "op", status: "DONE", zone: "z" });
const failedOp = () =>
  Response.json({
    name: "op",
    status: "DONE",
    zone: "z",
    error: { errors: [{ code: "QUOTA_EXCEEDED", message: "quota" }] },
  });
const deletes = (sent: Array<{ method: string }>) =>
  sent.filter((r) => r.method === "DELETE").length;

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("createGcpSandbox", () => {
  it("creates the VM and turns off the sudo log, checking the rule is in", async () => {
    fakeGoogle({ insert: done, instance: "ours", deleteStatus: 200 });
    const created = await createGcpSandbox(ctx, target, INPUT);
    expect(created.providerSandboxId).toBe("rig");
    const script = vi.mocked(exec.execGcpCommand).mock.calls[0][2];
    expect(script).toContain("89-amika-no-log");
    expect(script.trim().split("\n").at(-1)).toBe(
      "sudo -n test -f /etc/sudoers.d/89-amika-no-log",
    );
  });

  it("deletes its own VM when a later step fails", async () => {
    const sent = fakeGoogle({
      insert: done,
      instance: "ours",
      deleteStatus: 200,
    });
    vi.mocked(ssh.waitForGcpSsh).mockRejectedValueOnce(new Error("no ssh"));
    await expect(createGcpSandbox(ctx, target, INPUT)).rejects.toThrow(
      "no ssh",
    );
    expect(deletes(sent)).toBe(1);
  });

  it("never deletes a VM by that name that another create made", async () => {
    const sent = fakeGoogle({
      insert: done,
      instance: "another",
      deleteStatus: 200,
    });
    vi.mocked(ssh.waitForGcpSsh).mockRejectedValueOnce(new Error("no ssh"));
    await expect(createGcpSandbox(ctx, target, INPUT)).rejects.toThrow(
      "no ssh",
    );
    expect(deletes(sent)).toBe(0);
  });

  it("names a VM it could not delete", async () => {
    fakeGoogle({ insert: done, instance: "ours", deleteStatus: 403 });
    vi.mocked(ssh.waitForGcpSsh).mockRejectedValueOnce(new Error("no ssh"));
    const failed = await createGcpSandbox(ctx, target, INPUT).catch((e) => e);
    expect(failed).toBeInstanceOf(SandboxLeftBehindError);
    expect((failed as SandboxLeftBehindError).providerSandboxId).toBe("rig");
  });

  it("fails without a left-behind VM when the insert ended in an error", async () => {
    const sent = fakeGoogle({
      insert: failedOp,
      instance: "none",
      deleteStatus: 200,
    });
    const failed = await createGcpSandbox(ctx, target, INPUT).catch((e) => e);
    expect(failed).not.toBeInstanceOf(SandboxLeftBehindError);
    expect(deletes(sent)).toBe(0);
  });

  it("fails when the sudo rule is not in place", async () => {
    fakeGoogle({ insert: done, instance: "ours", deleteStatus: 200 });
    vi.mocked(exec.execGcpCommand).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "",
    });
    await expect(createGcpSandbox(ctx, target, INPUT)).rejects.toThrow(
      /sudo log/,
    );
  });

  it("touches nothing when the insert is refused, as for a taken name", async () => {
    const sent = fakeGoogle({
      insert: () =>
        Response.json(
          { error: { code: 409, message: "already exists" } },
          { status: 409 },
        ),
      instance: "another",
      deleteStatus: 200,
    });
    const failed = await createGcpSandbox(ctx, target, INPUT).catch((e) => e);
    expect(failed).not.toBeInstanceOf(SandboxLeftBehindError);
    expect(sent.filter((r) => r.method !== "POST")).toHaveLength(0);
  });
});
