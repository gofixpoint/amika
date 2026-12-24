import type { SandboxConfigBase } from "../../config";

export interface DaytonaConfig extends SandboxConfigBase {
  apiKey: string;
  apiUrl: string;
  target?: string;
  organizationId?: string;
  /**
   * Provision Daytona resources as VMs (`SandboxClass.LINUX_VM`) instead of the
   * default container class (`ENABLE_DAYTONA_VM`): new sandboxes are created
   * with `class: "linux-vm"`, and snapshots are captured cold from the stopped
   * VM. Off/undefined means container sandboxes. Daytona only accepts the VM
   * class on the create/snapshot calls the high-level SDK wrapper doesn't
   * expose, so the VM paths reach the generated api-client directly (see
   * `./internal/vm`).
   */
  useVm?: boolean;
  /**
   * Observe sandbox state over the SDK's event stream, which holds a
   * persistent WebSocket per client (`ENABLE_DAYTONA_WEBSOCKET`). Off by
   * default: state waits poll instead, so nothing opens a socket unless a
   * caller asks for one. Streaming trades a connection for fewer polls —
   * see `./internal/client`.
   */
  useWebSocket?: boolean;
  /**
   * Sandboxes boot one of Daytona's own images, which log in as `daytona`
   * and have no `amika` user. Create and start make the `amika` rig user,
   * and commands and files run as it through `sudo`
   * (`../shared/rig-user.ts`). Set for an org's own Daytona account, whose
   * rigs boot Daytona's general `linux-vm` snapshots; Amika's images have
   * the user already.
   */
  bootsStockImage?: boolean;
}
