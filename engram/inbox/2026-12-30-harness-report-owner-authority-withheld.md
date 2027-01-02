# Harness session report door and `ownerAuthorityWithheld` (30 Dec 2026)

When a coding harness turn carries `ownerAuthorityWithheld: true`, `turnProvenanceStamp` (`runtime/src/sessions/message-origin.ts`) copies the mark onto `sendHarnessSessionReport` (`runtime/src/gateway/server-methods/chat-send-harness.ts`) so the report arrives with the mark intact.

## Door allowlist tie

- `HARNESS_REPORT_FIELDS` in `runtime/src/gateway/session-input-runtime.ts` includes every field `turnProvenanceStamp` can emit (`origin`, `scheduledJobs`, `scheduledJobMakers`, `ownerAuthorityWithheld`), scoped strictly to `principal === "mcp" && isAcpHarnessSessionPeerId(peerId)` so `a2a`, `share`, and API-key harness (`mcp:ak_...`) doors refuse all four fields.
- `runtime/src/gateway/client-provenance-doors.test.ts` pins `ReturnType<typeof turnProvenanceStamp>` with `satisfies` and passes real `turnProvenanceStamp(...)` output through `assertAttributedPeerInput` so adding a new stamped field fails type-check and test until the door allowlist is updated.

## Delivery and steering

- A new turn started by a marked report preserves `ownerAuthorityWithheld: true` through the durable session-input queue, `InputProvenanceSchema`, `normalizeInputProvenance`, `agent` RPC, and `readTurnOrigin`.
- In `runtime/src/acp/harness-steer.ts` (`gateHarnessSteer`), a harness session report (`remote_peer` with `isHarnessSessionPeerId`) carrying `ownerAuthorityWithheld: true` takes its own turn (`origin-differs`) when the running harness turn lacks the mark, and joins a running turn that also carries it. Plain reports, teammate messages, and system notices (including lock grants) are unchanged.
