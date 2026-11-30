import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatPorts,
  OWNED_PORTS_PATH,
  parsePorts,
  refreshOrbleUrls,
  syncOrbleRoutes,
  tokenUrl,
} from "./services";

const CONFIG = { apiKey: "orble_test", apiUrl: "https://orble.test" };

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

afterEach(() => vi.unstubAllGlobals());

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/**
 * Orble's shared ports for one box, in memory, and the box's record of the
 * ports Amika owns (null: no record yet).
 */
function fakeOrble(
  shared: Array<{ port: number; access: string }> = [],
  owned: string | null = null,
) {
  const calls: Call[] = [];
  const ports = new Map(shared.map((p) => [p.port, p.access]));
  const record = { value: owned };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      const method = init.method ?? "GET";
      if (path.endsWith("/files")) {
        expect(parsed.searchParams.get("path")).toBe(OWNED_PORTS_PATH);
        if (method === "PUT") {
          record.value = new TextDecoder().decode(init.body as Uint8Array);
          return new Response("{}");
        }
        if (record.value === null) {
          return new Response(JSON.stringify({ error: "no such file" }), {
            status: 404,
          });
        }
        const bytes = Buffer.byteLength(record.value);
        return new Response(
          JSON.stringify({
            content: record.value,
            encoding: "utf-8",
            offset: 0,
            bytes,
            size: bytes,
          }),
        );
      }
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      const port = Number(path.match(/\/ports\/(\d+)/)?.[1]);
      const address = `https://p${port}-b.orble.tech/`;
      if (method === "GET") {
        return new Response(
          JSON.stringify(
            [...ports].map(([p, access]) => ({
              port: p,
              access,
              url: `https://p${p}-b.orble.tech/`,
              ...(access === "token" ? { token: `tok-${p}` } : {}),
            })),
          ),
        );
      }
      if (method === "PUT") {
        ports.set(port, body.access);
        return new Response(
          JSON.stringify(
            body.access === "token"
              ? { url: address, token: `tok-${port}` }
              : { url: address },
          ),
        );
      }
      if (method === "DELETE") {
        ports.delete(port);
        return new Response("{}");
      }
      return new Response(JSON.stringify({ url: address, token: "rotated" }));
    }),
  );
  return { calls, ports, record };
}

describe("refreshOrbleUrls", () => {
  it("shares amikad publicly and other services by token", async () => {
    const { ports } = fakeOrble();
    const { services } = await refreshOrbleUrls(CONFIG, "b", [AMIKAD, WEB]);
    expect(services).toEqual([
      { ...AMIKAD, url: "https://p60999-b.orble.tech/", hostPort: 443 },
      {
        ...WEB,
        url: "https://p3000-b.orble.tech/?orble_preview_token=tok-3000",
        hostPort: 443,
      },
    ]);
    expect([...ports]).toEqual([
      [60999, "public"],
      [3000, "token"],
    ]);
  });

  it("keeps a port by token when a service on it does not guard itself", async () => {
    const { ports } = fakeOrble();
    await refreshOrbleUrls(CONFIG, "b", [
      AMIKAD,
      { ...WEB, containerPort: 60999 },
    ]);
    expect(ports.get(60999)).toBe("token");
  });

  it("makes a token when sharing again returns none", async () => {
    const { calls } = fakeOrble();
    // Sharing answers without the token, as for a port shared before.
    const real = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      init?.method === "PUT" && String(url).includes("/ports/")
        ? new Response(JSON.stringify({ url: "https://p3000-b.orble.tech/" }))
        : real(url, init),
    );
    const { services } = await refreshOrbleUrls(CONFIG, "b", [WEB]);
    expect(services[0]!.url).toContain("orble_preview_token=rotated");
    expect(calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/v1/boxes/b/ports/3000/token",
    });
  });

  it("refuses a service a shared port cannot carry", async () => {
    fakeOrble();
    await expect(
      refreshOrbleUrls(CONFIG, "b", [{ ...WEB, protocol: "udp" as const }]),
    ).rejects.toThrow(/HTTP ports only/);
  });
});

describe("syncOrbleRoutes", () => {
  it("stops sharing only Amika's unwanted ports", async () => {
    const { ports } = fakeOrble(
      [
        { port: 60999, access: "public" },
        { port: 3000, access: "token" },
        // Shared by the account's members with `orble port`.
        { port: 4000, access: "public" },
        { port: 8080, access: "private" },
      ],
      "3000,60999",
    );
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect([...ports]).toEqual([
      [60999, "public"],
      [4000, "public"],
      [8080, "private"],
    ]);
  });

  it("records the ports it shares, and drops one it stops sharing", async () => {
    const { record } = fakeOrble();
    await refreshOrbleUrls(CONFIG, "b", [AMIKAD, WEB]);
    expect(record.value).toBe("3000,60999");
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect(record.value).toBe("60999");
  });

  it("leaves a port a member shares after Amika stopped sharing it", async () => {
    const { ports } = fakeOrble();
    await refreshOrbleUrls(CONFIG, "b", [AMIKAD, WEB]);
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    // A member shares 3000 themselves with `orble port`.
    ports.set(3000, "public");
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect(ports.get(3000)).toBe("public");
  });

  it("drops the claim on a port Orble refused to share", async () => {
    const { record, ports } = fakeOrble([], "60999");
    const real = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      init?.method === "PUT" && String(url).includes("/ports/3000")
        ? new Response(
            JSON.stringify({
              error: "token ports are for accounts that have added credit",
            }),
            { status: 403 },
          )
        : real(url, init),
    );
    await expect(refreshOrbleUrls(CONFIG, "b", [AMIKAD, WEB])).rejects.toThrow(
      /added credit/,
    );
    expect(record.value).toBe("60999");
    // A member who shares 3000 later keeps it.
    vi.mocked(fetch).mockImplementation(real);
    ports.set(3000, "public");
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect(ports.get(3000)).toBe("public");
  });

  it("drops a recorded port that is not shared and not wanted", async () => {
    const { record } = fakeOrble(
      [{ port: 60999, access: "public" }],
      "3000,60999",
    );
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect(record.value).toBe("60999");
  });

  it("uses a member's wanted port as it is, and never takes it", async () => {
    // A member shares 3000 publicly before an Amika service wants it.
    const { ports, record, calls } = fakeOrble([
      { port: 3000, access: "public" },
    ]);
    const { services } = await refreshOrbleUrls(CONFIG, "b", [WEB]);
    expect(services[0]!.url).toBe("https://p3000-b.orble.tech/");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    await syncOrbleRoutes(CONFIG, "b", [WEB]);
    expect(ports.get(3000)).toBe("public");
    await syncOrbleRoutes(CONFIG, "b", []);
    expect(ports.get(3000)).toBe("public");
    expect(record.value ?? "").not.toContain("3000");
  });

  it("keeps the claim on a share whose answer was lost", async () => {
    const { ports, record } = fakeOrble([], "60999");
    const real = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === "PUT" && String(url).includes("/ports/3000")) {
        // Orble applies the share; every answer is lost.
        await real(url, init);
        throw new TypeError("fetch failed");
      }
      return real(url, init);
    });
    await expect(refreshOrbleUrls(CONFIG, "b", [WEB])).rejects.toThrow(
      /fetch failed/,
    );
    expect(ports.get(3000)).toBe("token");
    expect(record.value).toBe("3000,60999");
    // So a later sync still stops sharing it.
    vi.mocked(fetch).mockImplementation(real);
    await syncOrbleRoutes(CONFIG, "b", []);
    expect(ports.has(3000)).toBe(false);
  });

  it("removes nothing on a box with no record", async () => {
    const { ports } = fakeOrble([{ port: 3000, access: "token" }]);
    await syncOrbleRoutes(CONFIG, "b", []);
    expect(ports.get(3000)).toBe("token");
  });

  it("shares a desired port that is missing or has the wrong access", async () => {
    const { calls, ports } = fakeOrble(
      [{ port: 60999, access: "token" }],
      "60999",
    );
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD, WEB]);
    expect(ports.get(60999)).toBe("public");
    expect(ports.get(3000)).toBe("token");
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  });
});

describe("the owned-ports record", () => {
  it("reads back what it writes, ignoring what is not a port", () => {
    expect(formatPorts([60999, 3000, 3000])).toBe("3000,60999");
    expect([...parsePorts("3000, 60999,,x,0,70000")]).toEqual([3000, 60999]);
  });
});

describe("tokenUrl", () => {
  it("puts the token in the query", () => {
    expect(tokenUrl("https://x.orble.tech/", "t")).toBe(
      "https://x.orble.tech/?orble_preview_token=t",
    );
  });
});
