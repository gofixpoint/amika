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
 * - **Nothing to serve.** A machine keeps its default route for good, so a
 *   sync that wants no service leaves the route pinned where it was: on
 *   amikad, which still checks its token on every connection.
 * - **Bot protection** is turned off. Its browser check would stop the
 *   CLI's SSH WebSocket and the server's status check, neither of which
 *   is a browser.
 */
import type { RefreshUrlsResult, SandboxService } from "../../provider";
import type { BoxdConfig } from "../config";
import { boxdClient } from "./client";

/** Route URLs are HTTPS on the default port. */
const PUBLIC_HTTPS_PORT = 443;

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
  if (port === null) return { services: [] };
  const url = await pinDefaultRoute(config, machineId, port);
  return {
    services: services.map((service) => ({
      ...service,
      url,
      hostPort: PUBLIC_HTTPS_PORT,
    })),
  };
}

/** Point the default route at the desired port; with none, leave it. */
export async function syncBoxdRoutes(
  config: BoxdConfig,
  machineId: string,
  desired: SandboxService[],
): Promise<void> {
  const port = boxdServedPort(desired);
  if (port !== null) await pinDefaultRoute(config, machineId, port);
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
