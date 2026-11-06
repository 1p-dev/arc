// Agent tool: flow_response — the authenticated report-back into a run.
//
// v6 run identity (see private-repo/1p/plans/flowdown-v6/sections/02-platform.md → Run identity): every
// run has a short, human-quotable `code` (e.g. FL2483) and a private `key`. A
// party the flow delegated to — a recipient session, a one-shot webhook target,
// a sub-agent — reports its result back into the run with this tool, quoting the
// `code` to say WHICH run and presenting the `key` to prove it is allowed to.
//
// Security split (load-bearing): the `code` is a reference only — quoting it
// authorises nothing; the `key` is the secret that authorises the completion.
// The key never rides in a human channel, so a code seen in an email cannot be
// used to drive a run.
//
// Mechanism: this is the same completion an inbound reply performs (markCompleted
// + publish ask.completed → the dispatcher resumes the awaiting run), just
// triggered by an authenticated tool call instead of a channel message.

import { timingSafeEqual } from "node:crypto";
import { publishEvent } from "../../../flowdown/runtime/event-bus.js";
import { listAsks, markCompleted } from "../../../flowdown/runtime/pending-asks.js";
import { getRunByCode, getRunKey } from "../../../flowdown/store/runs.js";

type ToolResult = { status: "ok"; [k: string]: unknown } | { status: "error"; error: string; message: string };

function ok(data: Record<string, unknown> = {}): ToolResult {
  return { status: "ok", ...data };
}
function err(code: string, message: string): ToolResult {
  return { status: "error", error: code, message };
}

/** Constant-time string compare that never throws on length mismatch. */
function secretsMatch(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export function createFlowResponseTool() {
  return {
    name: "flow_response",
    label: "Respond to Flow Run",
    description:
      "Report a result back INTO a flow run you were delegated work by, authenticating with the run's " +
      "private key. Use when a flow reached out to you (or to a session/webhook target) and you have the " +
      "answer it is awaiting. Pass the run `code` (the short FL#### reference the flow quoted) and the run " +
      "`key` (the secret it gave you — never share it). The matching open ask on that run is completed and " +
      "the run resumes. Works for a run of ANY shape. Quoting the code alone does nothing — the key is the " +
      "authorisation.",
    parameters: {
      type: "object",
      required: ["code", "key", "result"],
      properties: {
        code: { type: "string", description: "The run's short reference code, e.g. 'FL2483'." },
        key: {
          type: "string",
          description: "The run's private key (the secret the flow gave you). Authorises the completion.",
        },
        result: { description: "The response payload to deliver to the awaiting run (object or value)." },
        correlationId: {
          type: "string",
          description:
            "Optional: which open ask to complete, when the run is awaiting more than one. Defaults to the most recent open ask.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      const code = typeof params.code === "string" ? params.code.trim() : "";
      const key = typeof params.key === "string" ? params.key.trim() : "";
      if (!code) {
        return err("missing_field", "code is required (the run's FL#### reference)");
      }
      if (!key) {
        return err("missing_field", "key is required (the run's private key)");
      }

      const run = getRunByCode(code);
      if (!run) {
        return err("unknown_code", `No run found for code '${code}'.`);
      }

      const expected = getRunKey(run.id);
      // Uniform rejection: a missing key (legacy run) and a wrong key both fail
      // the same way, so the tool never reveals which runs have keys.
      if (!expected || !secretsMatch(key, expected)) {
        return err("unauthorized", `The key does not authorise run '${code}'.`);
      }

      // Find the ask this run is awaiting. If a correlationId was named, honour
      // it; otherwise complete the most recent non-terminal ask. (listAsks takes
      // a single status; a run can have asks in open/in_conversation/thinking,
      // so fetch all for the run and drop the terminal ones.)
      const terminal = new Set(["completed", "timed_out", "cancelled", "failed"]);
      const open = listAsks({ ownerRunId: run.id }).filter((a) => !terminal.has(a.status));
      const wantedId =
        typeof params.correlationId === "string" && params.correlationId.trim() ? params.correlationId.trim() : null;
      const ask = wantedId ? (open.find((a) => a.correlationId === wantedId) ?? null) : (open[0] ?? null);
      if (!ask) {
        return err(
          "no_open_ask",
          wantedId
            ? `Run '${code}' has no open ask with correlationId '${wantedId}'.`
            : `Run '${code}' has no open ask awaiting a response.`,
        );
      }

      const resultPayload: Record<string, unknown> = {
        text: typeof params.result === "string" ? params.result : undefined,
        result: params.result ?? null,
        via: "flow_response",
        receivedAt: new Date().toISOString(),
      };

      markCompleted(ask.correlationId, resultPayload);
      // Same event an inbound reply publishes — the dispatcher matches the run's
      // correlation wait and resumes it.
      publishEvent({
        type: "ask.completed",
        source: "tool:flow_response",
        correlationId: ask.correlationId,
        payload: resultPayload,
      });

      return ok({ runId: run.id, code, correlationId: ask.correlationId });
    },
  };
}
