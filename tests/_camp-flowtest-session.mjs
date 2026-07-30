#!/usr/bin/env node

console.error(
  [
    "RETIRED: tests/_camp-flowtest-session.mjs used the raw flow.build RPC and a hard-coded live workspace.",
    "Accepted builds now require a server-verified Flowdown compiler job.",
    "Use tests/agent/generic-connection-flowdown.test.ts as the dedicated-project managed-compile pattern, then add a flow-test agent case under tests/agent/.",
  ].join("\n"),
);
process.exitCode = 2;
