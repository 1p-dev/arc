#!/usr/bin/env node

console.error(
  [
    "RETIRED: evals/drivers/e2e-conductor-cutover.mjs built through the raw flow.build RPC in a hard-coded live workspace.",
    "Accepted builds now require a server-verified Flowdown compiler job.",
    "A replacement must cover conductor mechanics locally, then use the dedicated project and the managed compile pattern in evals/agent/generic-connection-flowdown.test.ts for any live cutover.",
  ].join("\n"),
);
process.exitCode = 2;
