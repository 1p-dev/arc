#!/usr/bin/env node

console.error(
  [
    "RETIRED: evals/drivers/e2e-meeting-scheduler.mjs built through the raw flow.build RPC and drove a shared live email setup.",
    "Accepted builds now require a server-verified Flowdown compiler job.",
    "There is no dedicated-project replacement for this email campaign yet. Rebuild it under platform-tests/e2e/ using the managed compile pattern in evals/agent/generic-connection-flowdown.test.ts.",
  ].join("\n"),
);
process.exitCode = 2;
