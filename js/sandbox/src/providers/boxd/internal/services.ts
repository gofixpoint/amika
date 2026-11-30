/**
 * Service URLs through boxd's HTTPS routes
 * (https://docs.boxd.sh, "Files, ports, proxies").
 *
 * - **One named route per port.** Each service port gets the route
 *   `amika-<port>`, served at `https://amika-<port>.<machine>.<zone>`. Like
 *   E2B's port URLs, it carries no token: anyone with the address reaches
 *   the port, and each service guards itself (amikad checks its connect
 *   token). A new route answers once boxd has its certificate, in about 20
 *   seconds.
 * - **Ownership by name.** A route has no labels, so the `amika-` prefix
 *   marks the routes Amika made. Route sync deletes only those on ports no
 *   desired service uses, and leaves routes the boxd org's members made.
 *   A refresh only makes routes, so one racing a revoke with the old
 *   service set can make the revoked port's route again; the next sync
 *   deletes it. Runtime has the same race.
 * - **The default route is closed.** Every machine also has a default
 *   route (`https://<machine>.<zone>`). Left in its `auto` mode it follows
 *   whatever the machine listens on among common ports (80, 3000, 8080,
 *   ...), which would publish a dev server nobody asked to serve. Create,
 *   refresh, and sync pin it to {@link CLOSED_PORT}, where nothing listens.
 *   The pin outlives a stop and start (checked live).
 * - **Bot protection** stays as the boxd org sets it. Named routes are not
 *   held to its browser check (checked live), so the CLI's SSH WebSocket and
 *   the server's status check pass.
 */
import type { RefreshUrlsResult, SandboxService } from "../../provider";
import type { BoxdConfig } from "../config";
import { boxdClient, isConflict, isNotFound } from "./client";

/** Route URLs are HTTPS on the default port. */
const PUBLIC_HTTPS_PORT = 443;

/**
 * Where the default route points: tcpmux, which no program on boxd's Ubuntu
 * image listens on, and only root could.
 */
export const CLOSED_PORT = 1;

/** The prefix of every route Amika makes. */
const ROUTE_PREFIX = "amika-";

/** The named route Amika serves `port` on. Exported for tests. */
export function boxdRouteName(port: number): string {
  return `${ROUTE_PREFIX}${port}`;
}

/** Make each service's route and return its URL. */
export async function refreshBoxdUrls(
  config: BoxdConfig,
  machineId: string,
  services: SandboxService[],
): Promise<RefreshUrlsResult> {
  const ports = servicePorts(services);
  await closeDefaultRoute(config, machineId);
  const domains = await ensureRoutes(config, machineId, ports);
  return {
    services: services.map((service) => ({
      ...service,
      url: `https://${domains.get(service.containerPort)}`,
      hostPort: PUBLIC_HTTPS_PORT,
    })),
  };
}

/**
 * Make the machine's routes match `desired`: a route for each desired port,
 * and none of Amika's on any other.
 */
export async function syncBoxdRoutes(
  config: BoxdConfig,
  machineId: string,
  desired: SandboxService[],
): Promise<void> {
  const ports = servicePorts(desired);
  await closeDefaultRoute(config, machineId);
  const boxd = boxdClient(config);
  for (const route of await boxd.machines.proxies.list(machineId)) {
    const port = amikaRoutePort(route.name);
    if (port !== null && !ports.has(port)) {
      try {
        await boxd.machines.proxies.delete(machineId, route.name!);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
  }
  await ensureRoutes(config, machineId, ports);
}

/** The services' ports. Throws for a service a route cannot carry. */
function servicePorts(services: SandboxService[]): Set<number> {
  for (const service of services) {
    if (service.protocol !== "tcp") {
      throw new Error(
        `boxd routes serve HTTP only; service "${service.name}" uses ` +
          service.protocol,
      );
    }
  }
  return new Set(services.map((s) => s.containerPort));
}

/**
 * Make the route for each port, or point the one there at it, and return
 * each port's domain. Idempotent: a route a racing call made is reused.
 */
async function ensureRoutes(
  config: BoxdConfig,
  machineId: string,
  ports: Set<number>,
): Promise<Map<number, string>> {
  const boxd = boxdClient(config);
  const existing = new Map(
    (await boxd.machines.proxies.list(machineId)).map((r) => [r.name, r]),
  );
  let changed = false;
  for (const port of ports) {
    const name = boxdRouteName(port);
    const route = existing.get(name);
    if (route?.port === port) continue;
    changed = true;
    if (route) {
      await boxd.machines.proxies.setPort(machineId, port, { name });
      continue;
    }
    try {
      await boxd.machines.proxies.create(machineId, name, port);
    } catch (error) {
      if (!isConflict(error)) throw error;
      await boxd.machines.proxies.setPort(machineId, port, { name });
    }
  }
  // `create` answers before boxd has the route's domain; `list` has it.
  const routes = changed
    ? await boxd.machines.proxies.list(machineId)
    : [...existing.values()];
  const domains = new Map<number, string>();
  for (const port of ports) {
    const route = routes.find((r) => r.name === boxdRouteName(port));
    if (!route) {
      throw new Error(`boxd did not keep the route for port ${port}`);
    }
    domains.set(port, route.domain);
  }
  return domains;
}

/** The port in an Amika route's name, or null for any other route. */
function amikaRoutePort(name: string | null): number | null {
  const match = name?.match(/^amika-([1-9]\d{0,4})$/);
  const port = match ? Number(match[1]) : null;
  return port !== null && port <= 65535 ? port : null;
}

/** Pin the default route where nothing listens, out of `auto` mode. */
async function closeDefaultRoute(
  config: BoxdConfig,
  machineId: string,
): Promise<void> {
  await boxdClient(config).machines.proxies.setPort(machineId, CLOSED_PORT);
}
