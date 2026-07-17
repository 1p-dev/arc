// REFERENCE: accounting-api.mjs — an external API client.
//
// Separation: all DIRECT external IO lives here, isolated from both the
// orchestration (artifact.mjs) and the pure rules (business-logic.mjs).
// The broker owns authentication. This client receives only a structured
// credential capability from the Flowdown runtime.
//
// Pattern shown here:
//   - use the approved `accounting` binding through rt.credentials
//   - guard the real network call behind the runtime test mode: in smoke/test the
//     call is stubbed with a deterministic fake so scenarios + acceptance
//     smoke never touch the real service
//   - return a typed result the artifact can branch on

/**
 * Create a reimbursement in the accounting system.
 *
 * @param payload  from buildReimbursementPayload (business-logic.mjs)
 * @param opts.baseUrl        the API base (from config, not hardcoded)
 * @param opts.credentials    Flowdown structured credential client
 * @param opts.binding        approved broker binding name
 * @param opts.webhookUrl     URL the accounting system should POST to when
 *                            payment settles (we got this from
 *                            rt.webhook.register)
 * @returns { ok, reimbursementId } | { ok:false, error }
 */
export async function createReimbursement(payload, opts = {}) {
  // Test/smoke: never hit the real API. Return a deterministic stub so
  // scenarios assert on shape, and acceptance smoke is a pure dry-run.
  if (opts.testMode) {
    return { ok: true, reimbursementId: `SMOKE-${payload.reference}`, dryRun: true };
  }

  const res = await opts.credentials.use(opts.binding ?? "accounting", {
    method: "POST",
    url: `${opts.baseUrl}/reimbursements`,
    body: { ...payload, notifyWebhook: opts.webhookUrl },
  });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    return { ok: false, error: `accounting API ${res.statusCode}` };
  }
  const data = JSON.parse(res.text);
  return { ok: true, reimbursementId: data.id };
}
