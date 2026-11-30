import { createPublicKey } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureOrbleSshKey,
  ORBLE_PLACEHOLDER_KEY_NAME,
  placeholderPublicKey,
} from "./ssh-keys";

const CONFIG = { apiKey: "orble_test", apiUrl: "https://orble.test" };

afterEach(() => vi.unstubAllGlobals());

describe("placeholderPublicKey", () => {
  it("is an OpenSSH ed25519 key that parses", () => {
    const key = placeholderPublicKey();
    const [type, blob, comment] = key.split(" ");
    expect(type).toBe("ssh-ed25519");
    expect(comment).toBe(ORBLE_PLACEHOLDER_KEY_NAME);
    const bytes = Buffer.from(blob!, "base64");
    // string "ssh-ed25519", then the 32-byte key.
    expect(bytes.readUInt32BE(0)).toBe(11);
    expect(bytes.subarray(4, 15).toString()).toBe("ssh-ed25519");
    expect(bytes.readUInt32BE(15)).toBe(32);
    const raw = bytes.subarray(19);
    expect(raw).toHaveLength(32);
    const parsed = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
      format: "jwk",
    });
    expect(parsed.asymmetricKeyType).toBe("ed25519");
  });

  it("is new each time", () => {
    expect(placeholderPublicKey()).not.toBe(placeholderPublicKey());
  });
});

describe("ensureOrbleSshKey", () => {
  function stub(keys: unknown[]): Array<{ method: string; body: unknown }> {
    const calls: Array<{ method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method: init.method ?? "GET", body });
        return new Response(
          JSON.stringify(
            init.method === "POST"
              ? { ...body, fingerprint: "SHA256:x" }
              : keys,
          ),
        );
      }),
    );
    return calls;
  }

  it("registers a placeholder when the account has no key", async () => {
    const calls = stub([]);
    await ensureOrbleSshKey(CONFIG);
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect(calls[1]!.body).toMatchObject({
      name: ORBLE_PLACEHOLDER_KEY_NAME,
      public_key: expect.stringMatching(/^ssh-ed25519 /),
    });
  });

  it("carries on when a racing create added a key first", async () => {
    let lists = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        if (init.method === "POST") {
          return new Response(JSON.stringify({ error: "name taken" }), {
            status: 409,
          });
        }
        lists += 1;
        return new Response(
          JSON.stringify(
            lists === 1
              ? []
              : [{ name: "x", public_key: "ssh-ed25519 A", fingerprint: "f" }],
          ),
        );
      }),
    );
    await expect(ensureOrbleSshKey(CONFIG)).resolves.toBeUndefined();
  });

  it("leaves an account that has a key alone", async () => {
    const calls = stub([
      { name: "mine", public_key: "ssh-ed25519 AAAA", fingerprint: "SHA256:y" },
    ]);
    await ensureOrbleSshKey(CONFIG);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });
});
