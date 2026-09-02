#!/usr/bin/env node

console.error(
  [
    "RETIRED: evals/drivers/e2e-agent-instantiate.mjs built through the raw flow.build RPC in a hard-coded live workspace.",
    "Accepted builds now require a server-verified Flowdown compiler job.",
    "A replacement agent-shape test must use the dedicated project and the managed compile pattern in evals/agent/generic-connection-flowdown.test.ts.",
  ].join("\n"),
);
process.exitCode = 2;
