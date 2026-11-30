/**
 * Service URLs through Orble shared ports (https://orble.tech/docs.md,
 * "Shared ports").
 *
 * - **A shared port per service port.** Each is served at its own HTTPS
 *   address.
 * - **Token ports.** A port is shared by token: Orble answers 404 without
 *   the port's token, sent as `X-Orble-Preview-Token` or, as these URLs
 *   carry it, `?orble_preview_token=`. A browser keeps it after one visit.
 * - **Public ports.** A port whose services all authenticate every request
 *   themselves (`authenticatesItself`: amikad, behind its connect token) is
 *   shared public instead, so its URL carries no token and SSH's WebSocket,
 *   which cannot send Orble's, reaches it.
 * - **Ownership.** A shared port has no labels, so the box's
 *   {@link OWNED_PORTS_PATH} records the ports Amika shares. Route sync
 *   stops sharing only recorded ports no desired service uses, and leaves
 *   alone a port the Orble account's members shared themselves
 *   (`orble port …`). The record follows what Amika shares, so a port a
 *   member shares later is never mistaken for Amika's:
 *   - A port is recorded before it is shared, and dropped when the share
 *     fails.
 *   - A port is dropped once Amika stops sharing it. A sync also drops a
 *     recorded port that is not shared at all and no service wants.
 *   - A refresh records its ports again after sharing them, so a revoke
 *     that ran in between cannot leave a port it shared unknown; the next
 *     sync stops sharing it.
 *
 *   Two writes racing can still lose a port from the record; it is then
 *   left shared, never someone else's taken down.
 * - **Limits.** Orble shares public and token ports only for an account that
 *   has added credit, and at most 20 per account.
 */
import { z } from "zod";
import type { RefreshUrlsResult, SandboxService } from "../../provider";
import type { OrbleConfig } from "../config";
import {
  boxPath,
  isNotFound,
  OrbleApiError,
  requestJson,
  send,
} from "./client";
import { readOrbleFile, stageOrbleFile } from "./shell";

/**
 * The file listing the ports Amika shared, one comma-separated line. Under
 * the login user's home, out of the rig user's.
 */
export const OWNED_PORTS_PATH = "/home/agent/.amika-shared-ports";

/** Shared port URLs are HTTPS on the default port. */
const PUBLIC_HTTPS_PORT = 443;

/** The query parameter a browser sends a port's token in. */
const TOKEN_QUERY_PARAM = "orble_preview_token";

type Access = "public" | "token";

const sharedSchema = z.object({
  url: z.string(),
  token: z.string().nullish(),
});

const listedSchema = z.array(
  z.object({
    port: z.number(),
    access: z.string().nullish(),
  }),
);

function checkService(service: SandboxService): void {
  if (service.protocol !== "tcp") {
    throw new Error(
      `Orble shares HTTP ports only; service "${service.name}" uses ${service.protocol}`,
    );
  }
}

/**
 * Each port's access: public only when every service on it authenticates
 * every request itself.
 */
function accessByPort(services: SandboxService[]): Map<number, Access> {
  const byPort = new Map<number, Access>();
  for (const service of services) {
    checkService(service);
    const own: Access = service.authenticatesItself ? "public" : "token";
    const seen = byPort.get(service.containerPort);
    byPort.set(
      service.containerPort,
      seen === undefined || seen === own ? own : "token",
    );
  }
  return byPort;
}

/** Share each service's port and return its URL. */
export async function refreshOrbleUrls(
  config: OrbleConfig,
  box: string,
  services: SandboxService[],
): Promise<RefreshUrlsResult> {
  const access = accessByPort(services);
  const ports = [...access.keys()];
  const urls = await shareClaimed(config, box, access);
  // Again after sharing: a revoke racing this refresh may have dropped one.
  await claimPorts(config, box, ports);
  return {
    services: services.map((service) => ({
      ...service,
      url: urls.get(service.containerPort)!,
      hostPort: PUBLIC_HTTPS_PORT,
    })),
  };
}

/**
 * Make the box's shared ports match `desired`: each desired port shared
 * with its access, and none of Amika's on any other.
 */
export async function syncOrbleRoutes(
  config: OrbleConfig,
  box: string,
  desired: SandboxService[],
): Promise<void> {
  const access = accessByPort(desired);
  const owned = await readOwnedPorts(config, box);
  const shared = await requestJson(
    config,
    listedSchema,
    "GET",
    boxPath(box, "/ports"),
  );
  const isShared = new Set(shared.map((p) => p.port));
  const released: number[] = [];
  for (const port of owned) {
    if (access.has(port)) continue;
    if (isShared.has(port)) await unsharePort(config, box, port);
    released.push(port);
  }
  await releasePorts(config, box, released);
  const have = new Map(shared.map((p) => [p.port, p.access]));
  const missing = new Map(
    [...access].filter(([port, wanted]) => have.get(port) !== wanted),
  );
  await shareClaimed(config, box, missing);
  // Wanted ports already shared are Amika's too, recorded or not.
  await claimPorts(config, box, [...access.keys()]);
}

/**
 * Record `access`'s ports, share each, and return their URLs. When a share
 * fails, the ports this call recorded and did not share are dropped again,
 * so a refused share leaves no claim behind.
 */
async function shareClaimed(
  config: OrbleConfig,
  box: string,
  access: Map<number, Access>,
): Promise<Map<number, string>> {
  const added = await claimPorts(config, box, [...access.keys()]);
  const urls = new Map<number, string>();
  try {
    for (const [port, wanted] of access) {
      urls.set(port, await sharePort(config, box, port, wanted));
    }
  } catch (error) {
    const unshared = [...added].filter((port) => !urls.has(port));
    await releasePorts(config, box, unshared).catch(() => undefined);
    throw error;
  }
  return urls;
}

/**
 * Share `port` with `access` and return its URL, with the token in its
 * query for a token port. Sharing a shared port again returns it as it is.
 */
async function sharePort(
  config: OrbleConfig,
  box: string,
  port: number,
  access: Access,
): Promise<string> {
  const shared = await requestJson(
    config,
    sharedSchema,
    "PUT",
    boxPath(box, `/ports/${port}`),
    { json: { access } },
  );
  if (access === "public") return shared.url;
  // A port already shared by token may come back without its token; a new
  // one is then made, which retires the old.
  const token =
    shared.token ??
    (
      await requestJson(
        config,
        sharedSchema,
        "POST",
        boxPath(box, `/ports/${port}/token`),
      )
    ).token;
  if (!token) {
    throw new Error(`Orble returned no token for port ${port} of ${box}`);
  }
  return tokenUrl(shared.url, token);
}

/** Stop sharing `port`. A port already unshared is a no-op. */
async function unsharePort(
  config: OrbleConfig,
  box: string,
  port: number,
): Promise<void> {
  try {
    const res = await send(config, "DELETE", boxPath(box, `/ports/${port}`));
    await res.body?.cancel();
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/**
 * Add `ports` to the ports Amika owns, and return those that were not
 * owned before. A box with no record yet owns none.
 */
async function claimPorts(
  config: OrbleConfig,
  box: string,
  ports: number[],
): Promise<Set<number>> {
  const owned = await readOwnedPorts(config, box);
  const added = new Set(ports.filter((port) => !owned.has(port)));
  if (added.size > 0) await writeOwnedPorts(config, box, [...owned, ...added]);
  return added;
}

/** Drop `ports` from the ports Amika owns. */
async function releasePorts(
  config: OrbleConfig,
  box: string,
  ports: number[],
): Promise<void> {
  if (ports.length === 0) return;
  const owned = await readOwnedPorts(config, box);
  const kept = [...owned].filter((port) => !ports.includes(port));
  if (kept.length < owned.size) await writeOwnedPorts(config, box, kept);
}

async function writeOwnedPorts(
  config: OrbleConfig,
  box: string,
  ports: Iterable<number>,
): Promise<void> {
  await stageOrbleFile(
    config,
    box,
    OWNED_PORTS_PATH,
    new TextEncoder().encode(formatPorts(ports)),
  );
}

async function readOwnedPorts(
  config: OrbleConfig,
  box: string,
): Promise<Set<number>> {
  try {
    const bytes = await readOrbleFile(config, box, OWNED_PORTS_PATH);
    return parsePorts(new TextDecoder().decode(bytes));
  } catch (error) {
    if (isMissingFile(error)) return new Set();
    throw error;
  }
}

/** Orble's answer for a file that is not there. */
function isMissingFile(error: unknown): boolean {
  return (
    isNotFound(error) ||
    (error instanceof OrbleApiError &&
      error.status === 400 &&
      /no such file|not found|does not exist/i.test(error.message))
  );
}

/** The ports a record lists. Exported for tests. */
export function parsePorts(value: string): Set<number> {
  const ports = new Set<number>();
  for (const part of value.split(",")) {
    const port = Number(part.trim());
    if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.add(port);
  }
  return ports;
}

/** A record listing `ports`. Exported for tests. */
export function formatPorts(ports: Iterable<number>): string {
  return [...new Set(ports)].sort((a, b) => a - b).join(",");
}

/** The port's URL with its token in the query. Exported for tests. */
export function tokenUrl(url: string, token: string): string {
  const withToken = new URL(url);
  withToken.searchParams.set(TOKEN_QUERY_PARAM, token);
  return withToken.toString();
}
