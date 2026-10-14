// iMessage-family target/account helpers, absorbed into core when the
// mac-only bundled extensions (imessage, bluebubbles) were removed from
// the Player One fork. The channel ids still exist in config/typing; these
// helpers keep outbound target parsing and the plugin-sdk surface working.
export * from "./accounts.js";
export * from "./group-policy.js";
export * from "./target-parsing-helpers.js";
export * from "./targets.js";
