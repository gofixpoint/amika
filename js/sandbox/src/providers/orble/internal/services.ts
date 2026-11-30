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
 * - **Ownership.** A box is one rig's, made by Amika, so route sync stops
 *   sharing the public and token ports no desired service uses. A private
 *   port (open only to people signed in to the Orble account) is the
 *   account's own and left alone.
 * - **Limits.** Orble shares public and token ports only for an account that
 *   has added credit, and at most 20 per account.
 */
import { z } from "zod";
import type { RefreshUrlsResult, SandboxService } from "../../provider";
import type { OrbleConfig } from "../config";
import { boxPath, isNotFound, requestJson, send } from "./client";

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
  const urls = new Map<number, string>();
  for (const [port, wanted] of access) {
    urls.set(port, await sharePort(config, box, port, wanted));
  }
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
 * with its access, and no other public or token port.
 */
export async function syncOrbleRoutes(
  config: OrbleConfig,
  box: string,
  desired: SandboxService[],
): Promise<void> {
  const access = accessByPort(desired);
  const shared = await requestJson(
    config,
    listedSchema,
    "GET",
    boxPath(box, "/ports"),
  );
  for (const port of shared) {
    const amikas = port.access === "public" || port.access === "token";
    if (amikas && !access.has(port.port)) {
      await unsharePort(config, box, port.port);
    }
  }
  const have = new Map(shared.map((p) => [p.port, p.access]));
  for (const [port, wanted] of access) {
    if (have.get(port) !== wanted) await sharePort(config, box, port, wanted);
  }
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

/** The port's URL with its token in the query. Exported for tests. */
export function tokenUrl(url: string, token: string): string {
  const withToken = new URL(url);
  withToken.searchParams.set(TOKEN_QUERY_PARAM, token);
  return withToken.toString();
}
