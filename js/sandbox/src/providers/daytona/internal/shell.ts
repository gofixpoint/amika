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
 * - **Staging** uploads into the login user's home, which `daytona` owns.
 */
import { randomUUID } from "node:crypto";
import type { SandboxExecResult, StreamCommandHandlers } from "../../provider";
import type { VendorShell } from "../../shared/rig-user";
import { shellQuote } from "../../../util/shell";
import type { DaytonaConfig } from "../config";
import { getDaytonaClient } from "./client";
import { buildDaytonaCommand, executeCommand } from "./commands";

/** Where staged files go; Daytona's login user owns it. */
export const DAYTONA_STAGING_DIR = "/home/daytona/.amika-staging";

export function daytonaShell(
  config: DaytonaConfig,
  sandboxId: string,
): VendorShell {
  const sandbox = () => getDaytonaClient(config).get(sandboxId);
  return {
    run: async (script) => executeCommand(await sandbox(), script),
    stream: async (script, handlers) =>
      streamScript(await sandbox(), script, handlers),
    stagingDir: DAYTONA_STAGING_DIR,
    stage: async (path, content) => {
      const box = await sandbox();
      // Daytona's upload does not make missing directories.
      const dir = path.slice(0, path.lastIndexOf("/"));
      await mkdirAsLoginUser(box, dir);
      await box.fs.uploadFile(Buffer.from(content), path);
    },
  };
}

type DaytonaSandbox = Awaited<
  ReturnType<ReturnType<typeof getDaytonaClient>["get"]>
>;

async function mkdirAsLoginUser(
  box: DaytonaSandbox,
  dir: string,
): Promise<void> {
  const result: SandboxExecResult = await executeCommand(
    box,
    `mkdir -p ${shellQuote(dir)}`,
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Could not make ${dir}: ${result.stderr.trim() || result.stdout.trim()}`,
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
