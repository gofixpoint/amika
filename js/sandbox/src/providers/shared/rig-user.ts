/**
 * Commands and files as the `amika` rig user, on a vendor whose own login
 * user is someone else.
 *
 * Every provider runs commands as `amika` (see amika-mono's spec 037). Some
 * vendors fix the login user and give it passwordless `sudo`: boat logs in
 * as `user`, Orble as `agent`, boxd as `boxd`, Runtime as `runtime`. Their
 * file APIs write as that user, and some refuse paths outside its home.
 *
 * {@link rigUserOps} builds the provider's exec and file calls on three
 * vendor primitives ({@link VendorShell}):
 *
 * - **Exec** wraps the command in `sudo -u amika`, so it runs as `amika` in
 *   `amika`'s home. With `sudo: true` it runs as root instead.
 * - **Write** stages the bytes through the vendor's file API, then a
 *   command pipes them into place as `amika`. The write creates parent
 *   directories, and a file that exists keeps its mode, as a write by the
 *   machine user does on the other providers.
 * - **Read** runs `base64` as `amika`, so a file `amika` cannot read is
 *   refused, as it would be on the other providers.
 * - **Stdin** stages the input as a file and redirects it to the command.
 * - **Logging.** Every command goes through `sudo`, which logs each command
 *   line to syslog by default, and command lines carry secrets (a clone
 *   URL with a token, `env` values). {@link ensureRigUserScript} turns
 *   sudo's logging off, so they do not land in the machine's logs or in a
 *   capture of its disk.
 *
 * The provider calls {@link RigUserOps.ensureRigUser} when it creates a
 * sandbox, before any other call. It makes `amika` with home
 * `/home/amika` and passwordless `sudo`. `amikad bootstrap` later finds the
 * user and keeps it.
 */
import { randomUUID } from "node:crypto";
import { DEFAULT_HOME_DIR } from "../../constants";
import { shellQuote } from "../../util/shell";
import {
  SandboxFileTooLargeError,
  type ExecCommandOptions,
  type ReadFileBytesOptions,
  type SandboxExecResult,
  type StreamCommandHandlers,
} from "../provider";
import { decodeUtf8, type SandboxAdapter } from "./adapter";

/** The rig user every provider runs commands as. */
export const RIG_USER = "amika";

/** The rig user's home on a vendor whose own user is someone else. */
export const RIG_USER_HOME = DEFAULT_HOME_DIR;

/** Turns off sudo's own command log (syslog and log file). */
const SUDO_NO_LOG_RULE = "Defaults !syslog, !logfile";

/** Command input larger than this is refused, as on the other providers. */
const MAX_INPUT_BYTES = 1024 * 1024;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The exit code the read script gives for a missing file. */
const READ_MISSING_EXIT = 3;
/** The exit code the read script gives for a file `amika` cannot read. */
const READ_DENIED_EXIT = 4;

/**
 * What a vendor gives: a bash script run as its own login user, who has
 * passwordless `sudo`, and a file write to a path that user owns.
 */
export interface VendorShell {
  /** Run `script` with bash as the vendor's login user. */
  run(script: string): Promise<SandboxExecResult>;
  /** Run `script` and send its output to `handlers` as it arrives. */
  stream?(script: string, handlers: StreamCommandHandlers): Promise<number>;
  /**
   * A directory the vendor's login user may write with {@link stage}.
   * Staged files are removed once used.
   */
  stagingDir: string;
  /** Write `content` to `path` (inside {@link stagingDir}) as the vendor user. */
  stage(path: string, content: Uint8Array): Promise<void>;
  /**
   * Read `path` (inside {@link stagingDir}) as the vendor user. A vendor
   * whose command output is capped gives this, and reads go through a
   * staged copy instead of the command's output.
   */
  unstage?(path: string): Promise<Uint8Array>;
}

/** Raised when the rig user may not read a file. */
export class RigFilePermissionError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`Permission denied reading ${path}`);
    this.name = "RigFilePermissionError";
    this.path = path;
  }
}

export interface RigUserOps {
  ensureRigUser(): Promise<void>;
  exec(command: string, opts?: ExecCommandOptions): Promise<SandboxExecResult>;
  stream(command: string, handlers: StreamCommandHandlers): Promise<void>;
  readFile(
    path: string,
    opts?: ReadFileBytesOptions,
  ): Promise<Uint8Array | null>;
  writeFile(path: string, content: Buffer | string): Promise<void>;
}

/** Exec and file calls as the rig user, over `shell`. */
export function rigUserOps(shell: VendorShell): RigUserOps {
  return {
    ensureRigUser: async () => {
      const result = await shell.run(ensureRigUserScript());
      if (result.exitCode !== 0) {
        throw new Error(
          `Could not create the ${RIG_USER} user: ${failureText(result)}`,
        );
      }
    },

    exec: async (command, opts = {}) => {
      const line = rigCommandLine(command, opts);
      if (opts.input === undefined) return shell.run(line);
      if (Buffer.byteLength(opts.input, "utf8") > MAX_INPUT_BYTES) {
        throw new Error("Command input exceeds the 1 MiB limit");
      }
      // The vendor user's shell opens the staged file, which it owns, and
      // hands it to the command as stdin. A redirect, not a pipe from
      // `cat`: a command that stops reading early must not turn into a
      // SIGPIPE exit code.
      return withStaged(shell, opts.input, (staged) =>
        shell.run(`${line} < ${shellQuote(staged)}`),
      );
    },

    stream: async (command, handlers) => {
      const line = rigCommandLine(command);
      if (shell.stream) {
        await shell.stream(line, handlers);
        return;
      }
      // No vendor stream: deliver the output when the command ends.
      const result = await shell.run(line);
      if (result.stdout) handlers.onStdout(result.stdout);
      if (result.stderr) handlers.onStderr?.(result.stderr);
    },

    readFile: async (path, opts) => {
      if (shell.unstage) {
        return readThroughStaging(
          shell,
          shell.unstage.bind(shell),
          path,
          opts?.maxBytes,
        );
      }
      const result = await shell.run(readFileScript(path, opts?.maxBytes));
      if (result.exitCode === READ_MISSING_EXIT) return null;
      if (result.exitCode === READ_DENIED_EXIT) {
        throw new RigFilePermissionError(path);
      }
      if (result.exitCode !== 0) {
        throw new Error(`Could not read ${path}: ${failureText(result)}`);
      }
      const bytes = new Uint8Array(Buffer.from(result.stdout.trim(), "base64"));
      if (opts?.maxBytes !== undefined && bytes.byteLength > opts.maxBytes) {
        throw new SandboxFileTooLargeError(path, opts.maxBytes);
      }
      return bytes;
    },

    writeFile: async (path, content) => {
      const bytes =
        typeof content === "string"
          ? new TextEncoder().encode(content)
          : new Uint8Array(content);
      const result = await withStaged(shell, bytes, (staged) =>
        shell.run(writeFileScript(staged, path)),
      );
      if (result.exitCode !== 0) {
        throw new Error(`Could not write ${path}: ${failureText(result)}`);
      }
    },
  };
}

/**
 * The script that makes `amika`: a user and group with home
 * {@link RIG_USER_HOME}, a login shell, and passwordless `sudo`, and turns
 * off sudo's command log. It changes nothing when that is all in place.
 * Exported for tests.
 *
 * The password is `*`, which no password matches. A bare `useradd` leaves
 * `!`, a locked account, and amikad's sshd runs without PAM, so OpenSSH
 * refuses a locked account's key too: SSH and the web terminal would fail.
 *
 * Some images answer every name: Orble's `libnss_anyuser` maps any user to
 * its own login user, so `id amika` succeeds with no `amika` at all, and
 * `useradd` refuses because the name "already exists". So when `/etc/passwd`
 * lacks `amika` but the name resolves to the login user running the script,
 * the script limits the name service to `/etc` files while it adds the
 * user, then puts it back; files come first, so the real `amika` wins
 * after. An `amika` from another name service (another uid) is used as is.
 */
export function ensureRigUserScript(): string {
  const user = shellQuote(RIG_USER);
  const home = shellQuote(RIG_USER_HOME);
  const nss = "/etc/nsswitch.conf";
  const nssSaved = "/etc/nsswitch.conf.amika-saved";
  return [
    "set -eu",
    `useradd_amika() { sudo -n useradd --create-home --user-group --home-dir ${home} --shell /bin/bash --password '*' ${user}; }`,
    `if ! id -u ${user} >/dev/null 2>&1; then`,
    "  useradd_amika",
    `elif ! grep -q ${shellQuote(`^${RIG_USER}:`)} /etc/passwd && [ "$(id -u ${user})" = "$(id -u)" ] && [ -f ${nss} ]; then`,
    `  sudo -n cp -p ${nss} ${nssSaved}`,
    `  trap 'sudo -n mv -f ${nssSaved} ${nss}' EXIT`,
    `  sudo -n sed -i -E 's/^(passwd|group|shadow):.*/\\1: files/' ${nss}`,
    "  useradd_amika",
    "fi",
    `echo ${shellQuote(`${RIG_USER} ALL=(ALL) NOPASSWD:ALL`)} | sudo -n tee /etc/sudoers.d/90-amika >/dev/null`,
    "sudo -n chmod 0440 /etc/sudoers.d/90-amika",
    sudoNoLogScript(),
  ].join("\n");
}

/**
 * A script that turns off sudo's own command log (syslog and log file),
 * since the command lines Amika runs carry secrets. The rule is installed
 * only when visudo accepts it, since a bad sudoers file disables sudo. For a
 * provider whose login user already has sudo (GCP), this is the whole of
 * the rig-user setup it needs.
 */
export function sudoNoLogScript(): string {
  return [
    'quiet="$(mktemp)"',
    `printf '%s\\n' ${shellQuote(SUDO_NO_LOG_RULE)} > "$quiet"`,
    'if sudo -n visudo -cqf "$quiet"; then',
    '  sudo -n install -m 0440 -o root -g root "$quiet" /etc/sudoers.d/89-amika-no-log',
    "fi",
    'rm -f "$quiet"',
  ].join("\n");
}

/**
 * The command line that runs `command` as `amika` (or root, with `sudo`),
 * in `cwd` or the user's home, with `env` exported. Exported for tests.
 */
export function rigCommandLine(
  command: string,
  opts: Pick<ExecCommandOptions, "cwd" | "env" | "sudo"> = {},
): string {
  const env = Object.entries(opts.env ?? {});
  for (const [name] of env) {
    if (!ENV_NAME.test(name)) {
      throw new Error(`Invalid environment variable name: ${name}`);
    }
  }
  const dir = opts.cwd ? shellQuote(opts.cwd) : '"$HOME"';
  return [
    "sudo",
    "-n",
    // `-H` sets HOME to the target user's home; `env` passes the variables
    // through `sudo`, which would reset them.
    ...(opts.sudo ? ["-H"] : ["-H", "-u", RIG_USER]),
    "env",
    ...env.map(([name, value]) => shellQuote(`${name}=${value}`)),
    "bash",
    "-lc",
    shellQuote(`cd -- ${dir} && ${command}`),
  ].join(" ");
}

/**
 * Copy the staged file to `dest` as `amika`, making parent directories. A
 * file that exists keeps its mode and owner. Exported for tests.
 */
export function writeFileScript(staged: string, dest: string): string {
  const writer = `mkdir -p -- "$(dirname -- "$1")" && cat > "$1"`;
  return [
    "set -o pipefail",
    `sudo -n cat -- ${shellQuote(staged)} | sudo -n -H -u ${RIG_USER} bash -c ${shellQuote(writer)} bash ${shellQuote(dest)}`,
  ].join("\n");
}

/**
 * Print the file as base64, read as `amika`: exit 3 when it is missing, 4
 * when `amika` may not read it. With `maxBytes`, read one byte more than
 * the cap, so a larger file is caught without reading all of it. Exported
 * for tests.
 */
export function readFileScript(path: string, maxBytes?: number): string {
  const p = shellQuote(path);
  const read =
    maxBytes === undefined
      ? `base64 -w0 < ${p}`
      : `head -c ${maxBytes + 1} < ${p} | base64 -w0`;
  const script = [
    `[ -e ${p} ] || exit ${READ_MISSING_EXIT}`,
    `[ -r ${p} ] || exit ${READ_DENIED_EXIT}`,
    `set -o pipefail; ${read}`,
  ].join("\n");
  return `sudo -n -H -u ${RIG_USER} bash -c ${shellQuote(script)}`;
}

/**
 * Copy the file (read as `amika`, capped like {@link readFileScript}) to a
 * staging path the vendor user owns, read that, and remove it. The exit
 * codes match {@link readFileScript}. Exported for tests.
 */
export function copyToStagingScript(
  path: string,
  staged: string,
  maxBytes?: number,
): string {
  const p = shellQuote(path);
  const read =
    maxBytes === undefined ? `cat < ${p}` : `head -c ${maxBytes + 1} < ${p}`;
  const asRig = [
    `[ -e ${p} ] || exit ${READ_MISSING_EXIT}`,
    `[ -r ${p} ] || exit ${READ_DENIED_EXIT}`,
    read,
  ].join("\n");
  return [
    "set -o pipefail",
    `umask 077`,
    `sudo -n -H -u ${RIG_USER} bash -c ${shellQuote(asRig)} > ${shellQuote(staged)}`,
  ].join("\n");
}

async function readThroughStaging(
  shell: VendorShell,
  unstage: (path: string) => Promise<Uint8Array>,
  path: string,
  maxBytes?: number,
): Promise<Uint8Array | null> {
  const staged = `${shell.stagingDir}/${randomUUID()}`;
  try {
    const result = await shell.run(
      `mkdir -p -- ${shellQuote(shell.stagingDir)}\n` +
        copyToStagingScript(path, staged, maxBytes),
    );
    if (result.exitCode === READ_MISSING_EXIT) return null;
    if (result.exitCode === READ_DENIED_EXIT) {
      throw new RigFilePermissionError(path);
    }
    if (result.exitCode !== 0) {
      throw new Error(`Could not read ${path}: ${failureText(result)}`);
    }
    const bytes = await unstage(staged);
    if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
      throw new SandboxFileTooLargeError(path, maxBytes);
    }
    return bytes;
  } finally {
    await shell.run(`rm -f -- ${shellQuote(staged)}`).catch(() => undefined);
  }
}

/** Stage `content`, run `fn` with its path, then remove it. */
async function withStaged<T>(
  shell: VendorShell,
  content: string | Uint8Array,
  fn: (staged: string) => Promise<T>,
): Promise<T> {
  const staged = `${shell.stagingDir}/${randomUUID()}`;
  await shell.stage(
    staged,
    typeof content === "string" ? new TextEncoder().encode(content) : content,
  );
  try {
    return await fn(staged);
  } finally {
    await shell
      .run(`sudo -n rm -f -- ${shellQuote(staged)}`)
      .catch(() => undefined);
  }
}

function failureText(result: SandboxExecResult): string {
  return (
    result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`
  );
}

/**
 * The provisioning adapter over {@link rigUserOps}: commands and files as
 * the rig user. A file the rig user may not read downloads as `null`, as
 * the adapter contract asks.
 */
export function rigUserAdapter(shell: VendorShell): SandboxAdapter {
  const ops = rigUserOps(shell);
  return {
    exec: (command, opts) => ops.exec(command, opts),
    uploadFile: (content, path) => ops.writeFile(path, content),
    downloadFile: async (path) => {
      try {
        const bytes = await ops.readFile(path);
        return bytes === null ? null : decodeUtf8(bytes);
      } catch (error) {
        if (error instanceof RigFilePermissionError) return null;
        throw error;
      }
    },
  };
}
