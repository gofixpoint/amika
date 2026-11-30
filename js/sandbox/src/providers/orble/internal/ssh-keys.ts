/**
 * The Orble account's SSH keys (`/v1/ssh-keys`; Orble's SDK has no call
 * for them).
 *
 * Orble refuses to create a box until the account has an SSH key on file
 * ("add an SSH key first"). Amika never uses Orble's own SSH: commands and
 * files go through the API, and Amika's SSH goes through amikad. So when an
 * account has no key, create registers a placeholder: a public key whose
 * private half is made in memory and dropped at once, so it opens nothing.
 * A customer can register a key of their own instead, which gives them
 * Orble's direct SSH to the account's boxes.
 *
 * Keys are account-wide at Orble: one key opens every box of the account.
 */
import { generateKeyPairSync } from "node:crypto";
import { z } from "zod";
import type { OrbleConfig } from "../config";
import { isNotFound, OrbleApiError, requestJson, send } from "./client";

/** The name Amika's placeholder key is registered under. */
export const ORBLE_PLACEHOLDER_KEY_NAME = "amika-placeholder";

const keySchema = z.object({
  name: z.string(),
  public_key: z.string(),
  fingerprint: z.string(),
});

export type OrbleSshKey = z.infer<typeof keySchema>;

export async function listOrbleSshKeys(
  config: OrbleConfig,
): Promise<OrbleSshKey[]> {
  return requestJson(config, z.array(keySchema), "GET", "/ssh-keys");
}

/**
 * Register an OpenSSH public key (`ssh-ed25519 AAAA… comment`) on the
 * account. Orble answers 400 for anything else.
 */
export async function addOrbleSshKey(
  config: OrbleConfig,
  key: { name: string; publicKey: string },
): Promise<OrbleSshKey> {
  return requestJson(config, keySchema, "POST", "/ssh-keys", {
    json: { name: key.name, public_key: key.publicKey.trim() },
  });
}

/** Remove a key by its fingerprint. A key already gone is a no-op. */
export async function deleteOrbleSshKey(
  config: OrbleConfig,
  fingerprint: string,
): Promise<void> {
  try {
    const res = await send(
      config,
      "DELETE",
      `/ssh-keys/${encodeURIComponent(fingerprint)}`,
    );
    await res.body?.cancel();
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/**
 * Register the placeholder key when the account has no key at all. Two
 * creates racing on a new account may both add one, which Orble allows
 * (names may repeat). Should Orble refuse the second, a key is there all
 * the same, so a failed add is fine once the account has one.
 */
export async function ensureOrbleSshKey(config: OrbleConfig): Promise<void> {
  if ((await listOrbleSshKeys(config)).length > 0) return;
  try {
    await addOrbleSshKey(config, {
      name: ORBLE_PLACEHOLDER_KEY_NAME,
      publicKey: placeholderPublicKey(),
    });
  } catch (error) {
    if ((await listOrbleSshKeys(config)).length > 0) return;
    throw error;
  }
}

/** Orble's answer to a create on an account with no SSH key. */
export function isMissingSshKey(error: unknown): boolean {
  return (
    error instanceof OrbleApiError &&
    error.status === 400 &&
    /add an SSH key/i.test(error.message)
  );
}

/**
 * A fresh ed25519 public key in OpenSSH form. The private half is never
 * kept, so the key opens nothing. Exported for tests.
 */
export function placeholderPublicKey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const type = Buffer.from("ssh-ed25519");
  const blob = Buffer.concat([lengthPrefixed(type), lengthPrefixed(raw)]);
  return `ssh-ed25519 ${blob.toString("base64")} ${ORBLE_PLACEHOLDER_KEY_NAME}`;
}

function lengthPrefixed(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}
