/**
 * Completing a human ask with a reply: decide whether the ask's schema wants a
 * structured parse, ask the registered host for one, and publish `ask.completed`.
 *
 * Split out of `plugin/src/runtime/dispatcher.ts`. It stopped needing the plugin
 * api in the previous series, when the parse went onto a slot; this is what lets
 * the acceptance smoke path reach it from the runtime.
 *
 * A schema "wants a structured parse" when a human answers it in prose that
 * should become fields -- an enum/const-constrained object, or a oneOf/anyOf
 * union of them. Free-text asks are left as raw text so no LLM hop is added
 * where none is needed.
 */
import { appendRuntimeEvent } from "../store/runs.js";
import { getFlowRuntimeAskReplyHost } from "./ask-reply-host.js";
import { publishEvent } from "./event-bus.js";
import { markCompleted as markAskCompleted, runPendingAskCompletedHooks } from "./pending-asks.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Complete an open human ask with a reply and wake its run. This is the ONE place
 * that turns a reply into a resume — used both by the live dispatcher (inbound
 * email/telegram) and by the build-acceptance smoke (scripted reply tape), so the
 * smoke exercises the EXACT same path a real reply takes: schema-parse → mark
 * completed → publish ask.completed (which the dispatcher matches to resume).
 *
 * When the ask declared a decision-like schema (an enum-constrained field, e.g.
 * {outcome: approved|rejected}), the human answers in prose ("yes, go ahead"), so
 * we parse the prose against the ask's own schema and merge the structured fields
 * IN ADDITION to the raw text (never clobbering it) — `replyTo()`/payload.<field>
 * then work, and the agent shape still reads the original words. Best-effort: any
 * parse failure leaves the raw payload untouched.
 */
export async function completeAskWithReply(
  ask: {
    correlationId: string;
    ownerRunId: string;
    ownerStep?: string | null;
    metadata?: unknown;
    schema?: unknown;
  },
  replyText: string,
  basePayload: Record<string, unknown> = {},
  source = "internal:reply",
): Promise<void> {
  const replyPayload: Record<string, unknown> = { text: replyText, ...basePayload };
  const replyChannel = typeof basePayload.channel === "string" ? basePayload.channel.trim().toLowerCase() : "";
  if (replyChannel === "email") {
    try {
      appendRuntimeEvent(
        ask.ownerRunId,
        "email_content_ingested",
        { source: "ask_reply", channel: "email", correlationId: ask.correlationId },
        "runtime",
      );
    } catch {
      // Isolated unit tests may complete an ask without seeding a flow_runs row.
    }
  }
  if (replyText && schemaWantsStructuredParse(ask.schema)) {
    const host = getFlowRuntimeAskReplyHost();
    if (!host) {
      // The schema wanted a structured parse and nothing can do one. Keeping the
      // raw text is the right fallback -- it is what a failed parse already does
      // -- but it must not be silent: a reply landing as raw text reads exactly
      // like a schema that never wanted parsing.
      appendRuntimeEvent(
        ask.ownerRunId,
        "ask_reply_parse_unavailable",
        {
          correlationId: ask.correlationId,
          message: "no flow runtime ask-reply host is registered, so the reply was kept as raw text",
        },
        "runtime",
      );
    } else {
      try {
        const metadata = isPlainObject(ask.metadata) ? ask.metadata : null;
        const metadataStep = typeof metadata?.step === "string" ? metadata.step.trim() : "";
        const ownerStep =
          typeof ask.ownerStep === "string" && ask.ownerStep.trim() ? ask.ownerStep.trim() : metadataStep || null;
        const parsed = await host.parseReplyAgainstSchema({
          ownerRunId: ask.ownerRunId,
          schema: ask.schema,
          replyText,
          ownerStep,
          ...(replyChannel ? { channel: replyChannel } : {}),
        });
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            if (!(k in replyPayload)) {
              replyPayload[k] = v;
            }
          }
          replyPayload.parsed = parsed;
          host.info(
            `[runtime ask-match] parsed reply against ask schema correlationId=${ask.correlationId} keys=${Object.keys(parsed).join(",")}`,
          );
        }
      } catch (err) {
        host.warn(`[runtime ask-match] reply schema-parse failed (using raw): ${(err as Error).message}`);
      }
    }
  }
  const completed = markAskCompleted(ask.correlationId, replyPayload, { deferHooks: true });
  publishEvent({
    type: "ask.completed",
    source,
    correlationId: ask.correlationId,
    payload: replyPayload,
  });
  await runPendingAskCompletedHooks(completed);
}

/**
 * A "decision-like" ask schema is one a human answers in prose that we should turn
 * into structured fields. Two compiler shapes qualify:
 *  - a plain object whose properties include an enum/const-constrained field
 *    (e.g. {outcome: "approved"|"rejected"}); or
 *  - a oneOf/anyOf union of such objects — the discriminated form the compiler
 *    actually emits, e.g. oneOf:[{outcome:{const:"approved"}},
 *    {outcome:{const:"rejected"}, reason}, {outcome:{const:"unclear"}, rawReply}].
 * Free-text asks (no enum/const, no union) are left as raw text so we don't add an
 * LLM hop where none is needed.
 */
function schemaWantsStructuredParse(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") {
    return false;
  }
  const s = schema as Record<string, unknown>;
  const branches = unionBranches(s);
  if (branches.length > 0) {
    return branches.some(objectHasConstrainedField);
  }
  return objectHasConstrainedField(s);
}

/** The object variants of a oneOf/anyOf union (empty array if not a union). */
function unionBranches(s: Record<string, unknown>): Record<string, unknown>[] {
  const u = (Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : []) as unknown[];
  return u.filter((b): b is Record<string, unknown> => !!b && typeof b === "object");
}

/** True if an object schema has at least one enum- or const-constrained property. */
function objectHasConstrainedField(s: Record<string, unknown>): boolean {
  if (s.type !== "object" || !s.properties || typeof s.properties !== "object") {
    return false;
  }
  return Object.values(s.properties as Record<string, unknown>).some((p) => {
    if (!p || typeof p !== "object") {
      return false;
    }
    const pp = p as { enum?: unknown };
    return (Array.isArray(pp.enum) && pp.enum.length > 0) || "const" in p;
  });
}
