/**
 * What telephony does when the gateway starts. The rows persist, the process
 * state does not: re-arm each line's webhook callback, subscribe the durable
 * call rows to the registry's exits, register the operator's hang-up method,
 * and bring the calls table and the in-memory registry back into agreement.
 *
 * A call whose last turn is inside the idle lease is rehydrated into the
 * registry (the provider's next turn finds its chat); one older than that is
 * ended through the normal exit with the ended entry written, so a restart
 * never leaves a chat in voice mode for a call that is over (operator
 * decision, 2026-09-03).
 */
import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { buildAgentMainSessionKey } from "../../routing/session-key.js";
import {
  armVoiceSessionPreparationLease,
  getVoiceSession,
  recordVoiceCallEnded,
  startVoiceSession,
  type VoiceSessionRecord,
} from "../sessions.js";
import { TELEPHONY_TRANSPORT } from "./entries.js";
import { installTelephonyExits } from "./exit.js";
import { registerPhoneLineGatewayMethods } from "./gateway-methods.js";
import {
  endCallRecord,
  getPhoneLine,
  listOpenCalls,
  listPhoneLines,
  needsReregistration,
  type PhoneCallRecord,
} from "./line-store.js";
import { installPhoneLineWebhooks, PHONE_CALL_IDLE_LEASE_MS } from "./lines.js";
import { maybeSendMissingPinUpgradeNotice } from "./owner-pin.js";
import { matchOperatorNumber } from "./request.js";

const log = createSubsystemLogger("phone-lines");

export type TelephonyBootDeps = {
  now: () => number;
  listOpenCalls: typeof listOpenCalls;
  getPhoneLine: typeof getPhoneLine;
  getVoiceSession: typeof getVoiceSession;
  startVoiceSession: typeof startVoiceSession;
  armVoiceSessionPreparationLease: typeof armVoiceSessionPreparationLease;
  recordVoiceCallEnded: typeof recordVoiceCallEnded;
  endCallRecord: typeof endCallRecord;
};

const DEFAULT_DEPS: TelephonyBootDeps = {
  now: () => Date.now(),
  listOpenCalls,
  getPhoneLine,
  getVoiceSession,
  startVoiceSession,
  armVoiceSessionPreparationLease,
  recordVoiceCallEnded,
  endCallRecord,
};

/** A registry-shaped record for a row whose process state is gone, so the ended marker can be written. */
function sessionFromRow(row: PhoneCallRecord, agentId: string, provider: string): VoiceSessionRecord {
  const now = new Date().toISOString();
  return {
    agentId,
    callId: row.providerCallId ?? row.callToken ?? row.id,
    instanceId: randomUUID(),
    sessionKey: row.sessionKey,
    transport: row.transport,
    startedAt: new Date(row.startedAt).toISOString(),
    updatedAt: now,
    metadata: {
      lineId: row.lineId,
      direction: row.direction,
      ...(row.from ? { from: row.from } : {}),
      ...(row.to ? { to: row.to } : {}),
      provider,
    },
  };
}

export type TelephonyRehydration = { rehydrated: string[]; ended: string[] };

/**
 * Open call rows against the registry. Recent and connected: back into the
 * registry with the lease armed. Anything else: ended as stale, the ended
 * entry written, the row closed.
 */
export function rehydrateTelephonyCalls(deps: Partial<TelephonyBootDeps> = {}): TelephonyRehydration {
  const resolved: TelephonyBootDeps = { ...DEFAULT_DEPS, ...deps };
  const result: TelephonyRehydration = { rehydrated: [], ended: [] };
  const now = resolved.now();
  for (const row of resolved.listOpenCalls()) {
    const line = resolved.getPhoneLine(row.lineId);
    const agentId = line?.agentId ?? "main";
    const provider = line?.provider ?? "unknown";
    const recent = now - row.lastTurnAt <= PHONE_CALL_IDLE_LEASE_MS;
    const alreadyLive = row.providerCallId ? resolved.getVoiceSession({ callId: row.providerCallId }) : undefined;
    if (recent && row.providerCallId && line && !alreadyLive) {
      // Rehydration always drops `ownerAuthority` (fails closed after restart, D-1213).
      // Mark an operator-number call PIN-eligible so the caller can re-confirm.
      const matchedOperator =
        row.direction === "inbound"
          ? matchOperatorNumber(row.from, line.operatorNumbers)
          : matchOperatorNumber(row.to, line.operatorNumbers);
      const mainSessionKey = buildAgentMainSessionKey({ agentId });
      const holdingTargetSessionKey =
        row.direction === "inbound" && matchedOperator !== undefined && row.sessionKey !== mainSessionKey
          ? mainSessionKey
          : undefined;
      const session = resolved.startVoiceSession({
        agentId,
        sessionKey: row.sessionKey,
        callId: row.providerCallId,
        transport: TELEPHONY_TRANSPORT,
        metadata: {
          lineId: row.lineId,
          direction: row.direction,
          ...(row.from ? { from: row.from } : {}),
          ...(row.to ? { to: row.to } : {}),
          provider,
          ...(matchedOperator !== undefined ? { ownerNumber: true } : {}),
          ...(holdingTargetSessionKey ? { holdingTargetSessionKey } : {}),
        },
      });
      // What is left of the lease, not a fresh one: the call has been idle since its last turn.
      resolved.armVoiceSessionPreparationLease(
        session,
        Math.max(1_000, PHONE_CALL_IDLE_LEASE_MS - (now - row.lastTurnAt)),
      );
      result.rehydrated.push(row.providerCallId);
      continue;
    }
    if (alreadyLive) {
      continue;
    }
    resolved.endCallRecord({ id: row.id }, "stale-at-boot", now);
    if (row.providerCallId) {
      // The chat saw the call start; it must see it end.
      resolved.recordVoiceCallEnded(sessionFromRow(row, agentId, provider), { outcome: "stale-at-boot" });
    }
    result.ended.push(row.providerCallId ?? row.callToken ?? row.id);
  }
  if (result.rehydrated.length > 0 || result.ended.length > 0) {
    log.info(
      `phone lines: ${result.rehydrated.length} call(s) rehydrated, ${result.ended.length} ended as stale at boot`,
    );
  }
  return result;
}

/** Everything telephony re-arms at boot. Called once from player-one-registrations/install.ts. */
export function installTelephonyAtBoot(api: PlayerOnePluginApi): void {
  // A row from before the secrets moved to the vault is refused, not
  // migrated: its webhook secret was shown in plain text, so a copy exists
  // wherever that receipt went, and moving a leaked value into the vault
  // would only make it look secret again.
  const legacy = listPhoneLines().filter(needsReregistration);
  if (legacy.length > 0) {
    log.warn(
      `phone lines needing re-registration (secrets predate the vault): ${legacy.map((line) => line.lineId).join(", ")}`,
    );
  }
  installPhoneLineWebhooks();
  installTelephonyExits();
  registerPhoneLineGatewayMethods(api);
  rehydrateTelephonyCalls();
  void maybeSendMissingPinUpgradeNotice().catch((error: unknown) => {
    log.warn(`phone PIN upgrade notice check failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}
