/**
 * Box operations against the Orble API: create, delete, start, stop, and
 * state.
 *
 * - **Id.** A box is addressed by its name, which create picks
 *   (`./names.ts`) with a random suffix of its own, so the provider
 *   sandbox id is the box name.
 * - **Size.** Orble has three sizes: `s` (2 vCPU, 4 GiB), `m` (4/8), and
 *   `l` (8/16), each with a 64 GiB disk.
 * - **Run state.** Orble has no stop call, so `stop` powers the guest off
 *   from inside, and Orble then reports the box `stopped`: its disk stays,
 *   its memory and programs do not. `start` resumes it, which boots a
 *   stopped box. Orble also suspends an idle box by itself after about 100
 *   seconds, keeping its memory, and a command, file call, or SSH login
 *   wakes it. The idle time cannot be set. An `autoStopInterval` of 0 keeps
 *   the box awake (`keep_awake`).
 * - **User.** Orble logs in as `agent`. Create makes the `amika` rig user
 *   (`../../shared/rig-user.ts`) before it returns.
 */
import type { SandboxCtx } from "../../../logger";
import type { SandboxStatus } from "../../../sandbox-status";
import { withStepContext } from "../../../util/errorutils";
import type {
  CreateSandboxProviderInput,
  CreatedProviderSandbox,
  SandboxExecResult,
  SandboxResources,
} from "../../provider";
import { SandboxLeftBehindError } from "../../provider";
import { rigUserOps } from "../../shared/rig-user";
import type { OrbleConfig } from "../config";
import {
  boxPath,
  boxSchema,
  isNotFound,
  OrbleApiError,
  requestJson,
  send,
  type OrbleBox,
} from "./client";
import { orbleBoxName } from "./names";
import { ensureOrbleSshKey, isMissingSshKey } from "./ssh-keys";
import { orbleShell, runOrbleScript } from "./shell";

/**
 * How long `stop` waits for Orble to report a powered-off box stopped:
 * under Orble's idle suspend, about 100 seconds, which would leave the box
 * `suspended` instead. A power-off took about 35 seconds in testing.
 */
const STOP_WAIT_MS = 90_000;

/** How many times `stop` powers the box off before it gives up. */
const STOP_ATTEMPTS = 2;

/**
 * Flush the disk, then power the guest off two seconds later from a new
 * session, outside this command's process tree, so the command returns
 * before the guest goes. Orble's guest does not run systemd as init, so
 * `systemd-run` is no option. The checks first make a missing `poweroff`,
 * `setsid`, or passwordless `sudo` fail the command.
 */
const POWER_OFF_SCRIPT = [
  "set -e",
  // On root's PATH, where `poweroff` lives (/usr/sbin), as sudo runs it.
  `sudo -n sh -c 'command -v poweroff && command -v setsid' >/dev/null || { echo 'poweroff or setsid is missing, or sudo needs a password' >&2; exit 1; }`,
  "sync",
  `sudo -n setsid sh -c 'sleep 2; poweroff' </dev/null >/dev/null 2>&1 &`,
].join("\n");

/** How often `stop` reads the box's state while it waits. */
const STOP_POLL_MS = 2_000;

/** The boot source that means Orble's own image (Debian 13). */
export const ORBLE_BASE_IMAGE = "debian-13";

/** Orble's sizes, smallest first (https://orble.tech/pricing.md). */
export const ORBLE_SIZES: ReadonlyArray<{
  size: string;
  resources: SandboxResources;
}> = [
  { size: "s", resources: { vcpus: 2, memoryGib: 4, diskGib: 64 } },
  { size: "m", resources: { vcpus: 4, memoryGib: 8, diskGib: 64 } },
  { size: "l", resources: { vcpus: 8, memoryGib: 16, diskGib: 64 } },
];

/** The size with exactly the requested vCPUs and memory. */
export function orbleSizeFor(resources: SandboxResources): string {
  const match = ORBLE_SIZES.find(
    (s) =>
      s.resources.vcpus === resources.vcpus &&
      s.resources.memoryGib === resources.memoryGib,
  );
  if (!match) {
    throw new Error(
      `Orble has no size with ${resources.vcpus} vCPUs and ` +
        `${resources.memoryGib} GiB; it offers 2/4, 4/8, and 8/16`,
    );
  }
  return match.size;
}

/**
 * Create a box and make the `amika` user. A box that fails is deleted.
 * When the create may have left a box that could not be deleted for sure,
 * it throws {@link SandboxLeftBehindError} with the box's name.
 */
export async function createOrbleSandbox(
  ctx: SandboxCtx,
  config: OrbleConfig,
  input: CreateSandboxProviderInput,
): Promise<CreatedProviderSandbox> {
  const name = orbleBoxName(input.name);
  const body: Record<string, unknown> = {
    name,
    ...(input.resources ? { size: orbleSizeFor(input.resources) } : {}),
    ...(input.snapshot && input.snapshot !== ORBLE_BASE_IMAGE
      ? { from: input.snapshot }
      : {}),
  };
  ctx.logger.info(
    { name: input.name, orbleName: name, size: body.size },
    "Creating Orble box",
  );
  /**
   * Delete the box this create named, and say whether it is surely gone.
   * A 404 says so only when `made`: after a create that went unanswered,
   * it may just mean Orble has not made the box yet.
   */
  const deletedBox = async (made: boolean): Promise<boolean> => {
    try {
      const res = await send(config, "DELETE", boxPath(name));
      await res.body?.cancel();
      return true;
    } catch (cleanup) {
      if (made && isNotFound(cleanup)) return true;
      ctx.logger.warn(
        { err: cleanup, box: name },
        "Could not delete a failed Orble box",
      );
      return false;
    }
  };

  // Create returns once the box runs.
  const createBox = () =>
    requestJson(config, boxSchema, "POST", "/boxes", {
      json: body,
      timeoutMs: 5 * 60_000,
    });
  const sendCreate = async () => {
    try {
      await createBox();
    } catch (error) {
      // A 4xx made no box. Anything else may have, and the name, with this
      // create's own random suffix, can only be that box: delete by it.
      if (error instanceof OrbleApiError && error.status < 500) throw error;
      if (await deletedBox(false)) throw error;
      throw new SandboxLeftBehindError(name, error);
    }
  };
  try {
    await sendCreate();
  } catch (error) {
    // An account with no SSH key gets no box. Amika does not use Orble's
    // SSH, so a placeholder key that opens nothing is enough. No box was
    // made, so a failure to add the key passes straight through.
    if (!isMissingSshKey(error)) throw error;
    await withStepContext("orble create: placeholder SSH key", () =>
      ensureOrbleSshKey(config),
    );
    await sendCreate();
  }
  try {
    if (input.autoStopInterval === 0) await setKeepAwake(config, name, true);
    await withStepContext("orble create: rig user", () =>
      rigUserOps(orbleShell(config, name)).ensureRigUser(),
    );
  } catch (error) {
    // Create answered, so the box was made: a 404 means it is gone.
    if (await deletedBox(true)) throw error;
    throw new SandboxLeftBehindError(name, error);
  }
  return {
    provider: "orble",
    providerSandboxId: name,
    services: input.services,
    // Orble has no env on create; provisioning writes the variables to
    // `/etc/environment`.
    envVars: {},
  };
}

async function setKeepAwake(
  config: OrbleConfig,
  name: string,
  keepAwake: boolean,
): Promise<void> {
  await requestJson(config, boxSchema, "PATCH", boxPath(name), {
    json: { keep_awake: keepAwake },
  });
}

export async function getOrbleBox(
  config: OrbleConfig,
  name: string,
): Promise<OrbleBox | null> {
  try {
    return await requestJson(config, boxSchema, "GET", boxPath(name));
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** Delete a box and its disk. A missing box is a no-op. */
export async function deleteOrbleSandbox(
  config: OrbleConfig,
  name: string,
): Promise<void> {
  try {
    const res = await send(config, "DELETE", boxPath(name));
    await res.body?.cancel();
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
}

/**
 * Resume a suspended box, or boot a stopped one. An `autoStopInterval` of
 * 0 keeps it awake; any other value lets Orble suspend it when idle again.
 */
export async function startOrbleSandbox(
  config: OrbleConfig,
  name: string,
  autoStopInterval?: number | null,
): Promise<void> {
  const box = await getOrbleBox(config, name);
  if (!box) throw new Error(`Orble box ${name} does not exist`);
  if (box.state !== "running") {
    await requestJson(config, boxSchema, "POST", boxPath(name, "/resume"), {
      timeoutMs: 5 * 60_000,
    });
  }
  if (autoStopInterval != null) {
    await setKeepAwake(config, name, autoStopInterval === 0);
  }
  await rigUserOps(orbleShell(config, name)).ensureRigUser();
}

/**
 * Power a box off and wait until Orble reports it `stopped`. Orble has no
 * stop call, only suspend, which keeps memory and programs, so the guest
 * shuts itself down: after a `sync`, a `poweroff` a moment later from its
 * own session (`POWER_OFF_SCRIPT`), so the command returns first. The
 * command wakes a sleeping box.
 *
 * Orble suspends an idle box after about 100 seconds, so each wait stays
 * under that. A box that has not stopped by then gets the power-off once
 * more before `stop` gives up.
 */
export async function stopOrbleSandbox(
  config: OrbleConfig,
  name: string,
): Promise<void> {
  const box = await getOrbleBox(config, name);
  if (!box) throw new Error(`Orble box ${name} does not exist`);
  if (box.state === "stopped") return;
  let state: string | undefined = box.state;
  for (let attempt = 1; attempt <= STOP_ATTEMPTS; attempt++) {
    let shutdown: SandboxExecResult | undefined;
    try {
      shutdown = await runOrbleScript(config, name, POWER_OFF_SCRIPT);
    } catch {
      // The guest may be going down under the request, from this attempt
      // or the last. The box's state below tells.
    }
    // Only the first attempt's clean refusal means the box cannot power
    // off (no `sudo`, no `poweroff`). A later one may be a guest already
    // shutting down.
    if (attempt === 1 && shutdown && shutdown.exitCode !== 0) {
      throw new Error(
        `Could not power off Orble box ${name}: ${shutdown.stderr.trim() || shutdown.stdout.trim()}`,
      );
    }
    const deadline = Date.now() + STOP_WAIT_MS;
    for (;;) {
      state = (await getOrbleBox(config, name))?.state;
      if (state === "stopped") return;
      if (state === undefined) {
        throw new Error(`Orble box ${name} went away while stopping`);
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
    }
  }
  throw new Error(`Orble box ${name} did not stop in time (state ${state})`);
}

export async function getOrbleSandboxState(
  config: OrbleConfig,
  name: string,
): Promise<string> {
  return (await getOrbleBox(config, name))?.state ?? "unknown";
}

/** Map an Orble box state to the canonical status. */
export function mapOrbleSandboxState(rawState: string): SandboxStatus {
  switch (rawState) {
    case "creating":
      return "creating";
    case "resuming":
      return "starting";
    case "running":
      return "running";
    case "suspending":
      return "suspending";
    case "suspended":
      return "suspended";
    case "stopped":
      return "stopped";
    default:
      return "unknown";
  }
}
