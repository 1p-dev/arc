// System transcript entry boundary for plugins that need to record typed
// in-line system events (errors, notices) on a session without importing src
// internals. The writer appends through SessionManager (parentId chain kept
// intact) and applies the central forwarding policy; see
// src/sessions/system-entry.ts for the type taxonomy and policy.

export {
  appendSystemEntry,
  appendSystemEntryInSessionLane,
  type AppendSystemEntryParams,
  type AppendSystemEntryResult,
} from "../gateway/system-entry.js";
export {
  SYSTEM_ENTRY_TYPE_VALUES,
  SYSTEM_SEVERITY_VALUES,
  systemForwardingPolicy,
  type InputSystemEntry,
  type SystemEntryMeta,
  type SystemEntryType,
  type SystemSeverity,
} from "../sessions/system-entry.js";
