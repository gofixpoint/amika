/**
 * `@amika/sandbox` — the sandbox provisioner.
 *
 * Server entry (the `.` export). The single contract is {@link SandboxProvider}
 * (create / start / stop / delete / exec / ssh, plus the optional log-streaming,
 * snapshot, and docker-registry capabilities gated by `capabilities`). Resolve a
 * provider with {@link createSandboxProvider}.
 *
 * Client components must import capability/label helpers from
 * `@amika/sandbox/capabilities` (SDK-free) rather than this barrel.
 */

// Core contract: interfaces, error classes, input/result types, the
// SnapshotIdResolver port, and the re-exported SandboxProviderName /
// SandboxService.
export * from "./providers/provider";
// Provider factory + deps + name guard.
export * from "./providers/registry";
// Capability flags + display helpers (also the client-safe `./capabilities` entry).
export * from "./providers/capabilities";

// Two-track lifecycle status.
export {
  SANDBOX_STATUS_VALUES,
  SANDBOX_SETUP_STATUS_VALUES,
  parseSandboxSetupStatus,
  isSetupInProgress,
  deriveSandboxStatus,
  type SandboxStatus,
  type SandboxSetupStatus,
} from "./sandbox-status";

// Config: the shared base plus each provider's own config slice (defined in its
// provider folder), enums, shared provider types (names + service shapes),
// on-box constants, logging contract.
export * from "./config";
export type { DaytonaConfig } from "./providers/daytona/config";
export type { E2bConfig } from "./providers/e2b/config";
export { E2B_STOCK_TEMPLATE } from "./providers/e2b/provider";
export type { FreestyleConfig } from "./providers/freestyle/config";
export type { VercelConfig } from "./providers/vercel/config";
export type { InstaboxConfig } from "./providers/instabox/config";
export type { BoxdConfig } from "./providers/boxd/config";
export type { OrbleConfig } from "./providers/orble/config";
export type { RuntimeConfig } from "./providers/runtime/config";
export type { BoatConfig } from "./providers/boat/config";
export type { GcpConfig } from "./providers/gcp/config";
export { gcpKeyPlacement } from "./providers/gcp/key";
export type { AmikaHostdConfig } from "./providers/amika-hostd/config";
// The header that carries a host's secret key on its service routes, for
// control-plane code that dials hostd service URLs itself.
export { HOSTD_SERVICE_KEY_HEADER } from "./providers/amika-hostd/provider";
export type { SmolConfig } from "./providers/smol/config";
export type { LumeConfig } from "./providers/lume/config";
export type { SimulateConfig } from "./providers/simulate/config";
// The simulate provider's control surface: a control plane or a test reaches
// the in-memory world the provider runs on to script a scenario.
export {
  getSimulateWorld,
  resetSimulateWorlds,
  SimulateFaultError,
  SimulateNotFoundError,
  SimulateWorld,
  DEFAULT_SIMULATE_RESOURCES,
  type SimulateExecCall,
  type SimulateExecHandler,
  type SimulateOperation,
  type SimulateSnapshot,
  type SimulateStreamChunk,
  type SimulateVm,
  type SimulateVmState,
} from "./providers/simulate/provider";
// Server-only env → config-slice factory (the single provider env-var contract).
export {
  sandboxProviderConfigsFromEnv,
  type SandboxProviderConfigs,
} from "./config-from-env";
export * from "./enums";
export * from "./types";
export * from "./constants";
export * from "./logger";

// Deep helpers consumed by the control plane (the adapter port + fake,
// github-auth script builders).
export {
  execChecked,
  execFailureText,
  type SandboxAdapter,
  type ExecOptions,
  type ExecResult,
} from "./providers/shared/adapter";

// Provisioning seam: the generic mechanics the lifecycle flows drive the
// sandbox through. Exported here so callers can import them from the barrel
// without a reverse (circular) dependency on core internals.
export {
  getWorkspaceDir,
  getRepoDir,
} from "./providers/shared/adapter-helpers";
export { buildLifecycleCommands } from "./providers/shared/lifecycle-commands";
export { EXEC_INPUT_STAGING_ROOT } from "./providers/shared/exec-input";
export { shellQuote } from "./util/shell";
export {
  buildCloneUrl,
  buildGitCheckoutNewBranchCmd,
  buildGitSetPlainRemoteCmd,
  buildRefreshClonedRepoScript,
  checkBranchExistsOnRemote,
} from "./util/git-clone";
export { getRepoNameFromGithubUrl } from "./util/github";
