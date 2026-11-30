import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatRecord,
  OWNED_PORTS_PATH,
  parseRecord,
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

/** The record entry for a token port, as the module writes it. */
function tokenEntry(token: string): string {
  return `token:${createHash("sha256").update(token).digest("hex").slice(0, 32)}`;
}

/** A signed record of box `b`. */
function signed(entries: Array<[number, string]>): string {
  return formatRecord(CONFIG, "b", new Map(entries));
}

/**
 * Orble's shared ports for box `b`, in memory, with each token port's
 * token, and the box's record file (null: none yet).
 */
function fakeOrble(
  shared: Array<{ port: number; access: string; token?: string }> = [],
  recordText: string | null = null,
) {
  const calls: Call[] = [];
  const ports = new Map(shared.map((p) => [p.port, p.access]));
  const tokens = new Map(
    shared.filter((p) => p.token).map((p) => [p.port, p.token!]),
  );
  const record = { value: recordText };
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
          return new Response(
            JSON.stringify({ error: "couldn't read it: no such file" }),
            { status: 400 },
          );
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
      const address = (p: number) => `https://p${p}-b.orble.tech/`;
      if (method === "GET") {
        return new Response(
          JSON.stringify(
            [...ports].map(([p, access]) => ({
              port: p,
              access,
              url: address(p),
              ...(tokens.has(p) ? { token: tokens.get(p) } : {}),
            })),
          ),
        );
      }
      if (method === "PUT") {
        ports.set(port, body.access);
        if (body.access === "token" && !tokens.has(port)) {
          tokens.set(port, `tok-${port}`);
        }
        if (body.access !== "token") tokens.delete(port);
        return new Response(
          JSON.stringify({ url: address(port), token: tokens.get(port) }),
        );
      }
      if (method === "DELETE") {
        ports.delete(port);
        tokens.delete(port);
        return new Response("{}");
      }
      tokens.set(port, "rotated");
      return new Response(
        JSON.stringify({ url: address(port), token: "rotated" }),
      );
    }),
  );
  const owned = () =>
    record.value === null ? [] : [...parseRecord(CONFIG, "b", record.value)];
  return { calls, ports, tokens, record, owned };
}

describe("refreshOrbleUrls", () => {
  it("shares amikad publicly and other services by token", async () => {
    const { ports, owned } = fakeOrble();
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
    expect(owned()).toEqual([
      [3000, tokenEntry("tok-3000")],
      [60999, "public"],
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

  it("uses a member's wanted port as it is, and never takes it", async () => {
    // A member shares 3000 by token before an Amika service wants it.
    const { ports, calls, owned } = fakeOrble([
      { port: 3000, access: "token", token: "theirs" },
    ]);
    const { services } = await refreshOrbleUrls(CONFIG, "b", [WEB]);
    expect(services[0]!.url).toBe(
      "https://p3000-b.orble.tech/?orble_preview_token=theirs",
    );
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    await syncOrbleRoutes(CONFIG, "b", [WEB]);
    await syncOrbleRoutes(CONFIG, "b", []);
    expect(ports.get(3000)).toBe("token");
    expect(owned()).toEqual([]);
  });
});

describe("syncOrbleRoutes", () => {
  it("stops sharing only Amika's unwanted ports", async () => {
    const { ports, owned } = fakeOrble(
      [
        { port: 60999, access: "public" },
        { port: 3000, access: "token", token: "tok-3000" },
        // Shared by the account's members with `orble port`.
        { port: 4000, access: "public" },
        { port: 8080, access: "private" },
      ],
      signed([
        [3000, tokenEntry("tok-3000")],
        [60999, "public"],
      ]),
    );
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect([...ports]).toEqual([
      [60999, "public"],
      [4000, "public"],
      [8080, "private"],
    ]);
    expect(owned()).toEqual([[60999, "public"]]);
  });

  it("shares a desired port that is missing or has the wrong access", async () => {
    const { calls, ports } = fakeOrble(
      [{ port: 60999, access: "token", token: "tok-60999" }],
      signed([[60999, tokenEntry("tok-60999")]]),
    );
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD, WEB]);
    expect(ports.get(60999)).toBe("public");
    expect(ports.get(3000)).toBe("token");
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  });

  it("removes nothing on a box with no record", async () => {
    const { ports } = fakeOrble([{ port: 3000, access: "token", token: "t" }]);
    await syncOrbleRoutes(CONFIG, "b", []);
    expect(ports.get(3000)).toBe("token");
  });

  it("leaves a port a member shares after Amika stopped sharing it", async () => {
    const { ports, tokens } = fakeOrble();
    await refreshOrbleUrls(CONFIG, "b", [AMIKAD, WEB]);
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    // A member shares 3000 themselves with `orble port`.
    ports.set(3000, "token");
    tokens.set(3000, "member");
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect(ports.get(3000)).toBe("token");
  });

  it("drops the claim on a port Orble refused to share", async () => {
    const { ports, tokens, owned } = fakeOrble(
      [{ port: 60999, access: "public" }],
      signed([[60999, "public"]]),
    );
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
    expect(owned()).toEqual([[60999, "public"]]);
    // A member who shares 3000 later keeps it.
    vi.mocked(fetch).mockImplementation(real);
    ports.set(3000, "token");
    tokens.set(3000, "member");
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect(ports.get(3000)).toBe("token");
  });

  it("keeps the claim on a share whose answer was lost", async () => {
    const { ports, owned } = fakeOrble();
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
    expect(owned()).toEqual([[3000, tokenEntry("tok-3000")]]);
    // So a later sync still stops sharing it.
    vi.mocked(fetch).mockImplementation(real);
    await syncOrbleRoutes(CONFIG, "b", []);
    expect(ports.has(3000)).toBe(false);
  });
});

describe("edge cases of ownership", () => {
  it("never unshares a public port, only forgets it", async () => {
    const { ports, owned } = fakeOrble(
      [{ port: 60999, access: "public" }],
      signed([[60999, "public"]]),
    );
    await syncOrbleRoutes(CONFIG, "b", []);
    expect(ports.get(60999)).toBe("public");
    expect(owned()).toEqual([]);
  });

  it("cannot take a member's public port with an old record played back", async () => {
    const { ports, record } = fakeOrble();
    await refreshOrbleUrls(CONFIG, "b", [AMIKAD]);
    const old = record.value;
    await syncOrbleRoutes(CONFIG, "b", []);
    // The member opens 60999 publicly; the guest restores the old record.
    ports.set(60999, "public");
    record.value = old;
    await syncOrbleRoutes(CONFIG, "b", []);
    expect(ports.get(60999)).toBe("public");
  });

  it("leaves a port a member shares just before Amika's share", async () => {
    const { ports, tokens, calls, owned } = fakeOrble();
    const real = vi.mocked(fetch).getMockImplementation()!;
    let lists = 0;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && String(url).endsWith("/ports") && ++lists === 2) {
        // Between Amika's first look and its share, a member shares 3000.
        ports.set(3000, "token");
        tokens.set(3000, "member");
      }
      return real(url, init);
    });
    const { services } = await refreshOrbleUrls(CONFIG, "b", [WEB]);
    expect(services[0]!.url).toContain("orble_preview_token=member");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(owned()).toEqual([]);
  });

  it("records an access change whose answer was lost", async () => {
    const { ports, owned } = fakeOrble(
      [{ port: 60999, access: "token", token: "tok-60999" }],
      signed([[60999, tokenEntry("tok-60999")]]),
    );
    const real = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === "PUT" && String(url).includes("/ports/60999")) {
        await real(url, init);
        throw new TypeError("fetch failed");
      }
      return real(url, init);
    });
    await expect(syncOrbleRoutes(CONFIG, "b", [AMIKAD])).rejects.toThrow(
      /fetch failed/,
    );
    expect(ports.get(60999)).toBe("public");
    expect(owned()).toEqual([[60999, "public"]]);
  });
});

describe("a record the guest edits", () => {
  it("is not trusted when a member's port is written into it", async () => {
    const { ports, record } = fakeOrble(
      [
        { port: 60999, access: "public" },
        { port: 4000, access: "public" },
      ],
      signed([[60999, "public"]]),
    );
    // The guest adds the member's port 4000 to the record.
    const edited = JSON.parse(record.value!);
    edited.ports["4000"] = "public";
    record.value = JSON.stringify(edited);
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect(ports.get(4000)).toBe("public");
  });

  it("cannot take a member's port with an old record played back", async () => {
    const { ports, tokens, record } = fakeOrble();
    await refreshOrbleUrls(CONFIG, "b", [AMIKAD, WEB]);
    const old = record.value;
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    // A member shares 3000; the guest restores the record that listed it.
    ports.set(3000, "token");
    tokens.set(3000, "member");
    record.value = old;
    await syncOrbleRoutes(CONFIG, "b", [AMIKAD]);
    expect(ports.get(3000)).toBe("token");
  });

  it("is not trusted from another box", () => {
    const text = signed([[3000, "public"]]);
    expect([...parseRecord(CONFIG, "other", text)]).toEqual([]);
    expect([
      ...parseRecord({ ...CONFIG, apiKey: "orble_other" }, "b", text),
    ]).toEqual([]);
    expect([...parseRecord(CONFIG, "b", "3000,60999")]).toEqual([]);
  });
});

describe("tokenUrl", () => {
  it("puts the token in the query", () => {
    expect(tokenUrl("https://x.orble.tech/", "t")).toBe(
      "https://x.orble.tech/?orble_preview_token=t",
    );
  });
});
