/**
 * Runtime-authored `SessionTarget` builder for fresh ACP harness session starts.
 *
 * Pure helper shared by `AcpSessionManager.initializeSession` so every harness start path
 * (direct chat open, teammate spawn, configured persistent channel binding) builds its target
 * from the runtime's own start resolution rather than caller input.
 */

import { isHarnessId, isMachineSignedInHarness } from "../canon/harnesses/index.js";
import type { HarnessSessionTarget } from "../config/sessions/types.js";
import { createSessionTarget, type SessionTargetValidationResult } from "./session-target.js";

export type HarnessStartComputer = {
  name: string;
  nodeId: string;
  home?: string;
};

export type HarnessStartTargetBuildResult =
  | { kind: "skip" }
  | { kind: "ok"; target: HarnessSessionTarget }
  | { kind: "error"; code: string; error: string };

/**
 * Build the `HarnessSessionTarget` for a fresh ACP harness start.
 *
 * Non-harness ACP agents (not in `HARNESS_IDS`) return `{ kind: "skip" }` so they start
 * unchanged without writing a target. Defined harnesses validate through `createSessionTarget`
 * and return `{ kind: "error" }` if the resolved place or sign-in cannot form a valid target.
 */
export function buildHarnessSessionTargetForStart(params: {
  sessionKey: string;
  harness: string;
  computer?: HarnessStartComputer;
  recordedAt?: number;
}): HarnessStartTargetBuildResult {
  const normalizedHarness = params.harness.trim().toLowerCase();
  if (!isHarnessId(normalizedHarness)) {
    return { kind: "skip" };
  }
  const place = params.computer
    ? ({ kind: "sidekick", name: params.computer.name, nodeId: params.computer.nodeId } as const)
    : ({ kind: "gateway" } as const);
  const signIn = isMachineSignedInHarness(normalizedHarness)
    ? params.computer?.home
      ? { home: params.computer.home }
      : {}
    : undefined;
  const created: SessionTargetValidationResult = createSessionTarget({
    sessionKey: params.sessionKey,
    kind: "harness",
    harness: normalizedHarness,
    place,
    ...(signIn !== undefined ? { signIn } : {}),
    ...(params.recordedAt !== undefined ? { recordedAt: params.recordedAt } : {}),
  });
  if (!created.ok) {
    return { kind: "error", code: created.code, error: created.error };
  }
  if (created.target.kind !== "harness") {
    return { kind: "error", code: "invalid_kind", error: "Expected harness session target." };
  }
  return { kind: "ok", target: created.target };
}
