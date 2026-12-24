/**
 * Orble capability flags. Kept SDK-free so the client-safe capabilities
 * table (`../capabilities`) can read them.
 *
 * Orble boxes are Debian VMs with a REST API for lifecycle (resume and
 * suspend; a stop powers the guest off from inside), commands, and files.
 * Commands do not stream. An Orble snapshot
 * always keeps memory and running programs, where a scrub cannot remove
 * secrets, so snapshots are off. Service ports are shared by token, as
 * Runtime's previews are, and amikad's port publicly, since amikad checks
 * its own token. Boxes take no labels, so the listing could not
 * tell Amika's boxes from the account's others, and there is none. Orble
 * has no SSH tokens, no auto-delete, and no endpoint for the account's
 * sizes.
 */
import type { SandboxProviderCapabilities } from "../provider";

export const orbleCapabilities: SandboxProviderCapabilities = {
  lifecycle: true,
  ssh: false,
  services: true,
  exec: true,
  listSandboxes: false,
  streaming: false,
  snapshots: false,
  scrubCapture: false,
  fullSnapshotCapture: false,
  dockerRegistries: false,
  snapshotIdsAreOpaque: false,
  supportsAutoDelete: false,
  accountSizes: false,
};
