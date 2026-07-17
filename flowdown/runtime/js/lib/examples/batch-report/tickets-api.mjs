// REFERENCE: tickets-api.mjs — an external API client.
//
// Separation: all DIRECT external IO lives here, isolated from both the
// orchestration (artifact.mjs) and the pure rules (business-logic.mjs).
// The broker owns authentication. This client receives only a structured
// credential capability from the Flowdown runtime.
//
// Pattern shown here:
//   - use the approved `tickets` binding through rt.credentials
//   - guard the real network call behind the runtime test mode: in smoke/test the
//     call returns a deterministic neutral batch so scenarios + acceptance
//     smoke never touch the real service
//   - return a typed result the artifact can branch on
//
// Note: the artifact can also receive items inline on the trigger payload
// (a manual run that passes the batch directly). This client is only used
// when the trigger asks the flow to fetch the day's tickets itself.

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
 * @param opts.credentials    Flowdown structured credential client
 * @param opts.binding        approved broker binding name
 * @param opts.date           ISO date string for the day to fetch
 * @returns { ok, tickets } | { ok:false, error }
 */
export async function fetchDailyTickets(opts = {}) {
  // Test/smoke: never hit the real API. Return a deterministic fixture so
  // scenarios assert on shape, and acceptance smoke is a pure dry-run.
  if (opts.testMode) {
    return { ok: true, tickets: SMOKE_TICKETS.map((t) => ({ ...t })), dryRun: true };
  }

  const url = `${opts.baseUrl}/tickets?status=open&date=${encodeURIComponent(opts.date ?? "")}`;
  const res = await opts.credentials.use(opts.binding ?? "tickets", {
    method: "GET",
    url,
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    return { ok: false, error: `tickets API ${res.statusCode}` };
  }
  const data = JSON.parse(res.text);
  return { ok: true, tickets: Array.isArray(data.tickets) ? data.tickets : [] };
}
