/**
 * Service URLs through boat hosted ports (https://docs.boat.dev/hosting.md).
 *
 * `POST /sandboxes/{id}/host` publishes a port at
 * `https://<subdomain>-<port>.on.boat.dev`. We keep boat's default, a
 * protected port: the URL answers only with its `?_token=` (once, then a
 * cookie). Hosting a port again returns the same URL and token, so a
 * refresh does not end open sessions. A service that authenticates every
 * request itself (`authenticatesItself`: amikad, which checks its connect
 * token) is hosted public, unless the port also serves a service without
 * the flag, so its URL carries no token: a client that
 * cannot send boat's token (an SSH WebSocket) can still reach it. Hosting
 * it public every time keeps it so; a protected host after a public one
 * would mint a new token.
 *
 * boat's API cannot list or unhost a port, so route reconcile runs the
 * in-sandbox `host list` and `host hide <port>`, as boat's login user and
 * by the CLI's path ({@link hostCommand}: elsewhere `host` is the DNS
 * tool), to take down a port Amika hosted that no
 * service wants any more: its URL then answers 404, and `host list` keeps
 * the row with no URL. Hosting the port again gives it a working URL with
 * a new token, so a revoked link stays dead. Ports hosted outside Amika
 * are left alone.
 */
import { z } from "zod";
import type { RefreshUrlsResult, SandboxService } from "../../provider";
import type { BoatConfig } from "../config";
import { requestJson, sandboxPath } from "./client";
import { runBoatScript } from "./shell";

/** Hosted port URLs are HTTPS on the default port. */
const PUBLIC_HTTPS_PORT = 443;

/** Ports boat keeps for itself. */
const RESERVED_PORTS = new Set([22, 6080, 8090, 8911]);

/** boat tokens do not expire, and hosting again keeps them. */
export const BOAT_URL_TTL_S = 30 * 24 * 60 * 60;

const hostedSchema = z.object({ url: z.string() });

function checkService(service: SandboxService): void {
  if (service.protocol !== "tcp") {
    throw new Error(
      `boat hosts HTTP ports only; service "${service.name}" uses ${service.protocol}`,
    );
  }
  const port = service.containerPort;
  if (RESERVED_PORTS.has(port) || (port >= 47984 && port <= 48010)) {
    throw new Error(`boat reserves port ${port}; service "${service.name}"`);
  }
}

/**
 * The ports to host public: those whose services all authenticate every
 * request themselves. A port shared with a service that does not stays
 * protected.
 */
function publicPorts(services: SandboxService[]): Set<number> {
  const gated = new Set(
    services.filter((s) => !s.authenticatesItself).map((s) => s.containerPort),
  );
  return new Set(
    services
      .filter((s) => s.authenticatesItself && !gated.has(s.containerPort))
      .map((s) => s.containerPort),
  );
}

async function hostPort(
  config: BoatConfig,
  sandboxId: string,
  service: SandboxService,
  isPublic: boolean,
): Promise<string> {
  const hosted = await requestJson(
    config,
    hostedSchema,
    "POST",
    sandboxPath(sandboxId, "/host"),
    // Hosting is idempotent: the same port gets the same URL.
    {
      json: {
        port: service.containerPort,
        title: `amika:${service.name}`,
        ...(isPublic ? { public: true } : {}),
      },
      idempotent: true,
    },
  );
  return hosted.url;
}

/** Host each service's port and return its token URL. */
export async function refreshBoatUrls(
  config: BoatConfig,
  sandboxId: string,
  services: SandboxService[],
): Promise<RefreshUrlsResult> {
  for (const service of services) checkService(service);
  const open = publicPorts(services);
  const urls = new Map<number, string>();
  const refreshed: SandboxService[] = [];
  for (const service of services) {
    let url = urls.get(service.containerPort);
    if (url === undefined) {
      url = await hostPort(
        config,
        sandboxId,
        service,
        open.has(service.containerPort),
      );
      urls.set(service.containerPort, url);
    }
    refreshed.push({ ...service, url, hostPort: PUBLIC_HTTPS_PORT });
  }
  return { services: refreshed };
}

/**
 * Host every desired port, then take down every other hosted port, so a
 * revoked service's URL stops answering. Ports boat keeps for itself are
 * left alone.
 */
export async function syncBoatRoutes(
  config: BoatConfig,
  sandboxId: string,
  desired: SandboxService[],
): Promise<void> {
  for (const service of desired) checkService(service);
  const open = publicPorts(desired);
  const seen = new Set<number>();
  for (const service of desired) {
    if (seen.has(service.containerPort)) continue;
    seen.add(service.containerPort);
    await hostPort(config, sandboxId, service, open.has(service.containerPort));
  }
  const listed = await runBoatScript(config, sandboxId, hostCommand("list"));
  if (listed.exitCode !== 0) {
    throw new Error(
      `boat could not list the hosted ports of ${sandboxId}: ${listed.stderr.trim() || listed.stdout.trim()}`,
    );
  }
  const unwanted = hostedPorts(listed.stdout).filter(
    (port) => !seen.has(port) && !isReservedPort(port),
  );
  if (unwanted.length === 0) return;
  const hidden = await runBoatScript(
    config,
    sandboxId,
    unwanted.map((port) => hostCommand(`hide ${port}`)).join(" && "),
  );
  if (hidden.exitCode !== 0) {
    throw new Error(
      `boat could not take down ports ${unwanted.join(", ")} of ${sandboxId}: ${hidden.stderr.trim() || hidden.stdout.trim()}`,
    );
  }
}

/**
 * A run of boat's in-sandbox `host` CLI. It is called by its path in the
 * login user's home, with that home as `HOME`: an Amika rig's provisioning
 * writes its own `PATH` and `HOME` to `/etc/environment`, where `host` is
 * the DNS tool. Exported for tests.
 */
export function hostCommand(args: string): string {
  return (
    `(h="$(getent passwd "$(id -un)" | cut -d: -f6)"; ` +
    `[ -n "$h" ] || { echo "boat: no home directory for $(id -un)" >&2; exit 1; }; ` +
    `HOME="$h" exec "$h/.ascii/host" ${args})`
  );
}

/**
 * The ports Amika hosted that `host list` prints as hosted: rows with a
 * `-<port>.on.boat.dev` URL whose title is one `hostPort` set (`amika:`).
 * A port hosted outside Amika is the account's own and left alone, and a
 * hidden port, listed with no URL, is not hosted. Exported for tests.
 */
export function hostedPorts(listing: string): number[] {
  const ports = new Set<number>();
  for (const line of listing.split("\n")) {
    const url = /-(\d{1,5})\.on\.boat\.dev/.exec(line);
    // The title is the last column, after the URL and any `(…)` flags.
    const amikaTitle =
      /\.on\.boat\.dev\S*(?:\s+\([^)]*\))*\s+amika:\S+\s*$/.test(line);
    if (!url || !amikaTitle) continue;
    const port = Number(url[1]);
    if (Number.isInteger(port) && port > 0 && port < 65536) ports.add(port);
  }
  return [...ports];
}

function isReservedPort(port: number): boolean {
  return RESERVED_PORTS.has(port) || (port >= 47984 && port <= 48010);
}
