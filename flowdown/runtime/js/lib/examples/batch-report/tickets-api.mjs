// REFERENCE: tickets-api.mjs — an external API client.
//
// Separation: all DIRECT external IO lives here, isolated from both the
// orchestration (artifact.mjs) and the pure rules (business-logic.mjs).
// This is the ONE place that does raw `fetch`, so it is the ONE place that
// needs a test-mode guard.
//
// Pattern shown here:
//   - read credentials from the workspace credentials file by env-var path
//     (NEVER inline secrets, NEVER read them from bindings.json)
//   - guard the real network call behind isTestMode(): in smoke/test the
//     call returns a deterministic neutral batch so scenarios + acceptance
//     smoke never touch the real service
//   - return a typed result the artifact can branch on
//
// Note: the artifact can also receive items inline on the trigger payload
// (a manual run that passes the batch directly). This client is only used
// when the trigger asks the flow to fetch the day's tickets itself.

import { readFileSync, existsSync } from "node:fs";

const isTestMode = () =>
  process.env.FLOWDOWN_TEST_MODE === "1"
  || process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
  || process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";

function loadCredentials(envVarName) {
  const path = process.env[envVarName];
  if (!path || !existsSync(path)) {
    throw new Error(`tickets credentials not found via ${envVarName}`);
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

// A small deterministic fixture so smoke/test runs have a real batch to
// process without hitting the network. Neutral data only.
const SMOKE_TICKETS = [
  { id: "TCK-1001", subject: "Charged twice this month", body: "I see two charges on my acme invoice." },
  { id: "TCK-1002", subject: "Export button does nothing", body: "Clicking export on the dashboard has no effect." },
  { id: "TCK-1003", subject: "How do I add a teammate?", body: "Where do I invite another user to the workspace?" },
];

/**
 * Fetch the day's open support tickets.
 *
 * @param opts.baseUrl        the API base (from config, not hardcoded)
 * @param opts.credsEnvVar    env var naming the credentials file path
 * @param opts.date           ISO date string for the day to fetch
 * @returns { ok, tickets } | { ok:false, error }
 */
export async function fetchDailyTickets(opts = {}) {
  // Test/smoke: never hit the real API. Return a deterministic fixture so
  // scenarios assert on shape, and acceptance smoke is a pure dry-run.
  if (isTestMode()) {
    return { ok: true, tickets: SMOKE_TICKETS.map((t) => ({ ...t })), dryRun: true };
  }

  const creds = loadCredentials(opts.credsEnvVar ?? "TICKETS_CREDENTIALS_PATH");
  const url = `${opts.baseUrl}/tickets?status=open&date=${encodeURIComponent(opts.date ?? "")}`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${creds.apiKey}`,
    },
  });
  if (!res.ok) {
    return { ok: false, error: `tickets API ${res.status}` };
  }
  const data = await res.json();
  return { ok: true, tickets: Array.isArray(data.tickets) ? data.tickets : [] };
}
