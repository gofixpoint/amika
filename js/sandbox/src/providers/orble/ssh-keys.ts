/**
 * The Orble account's SSH keys, for a control plane that registers a
 * customer's key when an account is connected. Create registers a
 * placeholder by itself when an account has none (`./internal/ssh-keys`).
 */
export {
  addOrbleSshKey,
  deleteOrbleSshKey,
  ORBLE_PLACEHOLDER_KEY_NAME,
  type OrbleSshKey,
} from "./internal/ssh-keys";
export { OrbleApiError } from "./internal/client";
export type { OrbleConfig } from "./config";
