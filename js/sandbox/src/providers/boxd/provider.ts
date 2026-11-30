/**
 * boxd provider (https://boxd.sh): Ubuntu microVMs ("machines") driven by
 * boxd's gRPC API through its SDK (`./internal/client.ts`).
 *
 * - A machine boots boxd's default image (Ubuntu 24.04) or another image
 *   boxd offers.
 * - boxd logs in as `boxd`. Commands and files run as the `amika` rig user,
 *   home `/home/amika`, through `sudo` (`../shared/rig-user.ts`).
 * - `stop` powers the machine off; its disk stays.
 * - Each service port gets a named HTTPS route, `amika-<port>`, with no
 *   token, as on E2B; the machine's default route is closed
 *   (`./internal/services`).
 */
import type { BoxdConfig } from "./config";
import { boxdCapabilities } from "./capabilities";
import { defineProvider } from "../shared/define-provider";
import { rigUserOps, RIG_USER_HOME } from "../shared/rig-user";
import {
  createBoxdSandbox,
  deleteBoxdSandbox,
  getBoxdSandboxState,
  listBoxdSandboxes,
  listBoxdSizes,
  mapBoxdSandboxState,
  startBoxdSandbox,
  stopBoxdSandbox,
} from "./internal/operations";
import { refreshBoxdUrls, syncBoxdRoutes } from "./internal/services";
import { boxdShell } from "./internal/shell";

export { openBoxdAdapter } from "./internal/adapter";

/**
 * boxd's URLs carry no token and do not expire; a refresh a day re-checks
 * the routes.
 */
const BOXD_URL_TTL_S = 24 * 60 * 60;

export default defineProvider(boxdCapabilities, (config: BoxdConfig) => {
  const ops = (id: string) => rigUserOps(boxdShell(config, id));
  return {
    name: "boxd",
    signedUrlTtlSeconds: BOXD_URL_TTL_S,
    userHomeDir: RIG_USER_HOME,

    sandbox: {
      create: (ctx, input) => createBoxdSandbox(ctx, config, input),
      delete: (id) => deleteBoxdSandbox(config, id),
      start: (id, interval) => startBoxdSandbox(config, id, interval),
      stop: (id) => stopBoxdSandbox(config, id),
      getState: (id) => getBoxdSandboxState(config, id),
      mapState: mapBoxdSandboxState,
    },

    exec: {
      stdin: true,
      run: (id, command, opts) => ops(id).exec(command, opts),
      stream: (id, command, handlers) => ops(id).stream(command, handlers),
    },

    files: {
      read: (id, path, opts) => ops(id).readFile(path, opts),
      write: (id, path, content) => ops(id).writeFile(path, content),
    },

    services: {
      refreshUrls: (id, services) => refreshBoxdUrls(config, id, services),
      syncRoutes: (id, desired) => syncBoxdRoutes(config, id, desired),
    },

    listing: { list: () => listBoxdSandboxes(config) },

    account: { listSizes: () => listBoxdSizes(config) },
  };
});
