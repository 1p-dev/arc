import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  isMachineSignInAccountRow,
  isVirtualAccountProfileId,
  MACHINE_SIGN_IN_STATUSES,
  machineSignInUsage,
  machineUsageGroups,
  parseMachineSignInRow,
} from "@/lib/machineSignIn";

/**
 * A sign-in held on a computer (plan A-1126-42): its provider id and its
 * statuses are runtime canon facts (`runtime/src/canon/machine-sign-in.ts`).
 * The UI cannot import the canon, so it keeps copies; this pins them to the
 * runtime's source. The rest pins how the page reads the row and its usage.
 */
describe("the UI's machine sign-in facts, anchored to the runtime canon", () => {
  const path = resolve(process.cwd(), "..", "runtime/src/canon/machine-sign-in.ts");

  it("names the canon's provider and lists exactly its statuses", () => {
    expect(existsSync(path), "runtime/src/canon/machine-sign-in.ts has moved: re-point this anchor").toBe(true);
    const source = readFileSync(path, "utf8");
    expect(source).toContain(`export const GOOGLE_ANTIGRAVITY_PROVIDER = "${GOOGLE_ANTIGRAVITY_PROVIDER}";`);
    const declared = source.match(/export const MACHINE_SIGN_IN_STATUSES = \[([^\]]*)\] as const;/);
    expect(declared, "the canon no longer declares MACHINE_SIGN_IN_STATUSES as a literal list").not.toBeNull();
    const canon = [...declared![1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect([...MACHINE_SIGN_IN_STATUSES].sort()).toEqual(canon.sort());
  });
});

describe("reading a machine sign-in row", () => {
  it("keeps a well-formed row and marks the address unchecked only when there is one", () => {
    expect(parseMachineSignInRow({ nodeId: "n1", status: "expired", statusAt: 5, emailUnchecked: true })).toEqual({
      nodeId: "n1",
      status: "expired",
      statusAt: 5,
    });
    expect(parseMachineSignInRow({ nodeId: "n1", status: "signed-in", statusAt: 5, email: "a@example.com", emailUnchecked: true })).toMatchObject({
      email: "a@example.com",
      emailUnchecked: true,
    });
    expect(
      parseMachineSignInRow({
        nodeId: "n1",
        status: "signed-in",
        statusAt: 5,
        plan: "Antigravity Starter Quota",
        planAt: 1796940468746,
      }),
    ).toMatchObject({
      plan: "Antigravity Starter Quota",
      planAt: 1796940468746,
    });
  });

  it("drops a row with no computer or a status this build cannot name", () => {
    expect(parseMachineSignInRow({ status: "signed-in" })).toBeUndefined();
    expect(parseMachineSignInRow({ nodeId: "n1", status: "paused" })).toBeUndefined();
    expect(parseMachineSignInRow("signed-in")).toBeUndefined();
  });

  it("groups the usage windows by their group and names a 5h span in words", () => {
    const groups = machineUsageGroups([
      { label: "Gemini Models · Week", usedPercent: 1 },
      { label: "Claude and GPT models · 5h", usedPercent: 65 },
      { label: "Claude and GPT models · Week", usedPercent: 38 },
    ]);
    expect(groups.map((group) => [group.title, group.windows.map((window) => window.span)])).toEqual([
      ["Gemini Models", ["Week"]],
      ["Claude and GPT models", ["5 hours", "Week"]],
    ]);
  });

  it("matches the usage entry by profile id first, else by the computer of an entry with none", () => {
    const byNode = { provider: "antigravity", displayName: "", windows: [], signIn: { harness: "antigravity", nodeId: "n1", computerName: "c", agentIds: [] } };
    const byId = { ...byNode, profileId: "google-antigravity:n1", signIn: { ...byNode.signIn, nodeId: "n2" } };
    expect(machineSignInUsage([byNode], { profileId: "google-antigravity:n1", nodeId: "n1" })).toBe(byNode);
    expect(machineSignInUsage([byNode, byId], { profileId: "google-antigravity:n1", nodeId: "n1" })).toBe(byId);
    expect(machineSignInUsage([byNode], { profileId: "google-antigravity:n9", nodeId: "n9" })).toBeUndefined();
    expect(machineSignInUsage([byNode], { profileId: "google-antigravity:via:cliproxy:a8", nodeId: "n1" })).toBeUndefined();
  });

  it("gates machine-only rows on row.machineSignIn rather than provider === google-antigravity and detects :via: ids", () => {
    expect(isMachineSignInAccountRow({ machineSignIn: { nodeId: "n1", status: "signed-in", statusAt: 1 } })).toBe(true);
    expect(isMachineSignInAccountRow({ machineSignIn: undefined })).toBe(false);
    expect(isMachineSignInAccountRow(undefined)).toBe(false);
    expect(isVirtualAccountProfileId("google-antigravity:via:cliproxy:a8")).toBe(true);
    expect(isVirtualAccountProfileId("anthropic:via:cliproxy:a1")).toBe(true);
    expect(isVirtualAccountProfileId("google-antigravity:n1")).toBe(false);
  });
});
