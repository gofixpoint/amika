/**
 * Orble box names: Orble's docs give no rules, but its API takes 2 to 32
 * characters of `a-z`, `0-9`, and `-` ("use 2 to 32 lowercase letters,
 * digits and hyphens"). The box name is also its id, and it is part of the
 * box's hostname.
 *
 * Each create gets a name of its own: a readable slug of the Amika name
 * and a random suffix. A create whose answer is lost may have made a box,
 * and only its name can find it. A random suffix makes that box this
 * create's alone, so deleting it by name cannot remove another box, such
 * as one the account already had with the same name.
 */
import { randomBytes } from "node:crypto";

const MAX_NAME_LENGTH = 32;
/** 10 hex characters: 40 random bits. */
const SUFFIX_BYTES = 5;

/**
 * A new box's name for the Amika name `name`. `suffix` is random unless a
 * test gives one.
 */
export function orbleBoxName(
  name: string,
  suffix: string = randomBytes(SUFFIX_BYTES).toString("hex"),
): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, MAX_NAME_LENGTH - suffix.length - 1)
    .replace(/-+$/, "");
  return `${slug || "amika"}-${suffix}`;
}
