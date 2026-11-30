/**
 * Daytona's command and file primitives, as the {@link VendorShell} the
 * shared rig-user layer (`../../shared/rig-user.ts`) runs on, for a sandbox
 * that boots Daytona's own image (`DaytonaConfig.bootsStockImage`).
 *
 * Daytona's general images log in as `daytona`, with passwordless `sudo`,
 * and have no `amika` user. The rig-user layer makes one and runs commands
 * and files as it, as it does on boxd, Orble, Runtime and boat.
 *
 * - **Commands** go through the one-shot `process.executeCommand`, as every
 *   other Daytona command does (`./commands.ts`), so a daemon a command
 *   starts outlives it.
 * - **Streaming** uses a process session, whose command id lets its output
 *   be followed while it runs; the exit code is read from the session after.
 * - **Reads** go through the command's output (base64), as on boat, Orble
 *   and boxd. A read through a staged copy would need the staging folder
 *   before its first command, as whichever user the daemon runs as, and
 *   `/run` lets neither user make it.
 * - **Staging** uploads into {@link DAYTONA_STAGING_DIR}, owned by whichever
 *   user the Daytona daemon runs as. Provisioning later restarts the daemon
 *   as `amika` (sandbox-provisioning's `vm-user.ts`), after which `daytona`'s
 *   home is no longer writable, so the folder is not under either home.
 */
import { randomUUID } from "node:crypto";
import type { SandboxExecResult, StreamCommandHandlers } from "../../provider";
import type { VendorShell } from "../../shared/rig-user";
import { shellQuote } from "../../../util/shell";
import type { DaytonaConfig } from "../config";
import { getDaytonaClient } from "./client";
import { buildDaytonaCommand, executeCommand } from "./commands";

/**
 * Where staged files go; the daemon's user owns it, mode 0700. Under `/run`,
 * which is cleared at boot, so a staged secret a crash left behind is gone
 * after a restart and never lands in a snapshot of the disk.
 */
export const DAYTONA_STAGING_DIR = "/run/amika-staging";

export function daytonaShell(
  config: DaytonaConfig,
  sandboxId: string,
): VendorShell {
  // Fetched once per shell: a provisioning adapter keeps one shell for its
  // many calls, and each fetch is a Daytona API request.
  let fetched: ReturnType<ReturnType<typeof getDaytonaClient>["get"]> | null =
    null;
  const sandbox = () =>
    (fetched ??= getDaytonaClient(config)
      .get(sandboxId)
      .catch((error) => {
        fetched = null;
        throw error;
      }));
  return {
    run: async (script) => executeCommand(await sandbox(), script),
    stream: async (script, handlers) =>
      streamScript(await sandbox(), script, handlers),
    stagingDir: DAYTONA_STAGING_DIR,
    stage: async (path, content) => {
      const box = await sandbox();
      await ownStagingDir(box);
      await box.fs.uploadFile(Buffer.from(content), path);
    },
  };
}

type DaytonaSandbox = Awaited<
  ReturnType<ReturnType<typeof getDaytonaClient>["get"]>
>;

/**
 * Make the staging folder, owned by the user the daemon runs as now and
 * private to it. `install -d` also takes over a folder another user owned.
 */
async function ownStagingDir(box: DaytonaSandbox): Promise<void> {
  const dir = shellQuote(DAYTONA_STAGING_DIR);
  const result: SandboxExecResult = await executeCommand(
    box,
    `sudo -n install -d -m 0700 -o "$(id -un)" -g "$(id -gn)" ${dir}`,
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Could not make ${DAYTONA_STAGING_DIR}: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
}

/** Run `script` in a process session, following its output, and return its exit code. */
async function streamScript(
  box: DaytonaSandbox,
  script: string,
  handlers: StreamCommandHandlers,
): Promise<number> {
  const sessionId = `stream-${randomUUID()}`;
  await box.process.createSession(sessionId);
  try {
    const started = await box.process.executeSessionCommand(sessionId, {
      command: buildDaytonaCommand(script),
      runAsync: true,
    });
    const commandId = started.cmdId!;
    await box.process.getSessionCommandLogs(
      sessionId,
      commandId,
      (chunk: string) => handlers.onStdout(chunk),
      (chunk: string) => handlers.onStderr?.(chunk),
    );
    const finished = await box.process.getSessionCommand(sessionId, commandId);
    return finished.exitCode ?? 1;
  } finally {
    box.process.deleteSession(sessionId).catch(() => {});
  }
}
