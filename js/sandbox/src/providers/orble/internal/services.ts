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
 *   {@link OWNED_PORTS_PATH} records the ports Amika shares, and route sync
 *   stops sharing only those. A port the Orble account's members shared
 *   themselves (`orble port …`) is never changed or unshared, even when a
 *   service wants it: Amika then uses it as it is.
 * - **A record the guest cannot forge.** The file is in the box, where the
 *   rig user has sudo, so Amika trusts it only as far as it can check it:
 *   - It is signed with a key made from the Orble API key, which the guest
 *     does not have, and names its box. An edited, copied or forged record
 *     reads as no record, which makes Amika unshare nothing.
 *   - A token port's entry holds a hash of the port's token, and Amika
 *     unshares the port only while Orble still lists that token. A port a
 *     member shares later has a new token, so an old record played back
 *     cannot take it down. A public port's entry needs the port to be
 *     public; only amikad's port is.
 *   - A port is recorded as pending before it is shared or its access
 *     changes, and confirmed with its token once shared. Amika never
 *     unshares a port it holds only as pending. A refresh confirms its
 *     ports after sharing them, so a revoke that ran in between cannot
 *     leave one unknown.
 *   - A public route holds nothing that tells one sharing of a port from
 *     the next, so Amika never unshares a public port: only amikad's is,
 *     and amikad checks its own token.
 *   - Just before sharing a port it found unshared, Amika lists the ports
 *     again, and a port a member shared since is theirs. Orble has no
 *     share-if-absent, so a member sharing the same port in the moment of
 *     Amika's own share can still be taken for Amika's.
 *
 *   Two writes racing, or an API key replaced, can lose ports from the
 *   record; they are then left shared, never someone else's taken down.
 * - **Limits.** Orble shares public and token ports only for an account that
 *   has added credit, and at most 20 per account.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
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
 * The record of the ports Amika shares. Under the login user's home, out of
 * the rig user's reach without sudo; see the module comment for why it is
 * signed all the same.
 */
export const OWNED_PORTS_PATH = "/home/agent/.amika-shared-ports";

/** Shared port URLs are HTTPS on the default port. */
const PUBLIC_HTTPS_PORT = 443;

/** The query parameter a browser sends a port's token in. */
const TOKEN_QUERY_PARAM = "orble_preview_token";

type Access = "public" | "token";

/**
 * What the record holds for a port: `pending` before its share, `public`,
 * or `token:<hash>` with a hash of its token.
 */
type Entry = string;

const PENDING = "pending";

const sharedSchema = z.object({
  url: z.string(),
  token: z.string().nullish(),
});

const listedSchema = z.array(
  z.object({
    port: z.number(),
    access: z.string().nullish(),
    url: z.string().nullish(),
    token: z.string().nullish(),
  }),
);

type ListedPort = z.infer<typeof listedSchema>[number];

const recordSchema = z.object({
  box: z.string(),
  ports: z.record(z.string(), z.string()),
  mac: z.string(),
});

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
  const record = await readRecord(config, box);
  const shared = await listShared(config, box);
  const { ours, theirs } = splitByOwner(access, record, shared);
  const urls = await shareRecorded(config, box, ours);
  for (const [port, listed] of theirs) urls.set(port, listedUrl(listed));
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
  const record = await readRecord(config, box);
  const shared = await listShared(config, box);
  const released: number[] = [];
  for (const [port, entry] of record) {
    if (access.has(port)) continue;
    const listed = shared.get(port);
    if (!listed) {
      released.push(port);
    } else if (isAmikas(entry, listed)) {
      // A public route holds nothing that tells Amika's from one a member
      // opened later on the same port, so Amika never unshares one. Only
      // amikad's port is public, and amikad checks its own token.
      if (entry !== "public") await unsharePort(config, box, port);
      released.push(port);
    } else if (entry !== PENDING) {
      // Shared again since, by someone else: no longer Amika's.
      released.push(port);
    }
  }
  await updateRecord(config, box, (r) => {
    for (const port of released) r.delete(port);
  });
  const { ours } = splitByOwner(access, record, shared);
  const missing = new Map(
    [...ours].filter(([port, wanted]) => shared.get(port)?.access !== wanted),
  );
  await shareRecorded(config, box, missing);
}

/**
 * Split the wanted ports into Amika's and a member's. A port already shared
 * is Amika's only when the record holds it as Amika's (or pending); any
 * other shared port is one the account's members shared themselves, which
 * Amika uses as it is and never changes, records, or stops sharing.
 */
function splitByOwner(
  access: Map<number, Access>,
  record: Map<number, Entry>,
  shared: Map<number, ListedPort>,
): { ours: Map<number, Access>; theirs: Map<number, ListedPort> } {
  const ours = new Map<number, Access>();
  const theirs = new Map<number, ListedPort>();
  for (const [port, wanted] of access) {
    const listed = shared.get(port);
    const entry = record.get(port);
    const amikas =
      !listed ||
      (entry !== undefined && (entry === PENDING || isAmikas(entry, listed)));
    if (amikas) ours.set(port, wanted);
    else theirs.set(port, listed);
  }
  return { ours, theirs };
}

/**
 * Record `access`'s ports as pending, share each, then record each with its
 * token, and return their URLs. When a share fails, a pending port Orble
 * does not list as shared is dropped again, so a refused share leaves no
 * claim behind; one Orble lists (a share whose answer was lost) is recorded
 * from the listing, so a later sync can still stop sharing it.
 */
async function shareRecorded(
  config: OrbleConfig,
  box: string,
  access: Map<number, Access>,
): Promise<Map<number, string>> {
  const urls = new Map<number, string>();
  if (access.size === 0) return urls;
  // Pending before the share, also for a port whose access changes, so a
  // share whose answer is lost is recorded from the listing after.
  const added = new Set<number>();
  await updateRecord(config, box, (r) => {
    for (const [port, wanted] of access) {
      const entry = r.get(port);
      if (entry === undefined) added.add(port);
      if (entry === undefined || entryAccess(entry) !== wanted) {
        r.set(port, PENDING);
      }
    }
  });
  // A port a member shared since the caller looked is theirs: used as it
  // is, never claimed. Orble has no share-if-absent, so this narrows the
  // window to the share itself rather than closing it.
  const now = added.size > 0 ? await listShared(config, box) : new Map();
  const theirs = [...added].filter((port) => now.has(port));
  if (theirs.length > 0) {
    await updateRecord(config, box, (r) => {
      for (const port of theirs) r.delete(port);
    });
    for (const port of theirs) urls.set(port, listedUrl(now.get(port)!));
  }
  const done = new Map<number, Entry>();
  try {
    for (const [port, wanted] of access) {
      if (urls.has(port)) continue;
      const result = await sharePort(config, box, port, wanted);
      urls.set(port, result.url);
      done.set(port, result.entry);
    }
  } catch (error) {
    const shared = await listShared(config, box).catch(() => null);
    await updateRecord(config, box, (r) => {
      for (const port of access.keys()) {
        if (done.has(port) || urls.has(port) || !shared) continue;
        const listed = shared.get(port);
        if (!listed) r.delete(port);
        else if (r.get(port) === PENDING) r.set(port, entryOf(listed));
      }
      for (const [port, entry] of done) r.set(port, entry);
    }).catch(() => undefined);
    throw error;
  }
  // After sharing: a revoke racing this call may have dropped one.
  await updateRecord(config, box, (r) => {
    for (const [port, entry] of done) r.set(port, entry);
  });
  return urls;
}

/**
 * Share `port` with `access`, and return its URL, with the token in its
 * query for a token port, and its record entry. Sharing a shared port again
 * returns it as it is.
 */
async function sharePort(
  config: OrbleConfig,
  box: string,
  port: number,
  access: Access,
): Promise<{ url: string; entry: Entry }> {
  const shared = await requestJson(
    config,
    sharedSchema,
    "PUT",
    boxPath(box, `/ports/${port}`),
    { json: { access } },
  );
  if (access === "public") return { url: shared.url, entry: "public" };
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
  return { url: tokenUrl(shared.url, token), entry: tokenEntry(token) };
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

/** The box's shared ports, by port. */
async function listShared(
  config: OrbleConfig,
  box: string,
): Promise<Map<number, ListedPort>> {
  const listed = await requestJson(
    config,
    listedSchema,
    "GET",
    boxPath(box, "/ports"),
  );
  return new Map(listed.map((p) => [p.port, p]));
}

/** A member's port's URL, with its token when it has one. */
function listedUrl(port: ListedPort): string {
  if (!port.url) throw new Error(`Orble listed port ${port.port} with no URL`);
  return port.access === "token" && port.token
    ? tokenUrl(port.url, port.token)
    : port.url;
}

/** Whether `listed` is still the port Amika recorded as `entry`. */
function isAmikas(entry: Entry, listed: ListedPort): boolean {
  if (entry === "public") return listed.access === "public";
  if (entry.startsWith("token:")) {
    return (
      listed.access === "token" &&
      !!listed.token &&
      entry === tokenEntry(listed.token)
    );
  }
  return false;
}

/** The access a record entry stands for; pending stands for none. */
function entryAccess(entry: Entry): Access | null {
  if (entry === "public") return "public";
  return entry.startsWith("token:") ? "token" : null;
}

/** The record entry of a port Orble lists, shared by Amika. */
function entryOf(listed: ListedPort): Entry {
  return listed.access === "token" && listed.token
    ? tokenEntry(listed.token)
    : listed.access === "public"
      ? "public"
      : PENDING;
}

function tokenEntry(token: string): Entry {
  return `token:${createHash("sha256").update(token).digest("hex").slice(0, 32)}`;
}

/**
 * The record's ports, or none when the box has no record, or one that is
 * not Amika's (unsigned, edited, or another box's).
 */
async function readRecord(
  config: OrbleConfig,
  box: string,
): Promise<Map<number, Entry>> {
  let text: string;
  try {
    text = new TextDecoder().decode(
      await readOrbleFile(config, box, OWNED_PORTS_PATH),
    );
  } catch (error) {
    if (isMissingFile(error)) return new Map();
    throw error;
  }
  return parseRecord(config, box, text);
}

/** Read the record, change it, and write it back signed. */
async function updateRecord(
  config: OrbleConfig,
  box: string,
  change: (record: Map<number, Entry>) => void,
): Promise<void> {
  const record = await readRecord(config, box);
  const before = formatRecord(config, box, record);
  change(record);
  const after = formatRecord(config, box, record);
  if (after === before) return;
  await stageOrbleFile(
    config,
    box,
    OWNED_PORTS_PATH,
    new TextEncoder().encode(after),
  );
}

/** A signed record of `record` for `box`. Exported for tests. */
export function formatRecord(
  config: OrbleConfig,
  box: string,
  record: Map<number, Entry>,
): string {
  const ports = Object.fromEntries(
    [...record].sort(([a], [b]) => a - b).map(([port, e]) => [String(port), e]),
  );
  return JSON.stringify({ box, ports, mac: recordMac(config, box, ports) });
}

/**
 * The ports of a record for `box` that Amika signed; none for any other
 * text. Exported for tests.
 */
export function parseRecord(
  config: OrbleConfig,
  box: string,
  text: string,
): Map<number, Entry> {
  let parsed: z.infer<typeof recordSchema>;
  try {
    parsed = recordSchema.parse(JSON.parse(text));
  } catch {
    return new Map();
  }
  const mac = Buffer.from(recordMac(config, box, parsed.ports), "hex");
  const given = Buffer.from(parsed.mac, "hex");
  if (
    parsed.box !== box ||
    given.length !== mac.length ||
    !timingSafeEqual(given, mac)
  ) {
    return new Map();
  }
  const record = new Map<number, Entry>();
  for (const [key, entry] of Object.entries(parsed.ports)) {
    const port = Number(key);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      record.set(port, entry);
    }
  }
  return record;
}

/** The record's signature, with a key made from the Orble API key. */
function recordMac(
  config: OrbleConfig,
  box: string,
  ports: Record<string, string>,
): string {
  const key = createHash("sha256")
    .update(`amika orble port record\0${config.apiKey}`)
    .digest();
  return createHmac("sha256", key)
    .update(JSON.stringify({ box, ports }))
    .digest("hex");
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

/** The port's URL with its token in the query. Exported for tests. */
export function tokenUrl(url: string, token: string): string {
  const withToken = new URL(url);
  withToken.searchParams.set(TOKEN_QUERY_PARAM, token);
  return withToken.toString();
}
