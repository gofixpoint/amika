/**
 * Sandbox operations against the Runtime API: create, delete, start, stop,
 * state, and listing (https://withruntime.com/docs/reference/sandboxes.md).
 *
 * - **Run state.** Runtime has no stopped state: `stop` pauses the sandbox
 *   (`:pause`) and `start` resumes it (`:resume`). A paused sandbox is
 *   kept until deleted. Runtime also pauses a sandbox after an idle period
 *   (`idlePauseSeconds`, from `autoStopInterval`), and a command, file
 *   call, or preview visit wakes it.
 * - **Size.** Free-form: any vCPU count, memory, and disk up to the plan's
 *   limits. Runtime refuses more with `limit_exceeded`.
 * - **Name.** Runtime names must be unique in the project and have
 *   undocumented rules, so create sends none. The exact Amika name rides in
 *   a label.
 * - **User.** Runtime logs in as `runtime`. Create makes the `amika` rig
 *   user (`../../shared/rig-user.ts`) before it returns.
 * - **Secrets.** Create passes `secrets: []`, so the sandbox gets none of
 *   the Runtime project's secrets.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { SANDBOX_ORG_ID_LABEL } from "../../../constants";
import type { SandboxCtx } from "../../../logger";
import type { SandboxStatus } from "../../../sandbox-status";
import { withStepContext } from "../../../util/errorutils";
import {
  SandboxLeftBehindError,
  type CreateSandboxProviderInput,
  type CreatedProviderSandbox,
  type ProviderSandboxListing,
} from "../../provider";
import { rigUserOps } from "../../shared/rig-user";
import type { RuntimeConfig } from "../config";
import {
  isNotFound,
  requestJson,
  RuntimeApiError,
  sandboxPath,
  sandboxSchema,
  send,
  type RuntimeSandbox,
  type SendOptions,
} from "./client";
import { runtimeShell } from "./shell";

/** The boot source that means Runtime's default image (Ubuntu 24.04). */
export const RUNTIME_DEFAULT_IMAGE = "runtime";

export const RUNTIME_NAME_LABEL = "amika-sandbox-name";
const CREATE_ID_LABEL = "amika-create-id";
const MANAGED_LABEL = "amika-managed";

/** Runtime's idle-pause bounds, in seconds (0 turns it off). */
const MIN_IDLE_PAUSE_S = 60;
const MAX_IDLE_PAUSE_S = 86_400;

/** The longest one long-poll (`?wait=`) holds, in seconds. */
const LONG_POLL_S = 60;

/** How long a resume or pause may take to settle. */
const SETTLE_TIMEOUT_MS = 10 * 60_000;

/**
 * How long all of create may take. The control plane runs a create in a
 * request with a 300-second limit, which also holds the work around it.
 */
const CREATE_TOTAL_MS = 240_000;
/**
 * Kept back from the create budget for the clean-up after a failure: a
 * lookup and a delete of two short tries each.
 */
const CREATE_CLEANUP_RESERVE_MS = 65_000;
/** A try needs at least this long, or Runtime may make the sandbox unanswered. */
const CREATE_MIN_TRY_MS = 10_000;
const CREATE_RESEND_WAIT_MS = 3_000;
/** Each clean-up request after a failed create: short, and tried twice. */
const CLEANUP_REQUEST = { timeoutMs: 15_000, maxAttempts: 2 } as const;
/**
 * The delete deadline a sandbox is created with: if the create is cut off
 * before it ends (the request's time runs out), nothing records the
 * sandbox, and Runtime deletes it at the deadline. A finished create
 * clears it.
 */
const CREATE_GUARD_S = 1800;

/**
 * Map Amika's idle-stop interval (minutes) to `idlePauseSeconds`.
 * `undefined`: keep Runtime's default (300 seconds). Exported for tests.
 */
export function idlePauseSeconds(
  autoStopInterval?: number | null,
): number | undefined {
  if (autoStopInterval == null) return undefined;
  if (autoStopInterval <= 0) return 0;
  return Math.min(
    Math.max(Math.round(autoStopInterval * 60), MIN_IDLE_PAUSE_S),
    MAX_IDLE_PAUSE_S,
  );
}

/**
 * Create a sandbox, wait until it runs, and make the `amika` user, within
 * {@link CREATE_TOTAL_MS}. A sandbox that fails on the way is deleted; one
 * that cannot be is named in a {@link SandboxLeftBehindError}.
 */
export async function createRuntimeSandbox(
  ctx: SandboxCtx,
  config: RuntimeConfig,
  input: CreateSandboxProviderInput,
): Promise<CreatedProviderSandbox> {
  const createId = randomUUID();
  const idlePause = idlePauseSeconds(input.autoStopInterval);
  const body: Record<string, unknown> = {
    labels: {
      ...input.labels,
      [RUNTIME_NAME_LABEL]: input.name,
      [CREATE_ID_LABEL]: createId,
      [MANAGED_LABEL]: "true",
    },
    user: "runtime",
    // None of the Runtime project's secrets: left out, Runtime gives the
    // sandbox every secret whose scope admits it.
    secrets: [],
    deleteAfterSeconds: CREATE_GUARD_S,
    ...(input.snapshot && input.snapshot !== RUNTIME_DEFAULT_IMAGE
      ? { image: input.snapshot }
      : {}),
    ...(input.resources
      ? {
          vcpu: input.resources.vcpus,
          memoryGB: input.resources.memoryGib,
          diskGB: input.resources.diskGib,
        }
      : {}),
    ...(idlePause !== undefined ? { idlePauseSeconds: idlePause } : {}),
  };
  ctx.logger.info(
    { name: input.name, snapshot: input.snapshot, resources: input.resources },
    "Creating Runtime sandbox",
  );

  const deadline = Date.now() + CREATE_TOTAL_MS;
  const workUntil = deadline - CREATE_CLEANUP_RESERVE_MS;
  // Clean-up requests end by the create's deadline, whatever Runtime's
  // `Retry-After` asks.
  const cleanupRequest = { ...CLEANUP_REQUEST, until: deadline };
  /** Delete a failed sandbox; false when the delete failed. */
  const deleteFailed = (id: string): Promise<boolean> =>
    deleteRuntimeSandbox(config, id, cleanupRequest).then(
      () => true,
      (cleanup: unknown) => {
        ctx.logger.warn(
          { err: cleanup, sandboxId: id },
          "Could not delete a failed Runtime sandbox",
        );
        return false;
      },
    );

  let sandbox: RuntimeSandbox;
  try {
    sandbox = await postCreate(config, body, workUntil);
  } catch (error) {
    // An earlier try may have made a sandbox whatever the last answer
    // was. The caller gets no id, so find any by its create id and delete
    // it; one that cannot be deleted is named for the caller to delete.
    let found: RuntimeSandbox[] = [];
    try {
      found = await listManaged(
        config,
        `${CREATE_ID_LABEL}:${createId}`,
        cleanupRequest,
      );
    } catch (cleanup) {
      ctx.logger.warn(
        { err: cleanup },
        "Could not look for a sandbox after a failed Runtime create",
      );
    }
    for (const left of found) {
      // The filter already asks for this create id; check it anyway, so a
      // listing that ignored it can never delete another rig.
      if (left.labels?.[CREATE_ID_LABEL] !== createId) continue;
      if (!(await deleteFailed(left.id))) {
        throw new SandboxLeftBehindError(left.id, error);
      }
    }
    throw error;
  }
  const id = sandbox.id;
  try {
    if (sandbox.state !== "running") {
      await withStepContext("runtime create: wait until running", () =>
        beforeDeadline(
          waitWhile(config, id, "starting", "running", workUntil),
          workUntil,
          `waiting for Runtime sandbox ${id} to run`,
        ),
      );
    }
    await withStepContext("runtime create: rig user", () =>
      beforeDeadline(
        rigUserOps(runtimeShell(config, id)).ensureRigUser(),
        workUntil,
        `making the rig user in Runtime sandbox ${id}`,
      ),
    );
    await withStepContext("runtime create: clear the delete guard", () =>
      clearDeleteGuard(config, id, workUntil),
    );
  } catch (error) {
    if (await deleteFailed(id)) throw error;
    throw new SandboxLeftBehindError(id, error);
  }
  return {
    provider: "runtime",
    providerSandboxId: id,
    services: input.services,
    // No env at create: provisioning writes the variables to
    // `/etc/environment`.
    envVars: {},
  };
}

/**
 * Post a create by `until`, resending while the outcome is unknown. Every
 * try sends the same `Idempotency-Key`, so Runtime makes at most one
 * sandbox for it and answers a resend with that sandbox. A lost answer (a
 * network error, a time out, a 5xx) and an answer Runtime marks retryable
 * (a 429 with `Retry-After`, a 503) are tried again while a whole try
 * still fits.
 */
async function postCreate(
  config: RuntimeConfig,
  body: Record<string, unknown>,
  until: number,
): Promise<RuntimeSandbox> {
  const key = randomUUID();
  for (;;) {
    try {
      // Create answers once the sandbox runs, so a try may take all the
      // time left.
      return await requestJson(config, sandboxSchema, "POST", "/sandboxes", {
        json: body,
        idempotencyKey: key,
        timeoutMs: null,
        until,
        // This loop retries, within `until`; `send` must not too.
        maxAttempts: 1,
      });
    } catch (error) {
      const wait =
        error instanceof RuntimeApiError && error.retryAfterSeconds != null
          ? error.retryAfterSeconds * 1000
          : CREATE_RESEND_WAIT_MS;
      if (
        !isRetriableCreateError(error) ||
        Date.now() + wait + CREATE_MIN_TRY_MS > until
      ) {
        throw error;
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/**
 * Whether to resend a failed create: an answer that leaves the outcome
 * unknown (none, a time out, a 5xx), or one Runtime marks retryable. A
 * refusal (any other 4xx) and an answer that cannot be read are not.
 */
function isRetriableCreateError(error: unknown): boolean {
  if (error instanceof RuntimeApiError) {
    return error.status >= 500 || error.retryable;
  }
  // `fetch` fails with a TypeError, and a timeout aborts with a DOMException.
  return error instanceof TypeError || error instanceof DOMException;
}

/**
 * Request limits that keep one request, with its tries, within `until`.
 * Throws when no time is left.
 */
function budgetedRequest(until: number): {
  timeoutMs: number;
  maxAttempts: number;
  until: number;
} {
  const left = until - Date.now();
  if (left <= 0) throw new Error("Runtime create ran out of time");
  // Two tries, each within half of what is left, so a blip does not fail
  // the create and the pair still ends in time.
  return {
    timeoutMs: Math.min(Math.floor(left / 2), 15_000),
    maxAttempts: 2,
    until,
  };
}

/** `work`, or a failure once `until` passes without its answer. */
async function beforeDeadline<T>(
  work: Promise<T>,
  until: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Runtime create ran out of time ${what}`)),
      Math.max(0, until - Date.now()),
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Drop the delete deadline a sandbox was created with, as the last step of
 * a create that finished. No clear starts once `until` passes: cut off
 * after it, the sandbox would be untracked and kept, so the create fails
 * and deletes it instead.
 */
async function clearDeleteGuard(
  config: RuntimeConfig,
  sandboxId: string,
  until: number,
): Promise<void> {
  const res = await send(config, "POST", sandboxPath(sandboxId, ":update"), {
    json: { deleteAfterSeconds: 0 },
    ...budgetedRequest(until),
  });
  await res.body?.cancel();
}

/** Get a sandbox; `null` when it does not exist. */
export async function getRuntimeSandbox(
  config: RuntimeConfig,
  sandboxId: string,
  query?: Record<string, string>,
): Promise<RuntimeSandbox | null> {
  try {
    return await requestJson(
      config,
      sandboxSchema,
      "GET",
      sandboxPath(sandboxId),
      { query, timeoutMs: (LONG_POLL_S + 15) * 1000 },
    );
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * Long-poll while the sandbox is in `transient`, then require `wanted`.
 * `GET ?wait=&ifState=` holds the request until the state changes.
 */
async function waitWhile(
  config: RuntimeConfig,
  sandboxId: string,
  transient: string,
  wanted: string,
  until?: number,
): Promise<void> {
  const started = Date.now();
  const deadline = until ?? started + SETTLE_TIMEOUT_MS;
  for (;;) {
    // Hold each poll no longer than the time left.
    const leftS = Math.floor((deadline - Date.now()) / 1000);
    const sandbox = await getRuntimeSandbox(config, sandboxId, {
      wait: String(Math.max(1, Math.min(LONG_POLL_S, leftS))),
      ifState: transient,
    });
    if (!sandbox) throw new Error(`Runtime sandbox ${sandboxId} is gone`);
    if (sandbox.state === wanted) return;
    if (sandbox.state !== transient) {
      throw new Error(
        `Runtime sandbox ${sandboxId} is ${sandbox.state}, not ${wanted}`,
      );
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Runtime sandbox ${sandboxId} was still ${transient} after ` +
          `${Math.round((deadline - started) / 1000)}s`,
      );
    }
  }
}

/** Delete a sandbox. A missing sandbox is a no-op. */
export async function deleteRuntimeSandbox(
  config: RuntimeConfig,
  sandboxId: string,
  request?: Pick<SendOptions, "timeoutMs" | "maxAttempts" | "until">,
): Promise<void> {
  try {
    const res = await send(config, "DELETE", sandboxPath(sandboxId), request);
    await res.body?.cancel();
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
}

/** Resume a paused sandbox, wait until it runs, and set its idle pause. */
export async function startRuntimeSandbox(
  config: RuntimeConfig,
  sandboxId: string,
  autoStopInterval?: number | null,
): Promise<void> {
  const sandbox = await getRuntimeSandbox(config, sandboxId);
  if (!sandbox) throw new Error(`Runtime sandbox ${sandboxId} does not exist`);
  if (sandbox.state === "paused") {
    const res = await send(config, "POST", sandboxPath(sandboxId, ":resume"));
    await res.body?.cancel();
  }
  if (sandbox.state !== "running") {
    await waitWhile(config, sandboxId, "starting", "running");
  }
  const idlePause = idlePauseSeconds(autoStopInterval);
  if (idlePause !== undefined) {
    const res = await send(config, "POST", sandboxPath(sandboxId, ":update"), {
      json: { idlePauseSeconds: idlePause },
    });
    await res.body?.cancel();
  }
  await rigUserOps(runtimeShell(config, sandboxId)).ensureRigUser();
}

/** Pause a sandbox and wait until it is paused. */
export async function stopRuntimeSandbox(
  config: RuntimeConfig,
  sandboxId: string,
): Promise<void> {
  const sandbox = await getRuntimeSandbox(config, sandboxId);
  if (!sandbox) throw new Error(`Runtime sandbox ${sandboxId} does not exist`);
  if (sandbox.state === "paused") return;
  const paused = await requestJson(
    config,
    sandboxSchema,
    "POST",
    sandboxPath(sandboxId, ":pause"),
  );
  if (paused.state !== "paused") {
    await waitWhile(config, sandboxId, paused.state, "paused");
  }
}

export async function getRuntimeSandboxState(
  config: RuntimeConfig,
  sandboxId: string,
): Promise<string> {
  return (await getRuntimeSandbox(config, sandboxId))?.state ?? "unknown";
}

/** Map a Runtime sandbox state to the canonical status. */
export function mapRuntimeSandboxState(rawState: string): SandboxStatus {
  switch (rawState) {
    case "starting":
      return "starting";
    case "running":
      return "running";
    case "paused":
      // `stop` pauses, and so does the idle timer: both read as stopped,
      // as E2B's pause does.
      return "stopped";
    case "error":
      return "failed";
    default:
      // `deleted`, and states we do not know.
      return "unknown";
  }
}

const sandboxListSchema = z.object({
  items: z.array(sandboxSchema),
  next: z.string().nullish(),
});

const MAX_LIST_PAGES = 1000;

/** Every sandbox Amika created, optionally narrowed by one more label. */
async function listManaged(
  config: RuntimeConfig,
  extraLabel?: string,
  request?: Pick<SendOptions, "timeoutMs" | "maxAttempts" | "until">,
): Promise<RuntimeSandbox[]> {
  const all: RuntimeSandbox[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const query = new URLSearchParams({ limit: "200" });
    query.append("label", `${MANAGED_LABEL}:true`);
    if (extraLabel) query.append("label", extraLabel);
    if (cursor) query.set("cursor", cursor);
    const res = await requestJson(
      config,
      sandboxListSchema,
      "GET",
      `/sandboxes?${query.toString()}`,
      request,
    );
    all.push(...res.items);
    if (!res.next) return all;
    cursor = res.next;
  }
  throw new Error(`Runtime listing did not end within ${MAX_LIST_PAGES} pages`);
}

/** Every sandbox Amika created, with its Amika name, org, and size. */
export async function listRuntimeSandboxes(
  config: RuntimeConfig,
): Promise<ProviderSandboxListing[]> {
  const listings: ProviderSandboxListing[] = [];
  for (const sandbox of await listManaged(config)) {
    // Without a size the sandbox cannot be priced; skip it.
    if (sandbox.vcpu == null || sandbox.memoryGB == null) continue;
    listings.push({
      providerSandboxId: sandbox.id,
      name: sandbox.labels?.[RUNTIME_NAME_LABEL] ?? sandbox.name ?? null,
      orgId: sandbox.labels?.[SANDBOX_ORG_ID_LABEL] ?? null,
      state: sandbox.state,
      sizing: {
        vcpus: sandbox.vcpu,
        memoryGib: sandbox.memoryGB,
        diskGib: sandbox.diskGB ?? 0,
      },
    });
  }
  return listings;
}
