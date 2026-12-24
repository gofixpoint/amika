/**
 * Runtime's command and file primitives, as the {@link VendorShell} the
 * shared rig-user layer (`../../shared/rig-user.ts`) runs on.
 *
 * - **Commands** go to `POST /sandboxes/{id}:exec` as argv
 *   (`["bash", "-c", script]`) with `stream: true`, so output arrives as
 *   NDJSON events: `start` with the process, `stdout` / `stderr` with
 *   the bytes (`base64`, asked for with `outputEncoding`) and their
 *   `offset`, then one `exit`. When Runtime cuts the stream
 *   it sends `continue` (or an `error` with a cursor), and we read the rest
 *   from the process's output. A stream that breaks without either is
 *   followed the same way, from the end of the last output read. A command
 *   runs as Runtime's `runtime` user, at most
 *   {@link RUNTIME_EXEC_TIMEOUT_S} seconds.
 * - **Dropped output.** Runtime keeps a bounded buffer of output not yet
 *   read, and drops the oldest when a reader falls behind. A streamed
 *   command gets a notice on stderr; a buffered one fails, since its
 *   output would be incomplete.
 * - **Staging** is `PUT /sandboxes/{id}/files`, raw bytes of any size, as
 *   `runtime`. It makes missing directories. Runtime keeps only the latest
 *   1 MiB of a command's output, so reads go through a staged copy too,
 *   read back as raw bytes with `GET /sandboxes/{id}/files`.
 */
import { z } from "zod";
import { shellQuote } from "../../../util/shell";
import type { SandboxExecResult, StreamCommandHandlers } from "../../provider";
import { readNdjson } from "../../shared/ndjson";
import type { VendorShell } from "../../shared/rig-user";
import type { RuntimeConfig } from "../config";
import { RuntimeApiError, requestJson, sandboxPath, send } from "./client";

/** The longest one command may run. Runtime itself has no limit. */
export const RUNTIME_EXEC_TIMEOUT_S = 30 * 60;

/** The exit code for a command stopped at its time limit, as `timeout`. */
const TIMED_OUT_EXIT = 124;

const EXEC_REQUEST_TIMEOUT_MS = (RUNTIME_EXEC_TIMEOUT_S + 60) * 1000;

/** Where staged files go; Runtime's login user owns it. */
export const RUNTIME_STAGING_DIR = "/workspace/.amika-staging";

const eventSchema = z.object({
  type: z.string(),
  data: z.string().optional(),
  base64: z.string().optional(),
  offset: z.number().optional(),
  droppedBytes: z.number().optional(),
  resumeAt: z.number().optional(),
  processId: z.string().optional(),
  cursor: z.number().optional(),
  exitCode: z.number().nullish(),
  state: z.string().optional(),
  timedOut: z.boolean().optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
      processId: z.string().optional(),
      cursor: z.number().optional(),
    })
    .optional(),
});

export function runtimeShell(
  config: RuntimeConfig,
  sandboxId: string,
): VendorShell {
  return {
    run: (script) => runRuntimeScript(config, sandboxId, script),
    stream: async (script, handlers) =>
      (await runRuntimeScript(config, sandboxId, script, handlers)).exitCode,
    stagingDir: RUNTIME_STAGING_DIR,
    stage: async (path, content) => {
      const res = await send(config, "PUT", sandboxPath(sandboxId, "/files"), {
        query: { path, mode: "600" },
        raw: content,
        timeoutMs: 10 * 60_000,
      });
      await res.body?.cancel();
    },
    unstage: async (path) => {
      const res = await send(config, "GET", sandboxPath(sandboxId, "/files"), {
        query: { path },
        accept: "application/octet-stream",
        timeoutMs: 10 * 60_000,
      });
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}

/**
 * Remove the staging folder, so files staged on the way into the rig (env
 * files among them) are not kept in a snapshot.
 */
export async function removeRuntimeStagedFiles(
  config: RuntimeConfig,
  sandboxId: string,
): Promise<void> {
  const result = await runRuntimeScript(
    config,
    sandboxId,
    `rm -rf -- ${shellQuote(RUNTIME_STAGING_DIR)}`,
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Could not clear Runtime's staging folder in ${sandboxId}: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
}

/** Run `script` with bash; with `handlers`, output goes to them, not the result. */
export async function runRuntimeScript(
  config: RuntimeConfig,
  sandboxId: string,
  script: string,
  handlers?: StreamCommandHandlers,
): Promise<SandboxExecResult> {
  const res = await send(config, "POST", sandboxPath(sandboxId, ":exec"), {
    json: {
      cmd: ["bash", "-c", script],
      // Bytes, so a stream that breaks is followed from its exact end.
      outputEncoding: "base64",
      timeoutSeconds: RUNTIME_EXEC_TIMEOUT_S,
      stream: true,
    },
    accept: "application/x-ndjson",
    timeoutMs: EXEC_REQUEST_TIMEOUT_MS,
  });
  if (!res.body) throw new Error("Runtime exec returned no body");
  const sink = outputSink(handlers);
  const end = await foldEvents(readNdjson(res.body), sink);
  if (end.kind === "exit") return sink.result(end.exitCode);
  return sink.result(await followOutput(config, sandboxId, end, sink));
}

interface OutputSink {
  /** Output bytes of one stream; split characters are joined across calls. */
  write(stream: "stdout" | "stderr", bytes: Uint8Array): void;
  /** Runtime dropped `bytes` of output before it was read. */
  dropped(bytes: number): void;
  result(exitCode: number): SandboxExecResult;
}

function outputSink(handlers?: StreamCommandHandlers): OutputSink {
  const text = { stdout: "", stderr: "" };
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let dropped = 0;
  const emit = (stream: "stdout" | "stderr", chunk: string) => {
    if (!chunk) return;
    if (!handlers) text[stream] += chunk;
    else if (stream === "stdout") handlers.onStdout(chunk);
    else handlers.onStderr?.(chunk);
  };
  return {
    write: (stream, bytes) =>
      emit(stream, decoders[stream].decode(bytes, { stream: true })),
    dropped: (bytes) => {
      // Bytes after the gap do not continue a character split before it.
      emit("stdout", decoders.stdout.decode());
      emit("stderr", decoders.stderr.decode());
      dropped += bytes;
      handlers?.onStderr?.(
        `\n[Runtime dropped ${bytes} bytes of this command's output]\n`,
      );
    },
    result: (exitCode) => {
      emit("stdout", decoders.stdout.decode());
      emit("stderr", decoders.stderr.decode());
      if (!handlers && dropped > 0) {
        throw new Error(
          `Runtime dropped ${dropped} bytes of the command's output ` +
            `(it exited ${exitCode})`,
        );
      }
      return { exitCode, stdout: text.stdout, stderr: text.stderr };
    },
  };
}

/** The bytes of an output event or chunk: `base64`, else its text. */
function outputBytes(out: { base64?: string; data?: string; text?: string }) {
  if (out.base64 !== undefined) return Buffer.from(out.base64, "base64");
  return Buffer.from(out.data ?? out.text ?? "");
}

type StreamEnd =
  | { kind: "exit"; exitCode: number }
  | { kind: "continue"; processId: string; cursor: number };

/**
 * Fold exec events into the sink, until `exit` or `continue`. A stream
 * that breaks after `start` (no event, or a cut line) is handed back as a
 * `continue` from the end of the last output read. Exported for tests.
 */
export async function foldEvents(
  lines: AsyncIterable<string>,
  sink: Pick<OutputSink, "write" | "dropped">,
): Promise<StreamEnd> {
  let processId: string | undefined;
  /** Where the output read so far ends, in bytes. */
  let cursor = 0;
  const follow = (): StreamEnd | null =>
    processId === undefined ? null : { kind: "continue", processId, cursor };
  try {
    for await (const line of lines) {
      const event = eventSchema.parse(JSON.parse(line));
      switch (event.type) {
        case "start":
          processId = event.processId;
          break;
        case "stdout":
        case "stderr": {
          const bytes = outputBytes(event);
          sink.write(event.type, bytes);
          if (event.offset !== undefined) cursor = event.offset + bytes.length;
          break;
        }
        case "truncated":
          sink.dropped(event.droppedBytes ?? 0);
          if (event.resumeAt !== undefined) cursor = event.resumeAt;
          break;
        case "exit":
          return { kind: "exit", exitCode: exitCodeOf(event) };
        case "continue":
          if (!event.processId || event.cursor === undefined) {
            throw new Error(
              "Runtime exec stream cut with no process to follow",
            );
          }
          return {
            kind: "continue",
            processId: event.processId,
            cursor: event.cursor,
          };
        case "error": {
          // A failed read of the events, with where to follow on from.
          const from = event.error;
          if (from?.processId && from.cursor !== undefined) {
            return {
              kind: "continue",
              processId: from.processId,
              cursor: from.cursor,
            };
          }
          throw new RuntimeApiError(
            0,
            from?.code ?? "exec_error",
            from?.message ?? line,
          );
        }
        default:
          // Events we do not know.
          break;
      }
    }
  } catch (error) {
    if (error instanceof RuntimeApiError) throw error;
    // The stream broke: follow the process if we know it.
    const end = follow();
    if (end) return end;
    throw error;
  }
  const end = follow();
  if (end) return end;
  throw new Error("Runtime exec stream ended without an exit event");
}

/**
 * The exit code of an `exit` event or a finished process: 124 for a time
 * out, and 128 + n for a process a signal ended (Runtime reports -n).
 * Exported for tests.
 */
export function exitCodeOf(end: {
  exitCode?: number | null;
  state?: string;
  timedOut?: boolean;
}): number {
  if (end.timedOut || end.state === "timed_out") return TIMED_OUT_EXIT;
  const code = end.exitCode ?? 1;
  return code < 0 ? 128 - code : code;
}

const outputSchema = z.object({
  chunks: z.array(
    z.object({
      stream: z.string(),
      text: z.string().optional(),
      base64: z.string().optional(),
    }),
  ),
  nextCursor: z.number(),
  truncated: z.boolean().optional(),
  droppedBytes: z.number().optional(),
  process: z
    .object({
      state: z.string(),
      exitCode: z.number().nullish(),
    })
    .nullish(),
});

/** Read a cut stream's remaining output until the process ends. */
async function followOutput(
  config: RuntimeConfig,
  sandboxId: string,
  from: { processId: string; cursor: number },
  sink: OutputSink,
): Promise<number> {
  const deadline = Date.now() + EXEC_REQUEST_TIMEOUT_MS;
  let cursor = from.cursor;
  for (;;) {
    const out = await requestJson(
      config,
      outputSchema,
      "GET",
      sandboxPath(
        sandboxId,
        `/processes/${encodeURIComponent(from.processId)}/output`,
      ),
      { query: { cursor: String(cursor), waitSeconds: "8" } },
    );
    if (out.truncated) sink.dropped(out.droppedBytes ?? 0);
    for (const chunk of out.chunks) {
      sink.write(
        chunk.stream === "stderr" ? "stderr" : "stdout",
        outputBytes(chunk),
      );
    }
    cursor = out.nextCursor;
    if (out.chunks.length === 0) {
      // The output may come without the process; then ask for it.
      const process =
        out.process ?? (await getProcess(config, sandboxId, from.processId));
      if (process && process.state !== "running") {
        return exitCodeOf(process);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Runtime process ${from.processId} did not end within the exec time limit`,
      );
    }
  }
}

const processListSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      state: z.string(),
      exitCode: z.number().nullish(),
    }),
  ),
});

/** A process of the sandbox's, running or recently ended; null if gone. */
async function getProcess(
  config: RuntimeConfig,
  sandboxId: string,
  processId: string,
): Promise<{ state: string; exitCode?: number | null } | null> {
  const { items } = await requestJson(
    config,
    processListSchema,
    "GET",
    sandboxPath(sandboxId, "/processes"),
  );
  return items.find((p) => p.id === processId) ?? null;
}
