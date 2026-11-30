/**
 * Service URLs through boxd's HTTPS routes
 * (https://docs.boxd.sh, "Files, ports, proxies").
 *
 * - **Only self-authenticating services.** A boxd route answers anyone,
 *   with no token of boxd's, so boxd serves only a service that
 *   authenticates every request itself (`authenticatesItself`: amikad,
 *   behind its connect token) and refuses any other.
 * - **The default route.** The machine's default route
 *   (`https://<machine>.<zone>`) carries that service. Left in its `auto`
 *   mode, the route follows whatever the machine listens on among common
 *   ports (80, 3000, 8080, ...), which would put a user's dev server on the
 *   open internet; pinning it to amikad's port ends that. One route means
 *   one port.
 * - **Nothing to serve.** A machine keeps its default route for good, so
 *   with no service to serve, create, refresh, and sync pin it to
 *   {@link CLOSED_PORT} instead, where nothing listens, and turn bot
 *   protection back on. A rig made before this, or without amikad, is
 *   pinned on its next refresh.
 * - **Refresh sets the route.** Unlike on boat or Runtime, a refresh here
 *   also points the route, so it must be given the sandbox's full service
 *   set, as every caller does: a refresh without amikad closes the route.
 * - **Bot protection** is turned off while amikad is served. Its browser
 *   check would stop the CLI's SSH WebSocket and the server's status check,
 *   neither of which is a browser. The cost: any request to the URL, a
 *   scanner's included, wakes a suspended machine and resets its idle
 *   clock. amikad answers it with its status page only.
 */
import type { RefreshUrlsResult, SandboxService } from "../../provider";
import type { BoxdConfig } from "../config";
import { boxdClient } from "./client";

/** Route URLs are HTTPS on the default port. */
const PUBLIC_HTTPS_PORT = 443;

/**
 * Where the default route points when nothing is served: tcpmux, which no
 * program on boxd's Ubuntu image listens on, and only root could.
 */
export const CLOSED_PORT = 1;

/**
 * The one port `services` puts on the default route, or null for none.
 * Throws for a service boxd cannot serve safely, so a caller that offers
 * one fails instead of publishing it.
 */
export function boxdServedPort(services: SandboxService[]): number | null {
  const ports = new Set<number>();
  for (const service of services) {
    if (!service.authenticatesItself) {
      throw new Error(
        `boxd's URLs answer anyone; service "${service.name}" does not ` +
          `authenticate its requests itself`,
      );
    }
    if (service.protocol !== "tcp") {
      throw new Error(
        `boxd routes serve HTTP only; service "${service.name}" uses ` +
          service.protocol,
      );
    }
    ports.add(service.containerPort);
  }
  if (ports.size > 1) {
    throw new Error(
      `boxd serves one port, on the machine's default route; got ` +
        [...ports].join(", "),
    );
  }
  const [port] = ports;
  return port ?? null;
}

/** Pin the default route to the services' port and return their URL. */
export async function refreshBoxdUrls(
  config: BoxdConfig,
  machineId: string,
  services: SandboxService[],
): Promise<RefreshUrlsResult> {
  const port = boxdServedPort(services);
  if (port === null) {
    await closeDefaultRoute(config, machineId);
    return { services: [] };
  }
  const url = await pinDefaultRoute(config, machineId, port);
  return {
    services: services.map((service) => ({
      ...service,
      url,
      hostPort: PUBLIC_HTTPS_PORT,
    })),
  };
}

/** Point the default route at the desired port, or at none. */
export async function syncBoxdRoutes(
  config: BoxdConfig,
  machineId: string,
  desired: SandboxService[],
): Promise<void> {
  const port = boxdServedPort(desired);
  if (port === null) await closeDefaultRoute(config, machineId);
  else await pinDefaultRoute(config, machineId, port);
}

async function pinDefaultRoute(
  config: BoxdConfig,
  machineId: string,
  port: number,
): Promise<string> {
  const boxd = boxdClient(config);
  await boxd.machines.proxies.setPort(machineId, port);
  await boxd.machines.setBotProtection(machineId, "off");
  return (await boxd.machines.get(machineId)).access.url;
}

/**
 * Pin the default route where nothing listens, out of `auto` mode. Bot
 * protection goes back on, so a scanner cannot wake the machine for it.
 */
async function closeDefaultRoute(
  config: BoxdConfig,
  machineId: string,
): Promise<void> {
  const boxd = boxdClient(config);
  await boxd.machines.proxies.setPort(machineId, CLOSED_PORT);
  await boxd.machines.setBotProtection(machineId, "on");
}
