/**
 * Service URLs through Runtime previews
 * (https://withruntime.com/docs/reference/previews.md).
 *
 * Each service port gets a **private** preview: its URL answers only
 * requests that carry a preview token, as the `x-runtime-preview-token`
 * header or the `?runtime_preview_token=` query. A refresh signs a new
 * token (`:sign`), which leaves the old ones working until they expire.
 * A port whose services all authenticate every request themselves
 * (`authenticatesItself`: amikad, which checks its connect token) gets a
 * **public** preview instead, and its URL carries no token: a client that
 * cannot send Runtime's (an SSH WebSocket) can still reach it.
 *
 * A preview has no labels, so the sandbox's {@link PREVIEW_PORTS_LABEL}
 * records the ports Amika served a service on, before it makes their
 * previews. A port stays recorded once added: a refresh racing a revoke
 * can make a revoked port's preview again, and the next route reconcile
 * must still know it as Amika's. Route reconcile deletes the previews on
 * recorded ports no desired service uses, and leaves alone the previews
 * the Runtime project's members made on other ports. Before a delete,
 * `:rotate` refuses every token signed for the preview, since one made
 * again on the port has the same address.
 */
import { z } from "zod";
import type { RefreshUrlsResult, SandboxService } from "../../provider";
import type { RuntimeConfig } from "../config";
import {
  isNotFound,
  requestJson,
  RuntimeApiError,
  sandboxPath,
  sandboxSchema,
  send,
} from "./client";

/** The sandbox label listing the ports whose previews are Amika's. */
export const PREVIEW_PORTS_LABEL = "amika-preview-ports";

/** Preview URLs are HTTPS on the default port. */
const PUBLIC_HTTPS_PORT = 443;

/** How long a signed preview token lasts. */
const TOKEN_TTL_S = 7 * 24 * 60 * 60;

/** Refresh a day before tokens expire. */
export const RUNTIME_URL_TTL_S = TOKEN_TTL_S - 24 * 60 * 60;

/** The query parameter a browser sends a preview token in. */
const TOKEN_QUERY_PARAM = "runtime_preview_token";

const previewSchema = z.object({
  name: z.string(),
  port: z.number(),
  url: z.string(),
  visibility: z.string().nullish(),
  token: z.string().nullish(),
});
const previewListSchema = z.object({
  items: z.array(previewSchema),
  next: z.string().nullish(),
});
const signedSchema = z.object({ token: z.string() });

function checkService(service: SandboxService): void {
  if (service.protocol !== "tcp") {
    throw new Error(
      `Runtime previews serve HTTP only; service "${service.name}" uses ${service.protocol}`,
    );
  }
}

type Visibility = "public" | "private";

/**
 * Each port's preview visibility: public only when every service on it
 * authenticates every request itself.
 */
function visibilityByPort(services: SandboxService[]): Map<number, Visibility> {
  const byPort = new Map<number, Visibility>();
  for (const service of services) {
    const own: Visibility = service.authenticatesItself ? "public" : "private";
    const seen = byPort.get(service.containerPort);
    byPort.set(
      service.containerPort,
      seen === undefined || seen === own ? own : "private",
    );
  }
  return byPort;
}

/**
 * Make the port's preview, or set the visibility of the one there.
 * Idempotent per port: the same preview comes back.
 */
async function ensurePreview(
  config: RuntimeConfig,
  sandboxId: string,
  port: number,
  visibility: Visibility,
): Promise<z.infer<typeof previewSchema>> {
  return requestJson(
    config,
    previewSchema,
    "POST",
    sandboxPath(sandboxId, "/previews"),
    {
      json: {
        port,
        visibility,
        ...(visibility === "private" ? { ttlSeconds: TOKEN_TTL_S } : {}),
      },
    },
  );
}

/** The preview URL with a token in its query. Exported for tests. */
export function tokenUrl(url: string, token: string): string {
  const withToken = new URL(url);
  withToken.searchParams.set(TOKEN_QUERY_PARAM, token);
  return withToken.toString();
}

/**
 * Make each service's preview and return its URL: freshly signed for a
 * private preview, plain for a public one.
 */
export async function refreshRuntimeUrls(
  config: RuntimeConfig,
  sandboxId: string,
  services: SandboxService[],
): Promise<RefreshUrlsResult> {
  for (const service of services) checkService(service);
  await claimPorts(
    config,
    sandboxId,
    services.map((s) => s.containerPort),
  );
  const visibility = visibilityByPort(services);
  const urls = new Map<number, string>();
  const refreshed: SandboxService[] = [];
  for (const service of services) {
    let url = urls.get(service.containerPort);
    if (url === undefined) {
      url = await previewUrl(
        config,
        sandboxId,
        service.containerPort,
        visibility.get(service.containerPort) ?? "private",
      );
      urls.set(service.containerPort, url);
    }
    refreshed.push({ ...service, url, hostPort: PUBLIC_HTTPS_PORT });
  }
  return { services: refreshed };
}

/** The port's preview URL, with a fresh token when it is private. */
async function previewUrl(
  config: RuntimeConfig,
  sandboxId: string,
  port: number,
  visibility: Visibility,
): Promise<string> {
  const preview = await ensurePreview(config, sandboxId, port, visibility);
  if (visibility === "public") return preview.url;
  const signed = await requestJson(
    config,
    signedSchema,
    "POST",
    `/previews/${encodeURIComponent(preview.name)}:sign`,
    { query: { ttlSeconds: String(TOKEN_TTL_S) } },
  );
  return tokenUrl(preview.url, signed.token);
}

async function listPreviews(
  config: RuntimeConfig,
  sandboxId: string,
): Promise<z.infer<typeof previewSchema>[]> {
  const all: z.infer<typeof previewSchema>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const res = await requestJson(
      config,
      previewListSchema,
      "GET",
      "/previews",
      {
        query: { sandboxId, limit: "200", cursor },
      },
    );
    all.push(...res.items);
    if (!res.next) return all;
    cursor = res.next;
  }
  throw new Error("Runtime preview listing did not end within 100 pages");
}

/**
 * Make the sandbox's previews match `desired`: one for each desired port,
 * with the visibility its services call for, and none of Amika's on any
 * other.
 */
export async function syncRuntimeRoutes(
  config: RuntimeConfig,
  sandboxId: string,
  desired: SandboxService[],
): Promise<void> {
  for (const service of desired) checkService(service);
  const visibility = visibilityByPort(desired);
  const wanted = new Set(visibility.keys());
  // Record the wanted ports before any preview is made for them.
  const owned = await claimPorts(config, sandboxId, [...wanted]);
  const existing = await listPreviews(config, sandboxId);
  for (const preview of existing) {
    if (owned.has(preview.port) && !wanted.has(preview.port)) {
      await deletePreview(config, preview.name);
    }
  }
  // Runtime's default visibility is private.
  const have = new Map(
    existing.map((p) => [p.port, p.visibility ?? "private"]),
  );
  for (const [port, wantedVisibility] of visibility) {
    if (have.get(port) !== wantedVisibility) {
      await ensurePreview(config, sandboxId, port, wantedVisibility);
    }
  }
}

/** Refuse every token signed for a preview, then delete it. */
async function deletePreview(
  config: RuntimeConfig,
  name: string,
): Promise<void> {
  const path = `/previews/${encodeURIComponent(name)}`;
  try {
    const rotated = await send(config, "POST", `${path}:rotate`);
    await rotated.body?.cancel();
    const res = await send(config, "DELETE", path);
    await res.body?.cancel();
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** The ports a label value lists. Exported for tests. */
export function parsePorts(value: string | undefined): Set<number> {
  const ports = new Set<number>();
  for (const part of (value ?? "").split(",")) {
    const port = Number(part);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.add(port);
  }
  return ports;
}

/** A label value listing `ports`. Exported for tests. */
export function formatPorts(ports: Iterable<number>): string {
  return [...new Set(ports)].sort((a, b) => a - b).join(",");
}

/** Times a label write is tried when the sandbox changed under it. */
const MAX_LABEL_WRITES = 5;

/**
 * Add `ports` to the ports Amika owns, and return them all. The write
 * names the sandbox's revision (`If-Match`), so a concurrent write is
 * never lost: on a stale revision the labels are read and merged again.
 */
async function claimPorts(
  config: RuntimeConfig,
  sandboxId: string,
  ports: number[],
): Promise<Set<number>> {
  for (let attempt = 1; ; attempt++) {
    const sandbox = await requestJson(
      config,
      sandboxSchema,
      "GET",
      sandboxPath(sandboxId),
    );
    const labels = sandbox.labels ?? {};
    const owned = parsePorts(labels[PREVIEW_PORTS_LABEL]);
    const claimed = new Set([...owned, ...ports]);
    if (claimed.size === owned.size) return owned;
    // An update replaces every label but Runtime's own (`runtime.`), so
    // the rest are sent as they are.
    const next = Object.fromEntries(
      Object.entries(labels).filter(([key]) => !key.startsWith("runtime.")),
    );
    next[PREVIEW_PORTS_LABEL] = formatPorts(claimed);
    try {
      const res = await send(
        config,
        "POST",
        sandboxPath(sandboxId, ":update"),
        {
          json: { labels: next },
          headers:
            sandbox.revision == null
              ? undefined
              : { "If-Match": String(sandbox.revision) },
        },
      );
      await res.body?.cancel();
      return claimed;
    } catch (error) {
      // Runtime answers a stale revision with 409 `precondition_failed`
      // (its spec says 412; accept either).
      const stale =
        error instanceof RuntimeApiError &&
        (error.status === 412 ||
          error.reason === "precondition_failed" ||
          error.reason === "version_conflict");
      if (!stale || attempt >= MAX_LABEL_WRITES) throw error;
    }
  }
}
