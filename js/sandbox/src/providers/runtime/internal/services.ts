/**
 * Service URLs through Runtime previews
 * (https://withruntime.com/docs/reference/previews.md).
 *
 * Each service port gets a **private** preview: its URL answers only
 * requests that carry a preview token, as the `x-runtime-preview-token`
 * header or the `?runtime_preview_token=` query. A refresh signs a new
 * token (`:sign`), which leaves the old ones working until they expire.
 *
 * A preview has no labels, so the sandbox's {@link PREVIEW_PORTS_LABEL}
 * records the ports Amika served a service on, before it makes their
 * previews. Route reconcile deletes only those previews, and only once no
 * desired service uses them: a preview the Runtime project's members made
 * on another port is left alone. Before a delete, `:rotate` refuses every
 * token signed for the preview, since one made again on the port has the
 * same address.
 */
import { z } from "zod";
import type { RefreshUrlsResult, SandboxService } from "../../provider";
import type { RuntimeConfig } from "../config";
import {
  isNotFound,
  requestJson,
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

async function ensurePreview(
  config: RuntimeConfig,
  sandboxId: string,
  port: number,
): Promise<z.infer<typeof previewSchema>> {
  // Idempotent per port: the same preview comes back.
  return requestJson(
    config,
    previewSchema,
    "POST",
    sandboxPath(sandboxId, "/previews"),
    { json: { port, visibility: "private", ttlSeconds: TOKEN_TTL_S } },
  );
}

/** The preview URL with a token in its query. Exported for tests. */
export function tokenUrl(url: string, token: string): string {
  const withToken = new URL(url);
  withToken.searchParams.set(TOKEN_QUERY_PARAM, token);
  return withToken.toString();
}

/** Make each service's preview and return a freshly signed URL for it. */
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
  const urls = new Map<number, string>();
  const refreshed: SandboxService[] = [];
  for (const service of services) {
    let url = urls.get(service.containerPort);
    if (url === undefined) {
      const preview = await ensurePreview(
        config,
        sandboxId,
        service.containerPort,
      );
      const signed = await requestJson(
        config,
        signedSchema,
        "POST",
        `/previews/${encodeURIComponent(preview.name)}:sign`,
        { query: { ttlSeconds: String(TOKEN_TTL_S) } },
      );
      url = tokenUrl(preview.url, signed.token);
      urls.set(service.containerPort, url);
    }
    refreshed.push({ ...service, url, hostPort: PUBLIC_HTTPS_PORT });
  }
  return { services: refreshed };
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
 * and none of Amika's on any other.
 */
export async function syncRuntimeRoutes(
  config: RuntimeConfig,
  sandboxId: string,
  desired: SandboxService[],
): Promise<void> {
  for (const service of desired) checkService(service);
  const wanted = new Set(desired.map((s) => s.containerPort));
  const { labels, owned } = await readOwnedPorts(config, sandboxId);
  // Record the wanted ports before any preview is made for them.
  const claimed = new Set([...owned, ...wanted]);
  if (claimed.size !== owned.size) {
    await writeOwnedPorts(config, sandboxId, labels, claimed);
  }
  const existing = await listPreviews(config, sandboxId);
  for (const preview of existing) {
    if (claimed.has(preview.port) && !wanted.has(preview.port)) {
      await deletePreview(config, preview.name);
    }
  }
  if (claimed.size !== wanted.size) {
    await writeOwnedPorts(config, sandboxId, labels, wanted);
  }
  const have = new Set(existing.map((p) => p.port));
  for (const port of wanted) {
    if (!have.has(port)) await ensurePreview(config, sandboxId, port);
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

/** Add `ports` to the ports Amika owns. */
async function claimPorts(
  config: RuntimeConfig,
  sandboxId: string,
  ports: number[],
): Promise<void> {
  const { labels, owned } = await readOwnedPorts(config, sandboxId);
  const claimed = new Set([...owned, ...ports]);
  if (claimed.size !== owned.size) {
    await writeOwnedPorts(config, sandboxId, labels, claimed);
  }
}

/** The sandbox's labels, and the ports Amika owns among them. */
async function readOwnedPorts(
  config: RuntimeConfig,
  sandboxId: string,
): Promise<{ labels: Record<string, string>; owned: Set<number> }> {
  const sandbox = await requestJson(
    config,
    sandboxSchema,
    "GET",
    sandboxPath(sandboxId),
  );
  const labels = sandbox.labels ?? {};
  return { labels, owned: parsePorts(labels[PREVIEW_PORTS_LABEL]) };
}

/**
 * Write the sandbox's labels with {@link PREVIEW_PORTS_LABEL} set to
 * `ports`. An update replaces every label but Runtime's own (`runtime.`),
 * so the rest are sent as they are.
 */
async function writeOwnedPorts(
  config: RuntimeConfig,
  sandboxId: string,
  labels: Record<string, string>,
  ports: Set<number>,
): Promise<void> {
  const next = Object.fromEntries(
    Object.entries(labels).filter(([key]) => !key.startsWith("runtime.")),
  );
  if (ports.size > 0) next[PREVIEW_PORTS_LABEL] = formatPorts(ports);
  else delete next[PREVIEW_PORTS_LABEL];
  const res = await send(config, "POST", sandboxPath(sandboxId, ":update"), {
    json: { labels: next },
  });
  await res.body?.cancel();
}
