/**
 * The Orble account's SSH keys (`/v1/ssh-keys`; Orble's SDK has no call
 * for them).
 *
 * Orble creates no box until the account has an SSH key on file ("add an
 * SSH key first"). Amika never uses Orble's SSH, and adds no key: the
 * account's owner adds one (`orble keys add`) before connecting it. A
 * control plane can check for one at connect (`listOrbleSshKeys`), and
 * create turns Orble's refusal into {@link OrbleSshKeyRequiredError}.
 */
import { z } from "zod";
import type { OrbleConfig } from "../config";
import { OrbleApiError, requestJson } from "./client";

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

/** Orble's answer to a create on an account with no SSH key. */
export function isMissingSshKey(error: unknown): boolean {
  return (
    error instanceof OrbleApiError &&
    error.status === 400 &&
    /add an SSH key/i.test(error.message)
  );
}

/** What to do when Orble refuses a create for want of an SSH key. */
export const ORBLE_SSH_KEY_REQUIRED_MESSAGE =
  "The Orble account has no SSH key, and Orble creates no machine without " +
  "one. Add one to the account (`orble keys add ~/.ssh/id_ed25519.pub`), " +
  "then try again.";

/** Orble refused a create because the account has no SSH key. */
export class OrbleSshKeyRequiredError extends Error {
  constructor() {
    super(ORBLE_SSH_KEY_REQUIRED_MESSAGE);
    this.name = "OrbleSshKeyRequiredError";
  }
}
