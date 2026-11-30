import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshOrbleUrls, syncOrbleRoutes, tokenUrl } from "./services";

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

/** Orble's shared ports for one box, in memory. */
function fakeOrble(shared: Array<{ port: number; access: string }> = []) {
  const calls: Call[] = [];
  const ports = new Map(shared.map((p) => [p.port, p.access]));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const method = init.method ?? "GET";
      calls.push({ method, path, body });
      const port = Number(path.match(/\/ports\/(\d+)/)?.[1]);
      const address = `https://p${port}-b.orble.tech/`;
      if (method === "GET") {
        return new Response(
          JSON.stringify(
            [...ports].map(([p, access]) => ({ port: p, access })),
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
  return { calls, ports };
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
    vi.mocked(fetch).mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ url: "https://p3000-b.orble.tech/" })),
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
  it("stops sharing unwanted public and token ports, not private ones", async () => {
    const { ports } = fakeOrble([
      { port: 60999, access: "public" },
      { port: 3000, access: "token" },
      { port: 8080, access: "private" },
    ]);
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect([...ports]).toEqual([
      [60999, "public"],
      [8080, "private"],
    ]);
  });

  it("shares a desired port that is missing or has the wrong access", async () => {
    const { calls, ports } = fakeOrble([{ port: 60999, access: "token" }]);
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD, WEB]);
    expect(ports.get(60999)).toBe("public");
    expect(ports.get(3000)).toBe("token");
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  });
});

describe("tokenUrl", () => {
  it("puts the token in the query", () => {
    expect(tokenUrl("https://x.orble.tech/", "t")).toBe(
      "https://x.orble.tech/?orble_preview_token=t",
    );
  });
});
