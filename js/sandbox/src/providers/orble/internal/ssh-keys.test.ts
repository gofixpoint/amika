import { afterEach, describe, expect, it, vi } from "vitest";
import { OrbleApiError } from "./client";
import { isMissingSshKey, listOrbleSshKeys } from "./ssh-keys";

const CONFIG = { apiKey: "orble_test", apiUrl: "https://orble.test" };

afterEach(() => vi.unstubAllGlobals());

describe("listOrbleSshKeys", () => {
  it("lists the account's keys", async () => {
    const key = {
      name: "me",
      public_key: "ssh-ed25519 AAAA",
      fingerprint: "f",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify([key]))),
    );
    expect(await listOrbleSshKeys(CONFIG)).toEqual([key]);
  });
});

describe("isMissingSshKey", () => {
  it("knows Orble's refusal for want of a key", () => {
    expect(
      isMissingSshKey(
        new OrbleApiError(400, "add an SSH key first: orble keys add"),
      ),
    ).toBe(true);
    expect(isMissingSshKey(new OrbleApiError(400, "bad size"))).toBe(false);
    expect(isMissingSshKey(new Error("add an SSH key first"))).toBe(false);
  });
});
