// REFERENCE ARTIFACT (v5) — batch-report (daily support-ticket digest).
//
// The BATCH-PIPELINE shape: on a cron/manual trigger, process a batch of
// items through a Pipeline (no human in the loop), then notify the operator
// with a summary. The companion to approval-request (the human-in-the-loop
// shape) — read approval-request FIRST; this reuses the same conventions:
//
//   artifact.mjs        orchestration: trigger dispatch, Pipeline wiring
//   business-logic.mjs  PURE domain rules (validate, normalise, tally, digest)
//   tickets-api.mjs     external API IO (the only place that fetches)
//   scenarios.test.mjs  behavioural contract (runs in flow_build gate)
//   business-logic.test.mjs  unit tests for the pure rules
//
// Patterns shown:
//   - cron/manual trigger    no inbound human message; the trigger IS the run
//   - resolve a batch        inline on the trigger, or fetch via tickets-api
//   - Pipeline               N tickets × M steps (validate -> classify -> tally)
//   - AgentConversation      per-item LLM classification inside a step
//   - continueOnError        one bad ticket is recorded; the batch carries on
//   - operator digest        notify_human with a derived summary
//   - useState ledger        idempotent: a duplicate wake won't re-notify
//   - loadFlowConfig         every tunable in defaultConfig
//   - dense logging          every stage logs with structured data
//
// Imports are bare specifiers — the compile worker symlinks
// flowdown-runtime into the flow's node_modules. Local files use ./ paths.

import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact } from "flowdown-runtime/helpers";
import { AgentConversation, HumanConversation } from "flowdown-runtime/conversation";
import { Pipeline } from "flowdown-runtime/pipeline";
import { useState } from "flowdown-runtime/state";
import {
  CATEGORIES,
  validateTicket,
  normaliseClassification,
  buildDigest,
} from "./business-logic.mjs";
import { fetchDailyTickets } from "./tickets-api.mjs";

// --- defaultConfig: every operator-tunable knob lives here ---------------

export const defaultConfig = {
  logLevel: "info",
  skills: [],
  reasoningAgentId: "",
  operatorUrgency: "normal",
  ticketsBaseUrl: "https://tickets.example.com/api",
  ticketsBinding: "tickets",
  classifyPromptTemplate: "Classify this support ticket.\n\nSubject: {subject}\n\n{body}",
  digestEmptyNote: "Support ticket digest — {date}\n\nNo tickets to process today.",
  // Email subject for the operator digest (empty or full). Set once on the
  // operator conversation so every notify carries it — never an empty subject.
  digestSubjectTemplate: "Support ticket digest — {date}",
  agentTimeoutMs: 180000,
  continueOnError: true,            // a bad ticket is recorded; batch continues
};

// --- schema (structure stays in code) ------------------------------------

const CLASSIFY_SCHEMA = {
  type: "object", additionalProperties: false, required: ["category", "priority"],
  properties: {
    category: { enum: CATEGORIES },
    priority: { enum: ["low", "normal", "high"] },
  },
};

const fill = (tpl, vals) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k] ?? "") : m));

// --- main: one entry point. The batch trigger is the only reason this flow
// wakes; there is no human-reply resume to dispatch on. ------------------

export async function main(rtOverride) {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  const config = loadFlowConfig(defaultConfig);
  const debug = config.logLevel === "debug";
  const store = useState(rt, "batches");

  await rt.log("info", "batch_report_woke", { reason: rt.reason });
  if (debug) await rt.log("debug", "config_loaded", { agent: config.reasoningAgentId, continueOnError: config.continueOnError });

  try {
    return await handleTrigger(rt, config, store, debug);
  } catch (err) {
    await rt.log("error", "batch_report_failed", { caughtFrom: "main", message: err?.message, stack: err?.stack });
    return rt.result({ ok: false, code: "FLOW_ERROR", reason: err?.message ?? "unknown" });
  }
}

// --- trigger: a cron/manual fire kicked off the batch --------------------

async function handleTrigger(rt, config, store, debug) {
  const dateLabel = resolveDateLabel(rt);
  const batchRef = `BATCH-${dateLabel}`;
  await rt.log("info", "batch_started", { ref: batchRef, date: dateLabel });

  // Idempotency: if this exact batch already ran and notified, don't redo it.
  const led = store.ledger(batchRef);
  if (led.has("digest_sent")) {
    await rt.log("info", "batch_already_done", { ref: batchRef });
    return rt.result({ ok: true, routeKind: "already_done", ref: batchRef });
  }

  // Resolve the batch. Prefer items handed in on the trigger (a manual run);
  // otherwise fetch the day's tickets ourselves.
  const tickets = await resolveTickets(rt, config, dateLabel);
  await rt.log("info", "batch_resolved", { ref: batchRef, count: tickets.length });

  const operator = new HumanConversation(rt, {
    id: "operator",
    target: { kind: "operator" },
    skills: config.skills,
    subject: fill(config.digestSubjectTemplate, { date: dateLabel }),
  });

  // Empty batch: short-circuit with a neutral note. Still notify so the
  // operator knows the job ran and found nothing.
  if (tickets.length === 0) {
    await rt.log("info", "batch_empty", { ref: batchRef });
    await operator.send(fill(config.digestEmptyNote, { date: dateLabel }), { urgency: config.operatorUrgency });
    led.mark("digest_sent", { at: Date.now(), empty: true });
    return rt.result({ ok: true, routeKind: "empty", ref: batchRef, total: 0 });
  }

  // Build the Pipeline. One AgentConversation classifier, reused across
  // items; each item gets a distinct step name so its LLM call is isolated.
  const classifier = new AgentConversation(rt, {
    id: "classifier",
    ...(config.reasoningAgentId ? { agentId: config.reasoningAgentId } : {}),
    skills: config.skills,
  });

  const pipeline = new Pipeline(rt, {
    continueOnError: config.continueOnError,
    steps: [
      {
        name: "validate",
        run: (ticket) => {
          const check = validateTicket(ticket);
          if (!check.valid) throw new Error(`invalid ticket: ${check.errors.join(", ")}`);
          return ticket;
        },
      },
      {
        name: "classify",
        run: async (ticket) => {
          const raw = await classifier.ask(
            `classify:${ticket.id}`,
            fill(config.classifyPromptTemplate, { subject: ticket.subject, body: ticket.body }),
            CLASSIFY_SCHEMA, { timeoutMs: config.agentTimeoutMs },
          );
          const norm = normaliseClassification(raw);
          return { ...ticket, ...norm };
        },
      },
      {
        name: "tally",
        run: (ticket) => {
          // Per-item tally hook: nothing to mutate here, but this is where a
          // flow would record/forward each classified item. The roll-up
          // happens once over summary.results (see buildDigest).
          return ticket;
        },
      },
    ],
  });

  await rt.log("info", "pipeline_running", { ref: batchRef, items: tickets.length, steps: pipeline.steps.length });
  const summary = await pipeline.run(tickets, { ref: batchRef });
  if (debug) await rt.log("debug", "pipeline_summary", { ok: summary.ok, failed: summary.failed });
  await rt.log("info", "pipeline_done", { ref: batchRef, total: summary.total, ok: summary.ok, failed: summary.failed });

  // Persist the batch outcome (history + a durable record).
  const record = {
    ref: batchRef, date: dateLabel,
    total: summary.total, ok: summary.ok, failed: summary.failed,
    errors: summary.errors,
  };
  store.append(record, "batch_processed", { ok: summary.ok, failed: summary.failed });

  // Derive the digest (pure) and notify the operator.
  const digest = buildDigest(summary, dateLabel);
  await rt.log("info", "notifying_operator", { ref: batchRef, ok: summary.ok, failed: summary.failed });
  await operator.send(digest, { urgency: config.operatorUrgency });
  led.mark("digest_sent", { at: Date.now(), ok: summary.ok, failed: summary.failed });
  await rt.log("info", "digest_sent", { ref: batchRef });

  return rt.result({
    ok: true, routeKind: "digest_sent", ref: batchRef,
    total: summary.total, processed: summary.ok, failed: summary.failed,
  });
}

// --- helpers -------------------------------------------------------------

// The trigger may carry the batch inline (manual run) under
// payload.message.items, or just ask the flow to fetch the day's tickets
// (cron run). normaliseInbound is for human messages, not batch triggers,
// so we read the trigger payload directly here.
async function resolveTickets(rt, config, dateLabel) {
  const inline = triggerItems(rt);
  if (Array.isArray(inline)) {
    await rt.log("info", "items_from_trigger", { count: inline.length });
    return inline;
  }
  await rt.log("info", "fetching_tickets", { date: dateLabel, baseUrl: config.ticketsBaseUrl });
  const res = await fetchDailyTickets({
    baseUrl: config.ticketsBaseUrl,
    credentials: rt.credentials,
    binding: config.ticketsBinding,
    date: dateLabel,
    testMode: rt.testMode,
  });
  if (!res.ok) {
    throw new Error(`ticket fetch failed: ${res.error}`);
  }
  return res.tickets;
}

function triggerItems(rt) {
  const payload = rt?.trigger?.payload ?? rt?.input?.payload ?? rt?.input ?? null;
  const message = payload?.message ?? payload ?? null;
  if (message && Array.isArray(message.items)) return message.items;
  return null;
}

function resolveDateLabel(rt) {
  const payload = rt?.trigger?.payload ?? rt?.input?.payload ?? rt?.input ?? null;
  const message = payload?.message ?? payload ?? null;
  const fromTrigger = message?.date;
  if (typeof fromTrigger === "string" && fromTrigger.trim()) return fromTrigger.trim();
  return new Date().toISOString().slice(0, 10);
}

// Run only when executed directly (node artifact.mjs / smoke / production).
// The scenario runner imports { main } — this guard prevents auto-run so the
// runner can drive main(mockRt) itself.
if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);
