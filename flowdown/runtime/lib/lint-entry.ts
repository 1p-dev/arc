// Bundle entrypoint for the local `flowdown lint` CLI command.
//
// The flowdown CLI ships as a single .mjs file. Originally `flowdown lint`
// wrapped the `flowdown.lint` runtime RPC, which required
// FLOWDOWN_RUNTIME_ENDPOINT / PLAYER_ONE_GATEWAY_URL to be set. That env is
// present inside a running artifact, but NOT inside the agent's `exec`
// tool or a plain dev shell — so an authoring agent couldn't lint a flow
// it had just written.
//
// Lint is a pure static check on a FLOW.md file: parser + pass1 + format,
// no runtime state, no network. We bundle that subset of the TS lib into
// a single sibling JS module and have the CLI import it directly. The
// runtime RPC handler (plugin/src/tools/flowdown-lint.ts) keeps using the
// same TS sources, so there's still one canonical implementation.

export { parseFlow } from "../../../runtime/src/flowdown/lib/parser.js";
export { runPass1 } from "../../../runtime/src/flowdown/lib/pass1.js";
export { formatJSON } from "../../../runtime/src/flowdown/lib/format.js";
