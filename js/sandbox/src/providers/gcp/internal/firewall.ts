/**
 * The firewall rule that lets Amika reach a VM's SSH port.
 *
 * VMs Amika creates carry the `amika-rig` network tag. The rule allows TCP
 * port 22 from anywhere to that tag only; the SSH server takes only key
 * logins. Create makes the rule when no enabled rule of the network lets
 * port 22 in from anywhere to those VMs already: a project whose `default`
 * network Google made has `default-allow-ssh`, which does, for every VM. A
 * service account that may not create firewall rules (Compute Instance
 * Admin alone may only read them) then needs nothing more. When one is
 * needed and cannot be made, the error says how to make it by hand.
 */
import { z } from "zod";
import {
  GcpApiError,
  isAlreadyExists,
  requestJson,
  runOperation,
  type GcpTarget,
} from "./client";

export const GCP_NETWORK_TAG = "amika-rig";
export const GCP_FIREWALL_RULE = "amika-allow-ssh";
export const GCP_NETWORK = "global/networks/default";

const firewallSchema = z.object({
  name: z.string(),
  network: z.string().optional(),
  direction: z.string().optional(),
  disabled: z.boolean().optional(),
  sourceRanges: z.array(z.string()).optional(),
  sourceTags: z.array(z.string()).optional(),
  targetTags: z.array(z.string()).optional(),
  targetServiceAccounts: z.array(z.string()).optional(),
  allowed: z
    .array(
      z.object({
        IPProtocol: z.string(),
        ports: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});
const firewallListSchema = z.object({
  items: z.array(firewallSchema).optional(),
});

/**
 * Whether `rule` lets TCP port 22 in from anywhere to Amika's VMs: an
 * enabled ingress rule of the network Amika uses, from `0.0.0.0/0`, to every
 * VM or to the `amika-rig` tag. A deny rule (no `allowed`) never counts.
 * Exported for tests.
 */
export function letsSshIn(rule: z.infer<typeof firewallSchema>): boolean {
  if (rule.disabled || (rule.direction ?? "INGRESS") !== "INGRESS") {
    return false;
  }
  if (!rule.network?.endsWith(`/${GCP_NETWORK}`)) return false;
  if (!rule.sourceRanges?.includes("0.0.0.0/0") || rule.sourceTags?.length) {
    return false;
  }
  if (rule.targetServiceAccounts?.length) return false;
  if (rule.targetTags?.length && !rule.targetTags.includes(GCP_NETWORK_TAG)) {
    return false;
  }
  return (rule.allowed ?? []).some(
    (a) =>
      (a.IPProtocol === "tcp" || a.IPProtocol === "all") &&
      (a.ports === undefined || a.ports.some((p) => portRangeHas(p, 22))),
  );
}

/** Whether a rule's port entry ("22", "20-30") holds `port`. */
function portRangeHas(entry: string, port: number): boolean {
  const [low, high = low] = entry.split("-").map(Number);
  return low <= port && port <= high;
}

/** Projects whose rule this process has seen, so create checks once. */
const ensured = new Set<string>();

export async function ensureGcpSshFirewall(target: GcpTarget): Promise<void> {
  const key = `${target.credentials.keyHash}:${target.projectPath}`;
  if (ensured.has(key)) return;
  const rules = await requestJson(
    target,
    firewallListSchema,
    "GET",
    `${target.projectPath}/global/firewalls`,
  );
  if ((rules.items ?? []).some(letsSshIn)) {
    ensured.add(key);
    return;
  }
  try {
    await runOperation(
      target,
      "POST",
      `${target.projectPath}/global/firewalls`,
      {
        json: {
          name: GCP_FIREWALL_RULE,
          description: "Lets Amika reach the SSH port of the VMs it creates",
          network: GCP_NETWORK,
          direction: "INGRESS",
          allowed: [{ IPProtocol: "tcp", ports: ["22"] }],
          sourceRanges: ["0.0.0.0/0"],
          targetTags: [GCP_NETWORK_TAG],
        },
      },
    );
  } catch (error) {
    if (!isAlreadyExists(error)) {
      if (error instanceof GcpApiError && error.status === 403) {
        throw new Error(
          `The GCP service account may not create firewall rules. Create rule ` +
            `"${GCP_FIREWALL_RULE}" in the default network yourself: allow ` +
            `tcp:22 to target tag "${GCP_NETWORK_TAG}". (${error.message})`,
        );
      }
      throw error;
    }
  }
  ensured.add(key);
}
