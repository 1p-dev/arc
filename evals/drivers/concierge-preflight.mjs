#!/usr/bin/env node
// Preflight for the concierge harnesses: refuse to run (and re-spam real inboxes)
// unless every email-firing trigger is disabled, and confirm the concierge
// artifact is deployed. Config from platform-tests/.env.test. Run: node evals/drivers/concierge-preflight.mjs
import { openContext, closeContext, log } from "./concierge-helpers.mjs";

const ctx = await openContext();
try {
  // 1. Active email triggers (must be zero before we send test replies).
  const subs = (await ctx.client.request("flowdown.triggers.list", {}))?.subscriptions ?? [];
  const email = subs.filter((s) => (s.declaration?.channel ?? s.channel) === "email");
  const activeEmail = email.filter((s) => (s.state ?? "active") === "active");
  console.log(`email triggers: ${email.length} total, ${activeEmail.length} ACTIVE`);
  for (const s of activeEmail) console.log(`  ACTIVE: ${s.flowName} (${s.id ?? s.subscriptionId})`);

  // 2. Concierge artifact deployed?
  const art = await ctx.ssh.exec(`for f in ~/.openclaw/workspaces/*/flows/concierge/artifact.mjs; do echo "$f ($(grep -c injectIntoSession "$f") inject refs)"; done 2>/dev/null || true`);
  console.log("concierge artifact:\n" + (art.trim() || "(not found)"));

  console.log(`\nSAFE TO RUN: ${activeEmail.length === 0 ? "YES" : "NO — disable the active email triggers first"}`);
} catch (e) {
  console.error("preflight error:", e.message);
} finally {
  await closeContext(ctx);
}
