import { describe, expect, it } from "vitest";
import { letsSshIn } from "./firewall";

const NET =
  "https://www.googleapis.com/compute/v1/projects/p/global/networks/default";
const rule = (over: Record<string, unknown> = {}) => ({
  name: "r",
  network: NET,
  direction: "INGRESS",
  sourceRanges: ["0.0.0.0/0"],
  allowed: [{ IPProtocol: "tcp", ports: ["22"] }],
  ...over,
});

describe("letsSshIn", () => {
  it("takes Google's default-allow-ssh and Amika's own rule", () => {
    expect(letsSshIn(rule({ name: "default-allow-ssh" }))).toBe(true);
    expect(letsSshIn(rule({ targetTags: ["amika-rig"] }))).toBe(true);
    expect(
      letsSshIn(rule({ allowed: [{ IPProtocol: "tcp", ports: ["20-30"] }] })),
    ).toBe(true);
    expect(letsSshIn(rule({ allowed: [{ IPProtocol: "all" }] }))).toBe(true);
  });

  it("refuses rules that do not let port 22 reach Amika's VMs from anywhere", () => {
    expect(letsSshIn(rule({ disabled: true }))).toBe(false);
    expect(letsSshIn(rule({ direction: "EGRESS" }))).toBe(false);
    expect(letsSshIn(rule({ targetTags: ["web"] }))).toBe(false);
    expect(letsSshIn(rule({ targetServiceAccounts: ["sa@p"] }))).toBe(false);
    expect(letsSshIn(rule({ sourceRanges: ["10.0.0.0/8"] }))).toBe(false);
    expect(
      letsSshIn(rule({ allowed: [{ IPProtocol: "tcp", ports: ["3389"] }] })),
    ).toBe(false);
    expect(letsSshIn(rule({ allowed: undefined }))).toBe(false);
    expect(letsSshIn(rule({ network: NET.replace("default", "other") }))).toBe(
      false,
    );
  });
});
