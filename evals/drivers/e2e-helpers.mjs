// Shared helpers for the live flow E2E harnesses.
//
// Each harness fires a real trigger at a deployed flow and inspects the run it
// starts. Nothing workspace-specific is baked in: channel accounts come from the
// environment, and trigger ids are resolved by flow name at runtime -- so the
// harnesses survive recompiles (which mint fresh trigger ids) and carry no
// operator details.
//
// Needs a populated platform-tests/.env.test (see .env.test.example) and a runtime with
// the flows built. Run one harness with:  node platform-tests/e2e-<name>.mjs

import { config as dotenvConfig } from "dotenv";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: resolve(__dirname, ".env.test") });

// Channel accounts the target workspace binds its flows to. Override per
// deployment in .env.test; the defaults just keep the code readable.
export const EMAIL_ACCOUNT = process.env.TEST_EMAIL_ACCOUNT ?? "default";
export const TELEGRAM_ACCOUNT = process.env.TEST_TELEGRAM_ACCOUNT ?? "main";
// The inbox address + tester identities come from .env.test (gitignored); never
// hardcode real addresses in a test. alias("tom") => local+tom@domain.
export const EMAIL_ADDRESS = process.env.TEST_EMAIL_ADDRESS ?? "you@example.com";
// Resolve one of the five test users (op + alice/bob/lena/tom) from .env.test via
// TEST_EMAIL_<NAME>. Required: throws if unset. Tests just combine these users.
export function alias(name) {
  const key = `TEST_EMAIL_${String(name).toUpperCase()}`;
  const v = process.env[key];
  if (!v || !v.trim()) {
    throw new Error(`Missing ${key} in platform-tests/.env.test — the test users are op, alice, bob, lena, tom (see .env.test.example).`);
  }
  return v.trim();
}

export const log = (m, d) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`, d ?? "");

export async function pollUntil(ms, fn, label, intervalMs = 2500) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < ms) {
    try { last = await fn(); if (last != null) return last; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const why = last instanceof Error ? ` (last error: ${last.message})` : "";
  throw new Error(`timed out waiting for ${label}${why}`);
}

export async function openContext() {
  const { createTestContext } = await import("player-one-test");
  return createTestContext({ connectSsh: true });
}

export async function closeContext(ctx) {
  const { teardownTestContext } = await import("player-one-test");
  await teardownTestContext(ctx);
}

// Resolve a live trigger id by flow name (+ optional channel / eventType)
// instead of hardcoding a workspace-specific id that changes on every recompile.
export async function resolveTriggerId(client, flowName, { channel, eventType } = {}) {
  const res = await client.request("flowdown.triggers.list", {});
  const subs = res?.subscriptions ?? [];
  const matches = subs.filter((s) => {
    if (s.flowName !== flowName) return false;
    const d = s.declaration ?? s;
    if (channel && (d.channel ?? s.channel) !== channel) return false;
    if (eventType && (d.eventType ?? s.eventType) !== eventType) return false;
    return true;
  });
  if (matches.length === 0) {
    throw new Error(`no trigger registered for flow '${flowName}'${channel ? ` (channel=${channel})` : ""} -- is it built?`);
  }
  const pick = matches.find((s) => (s.state ?? "active") === "active") ?? matches[0];
  const id = pick.id ?? pick.subscriptionId;
  if (!id) throw new Error(`trigger for '${flowName}' has no id`);
  return id;
}

export async function testFire(ctx, triggerId, message) {
  return ctx.client.request("flowdown.triggers.testFire", { id: triggerId, message });
}

// Wait for the run a trigger started (by flow name, started at/after startIso).
export async function waitForRun(ctx, flowName, startIso, ms = 60_000) {
  return pollUntil(ms, async () => {
    const rows = await ctx.ssh.queryDb(
      `SELECT id, status, terminalReason FROM flow_runs WHERE flowName='${flowName}' AND startedAt >= '${startIso}' ORDER BY startedAt DESC LIMIT 1`,
    );
    return rows[0] ?? null;
  }, `${flowName} run to appear`);
}

// Wait for a run to reach one of the given statuses.
export async function waitForStatus(ctx, runId, statuses, ms = 150_000) {
  return pollUntil(ms, async () => {
    const rows = await ctx.ssh.queryDb(`SELECT id, status, terminalReason FROM flow_runs WHERE id='${runId}'`);
    const r = rows[0];
    return r && statuses.includes(String(r.status)) ? r : null;
  }, `run ${runId} to reach ${statuses.join("/")}`);
}

export async function runEvents(ctx, runId, n = 160) {
  return ctx.ssh.queryDb(`SELECT kind, substr(payload,1,${n}) p FROM flow_events WHERE runId='${runId}' ORDER BY rowid`);
}

// Events across every run a flow started since startIso (for flows whose work
// spans a trigger run plus one or more resume runs, e.g. the race shape).
export async function flowEventsSince(ctx, flowName, startIso, n = 160) {
  return ctx.ssh.queryDb(
    `SELECT e.kind, substr(e.payload,1,${n}) p FROM flow_events e JOIN flow_runs r ON e.runId=r.id WHERE r.flowName='${flowName}' AND r.startedAt >= '${startIso}' ORDER BY e.rowid`,
  );
}

export async function runAsks(ctx, runId) {
  return ctx.ssh
    .queryDb(`SELECT correlationId, kind, status FROM pending_asks WHERE ownerRunId='${runId}'`)
    .catch(() => []);
}

export function printEvents(events, label = "events") {
  console.log(`\n--- ${label} ---`);
  for (const e of events) console.log(`  ${e.kind}: ${e.p ?? ""}`);
}

export function banner(title) {
  console.log("─".repeat(72));
  console.log(title);
  console.log("─".repeat(72));
}
