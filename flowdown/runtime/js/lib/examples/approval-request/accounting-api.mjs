// REFERENCE: accounting-api.mjs — an external API client.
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
//     call is stubbed with a deterministic fake so scenarios + acceptance
//     smoke never touch the real service
//   - return a typed result the artifact can branch on

import { readFileSync, existsSync } from "node:fs";

const isTestMode = () =>
  process.env.FLOWDOWN_TEST_MODE === "1"
  || process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
  || process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1";

function loadCredentials(envVarName) {
  const path = process.env[envVarName];
  if (!path || !existsSync(path)) {
    throw new Error(`accounting credentials not found via ${envVarName}`);
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Create a reimbursement in the accounting system.
 *
 * @param payload  from buildReimbursementPayload (business-logic.mjs)
 * @param opts.baseUrl        the API base (from config, not hardcoded)
 * @param opts.credsEnvVar    env var naming the credentials file path
 * @param opts.webhookUrl     URL the accounting system should POST to when
 *                            payment settles (we got this from
 *                            rt.webhook.register)
 * @returns { ok, reimbursementId } | { ok:false, error }
 */
export async function createReimbursement(payload, opts = {}) {
  // Test/smoke: never hit the real API. Return a deterministic stub so
  // scenarios assert on shape, and acceptance smoke is a pure dry-run.
  if (isTestMode()) {
    return { ok: true, reimbursementId: `SMOKE-${payload.reference}`, dryRun: true };
  }

  const creds = loadCredentials(opts.credsEnvVar ?? "ACCOUNTING_CREDENTIALS_PATH");
  const res = await fetch(`${opts.baseUrl}/reimbursements`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${creds.apiKey}`,
    },
    body: JSON.stringify({ ...payload, notifyWebhook: opts.webhookUrl }),
  });
  if (!res.ok) {
    return { ok: false, error: `accounting API ${res.status}` };
  }
  const data = await res.json();
  return { ok: true, reimbursementId: data.id };
}
