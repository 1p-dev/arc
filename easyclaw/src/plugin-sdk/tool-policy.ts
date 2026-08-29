// Public plugin-SDK surface for the tool policy resolver and its data.
//
// TEMPORARY migration seam (plugin-to-gateway chunk 07 stage one). The
// decision logic and the policy data -- group definitions, per-role rollups,
// tool categories, hard exclusions, the visibility resolver -- live in
// `src/agents/tools/policy/` (one owner). The plugin's `tools-visibility.ts`,
// `tools/tools-load.ts` and the group-data importers left in chunks 05 and 13
// import them from here. This seam stays PURE (data and pure functions, so the
// plugin harness resolves it at the real module); the reader, the classifier,
// the loop tracker and the loader, which all touch IO or process state, are
// `easy/plugin-sdk/easy-tool-visibility`. Deleted with its last consumer.
// Import as `easy/plugin-sdk/tool-policy`.

export * from "../agents/tools/policy/agent-tool-groups.js";
export * from "../agents/tools/policy/agent-groups-access.js";
export * from "../agents/tools/policy/agent-groups.js";
export * from "../agents/tools/policy/tool-hard-exclusions.js";
export * from "../agents/tools/policy/visibility.js";
export * from "../agents/tools/policy/turn-allow-list.js";
export * from "../agents/tools/policy/owner-only.js";
