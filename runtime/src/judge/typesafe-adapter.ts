import { isBillingErrorMessage } from "../agents/pi-embedded-helpers/failover-matches.js";
import type { JudgementAnswer } from "../canon/judgement-contract.js";
import { fetchDecisions } from "./decisions-fetch.js";
import { decisionsUrl } from "./decisions-url.js";
import {
  JudgementError,
  withoutKey,
  type JudgementAdapter,
  type JudgementAdapterResponse,
  type JudgementWireSpec,
} from "./types.js";

/**
 * TypeSafe's envelope on the wire (catalogue `judgementApi: "typesafe-decisions"`). The
 * ONLY place its field names and error shapes appear; everything above speaks
 * the judgement contract.
 *
 * Verified against TypeSafe's live API on 2026-09-17 (private-repo/1p/plans/typesafe/):
 *   POST {base}/systemone  { model, state, questions } -> { model, answers, usage }
 *   the contract's question shapes ARE TypeSafe's, so the body passes through;
 *   `model` in the response is the resolved version even when an alias was sent;
 *   401 and 400 answer {"detail": {"error_type", "message"}}, 422 answers a
 *   validation array; an oversized request is 400 `max_tokens_exceeded` with no
 *   message; 429 and 529 are the documented back-off statuses.
 * The JS SDK casts the response body without checking it, so this adapter does
 * not use the SDK: every answer is shape-checked before it is trusted.
 *
 * OpenRouter's decisions endpoint speaks the same envelope at its own path (its
 * catalogue file's `judgementPath`), read from OpenRouter's API reference
 * ("Submit a Decisions request",
 * openrouter.ai/docs/api/api-reference/alphadecisions/submit-a-decisions-request,
 * 2026-11-12). It is an ALPHA endpoint ("the shape may change"):
 *   POST https://openrouter.ai/api/alpha/decisions   (not under /api/v1: that path is 404)
 *     { model, state, questions }  ->  { id, model, provider, answers, usage }
 *   one question the provider declined comes back as { type: "refusal" } while the rest answer;
 *   usage is { input_tokens, output_tokens, cost (credits) };
 *   an error is { error: { code, message, metadata } } on 400, 401, 402, 403, 404, 413,
 *   429, 500, 502, 503, 524 and 529.
 * So the wire reads both error shapes, a refusal (the caller's to change, as on
 * OpenAI's wire), 402 as the account's (out of credits) and 404 as a model that
 * is gone or a path that moved, which another decision model can cover, as the
 * other wires read it. TypeSafe documents none of those three, so a call to its
 * own API meets them only if it starts sending them. Before the wire was one
 * adapter, TypeSafe's read a 402 or a 404 as the caller's mistake (the chain
 * stopped) and a refusal as an unreadable answer (the chain moved on): one
 * protocol now reads its answers one way, whoever serves it (phase 3 of the
 * one-provider-connection plan).
 */

/** Where the envelope's endpoint is against the base, when the provider names no path of its own. */
const SYSTEMONE_PATH = "systemone";

/** The vendor's own words for a failed response: TypeSafe's `detail` shapes, OpenRouter's `error`, or the status. */
function describeFailure(status: number, body: unknown): string {
  if (typeof body === "object" && body !== null && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    if (Array.isArray(detail)) {
      // FastAPI-style validation array: name the first located problem.
      const first = detail[0] as { loc?: unknown[]; msg?: unknown } | undefined;
      const where = Array.isArray(first?.loc) ? first.loc.slice(1).join(".") : "";
      return `${where ? `${where}: ` : ""}${typeof first?.msg === "string" ? first.msg : "validation failed"}`;
    }
    if (typeof detail === "object" && detail !== null) {
      const d = detail as { error_type?: unknown; message?: unknown };
      if (d.error_type === "max_tokens_exceeded") {
        return "the request is too large for the model (max_tokens_exceeded). Send less state or fewer questions.";
      }
      if (typeof d.message === "string" && d.message) {
        return d.message;
      }
      if (typeof d.error_type === "string") {
        return d.error_type;
      }
    }
  }
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  const message = typeof error === "object" && error !== null ? (error as { message?: unknown }).message : undefined;
  return typeof message === "string" && message ? message : `HTTP ${status}`;
}

export function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function numberMap(value: unknown): Record<string, number> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  // From entries, so a key named `__proto__` is an own key and not the prototype.
  const out: Array<[string, number]> = [];
  for (const [key, v] of Object.entries(value)) {
    const n = num(v);
    if (n === undefined) {
      return undefined;
    }
    out.push([key, n]);
  }
  return Object.fromEntries(out);
}

/** The call's token counts, or undefined when the vendor sent no input count. */
function readUsage(raw: unknown): JudgementAdapterResponse["usage"] {
  const counts = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const input = num(counts.input_tokens);
  const output = num(counts.output_tokens) ?? 0;
  return input === undefined ? undefined : { inputTokens: input, outputTokens: output };
}

/**
 * One answer in the envelope's shape, checked. Google's Decisions API answers in the same shape
 * under its own request, so its adapter reads answers here too (google-adapter.ts).
 */
export function readEnvelopeAnswer(vendor: string, id: string, raw: unknown, refusals: boolean): JudgementAnswer {
  const a = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (refusals && a.type === "refusal") {
    throw new JudgementError("invalid_request", `${vendor} declined to answer "${id}"`);
  }
  if (a.type === "noul") {
    const noul = num(a.noul);
    if (noul !== undefined) {
      return { type: "noul", noul };
    }
  } else if (a.type === "choice") {
    const probabilities = numberMap(a.probabilities);
    const confidence = num(a.confidence);
    if (typeof a.choice === "string" && probabilities && confidence !== undefined) {
      return { type: "choice", choice: a.choice, probabilities, confidence };
    }
  } else if (a.type === "score") {
    const score = num(a.score);
    const probabilities = numberMap(a.probabilities);
    const confidence = num(a.confidence);
    if (score !== undefined && probabilities && confidence !== undefined) {
      const legend =
        typeof a.legend === "object" && a.legend !== null && !Array.isArray(a.legend)
          ? Object.fromEntries(Object.entries(a.legend).map(([k, v]) => [k, String(v)]))
          : undefined;
      return { type: "score", score, probabilities, confidence, ...(legend ? { legend } : {}) };
    }
  }
  throw new JudgementError("bad_response", `${vendor} returned an answer for "${id}" that does not match its type`);
}

/** An adapter for one provider whose decisions endpoint speaks TypeSafe's envelope. */
export function typeSafeEnvelopeAdapter(spec: JudgementWireSpec): JudgementAdapter {
  const vendor = spec.vendor;
  return {
    provider: spec.provider,
    supports: ["choice", "score", "noul"],
    async judge(request): Promise<JudgementAdapterResponse> {
      const fetchFn = request.fetchFn ?? fetch;
      const url = decisionsUrl(request.baseUrl, spec.path ?? SYSTEMONE_PATH);
      if (!url) {
        throw new JudgementError("not_connected", `${vendor} has no endpoint address`);
      }
      let response: Response;
      try {
        response = await fetchDecisions(
          fetchFn,
          url,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${request.apiKey}`,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({ model: request.model, state: request.state, questions: request.questions }),
            signal: request.signal,
          },
          vendor,
        );
      } catch (error) {
        if (error instanceof JudgementError) {
          throw error;
        }
        throw new JudgementError(
          "transient",
          withoutKey(
            `could not reach ${vendor}: ${error instanceof Error ? error.message : String(error)}`,
            request.apiKey,
          ),
        );
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }

      if (!response.ok) {
        const message = `${vendor}: ${describeFailure(response.status, body)}`;
        // Billing is checked before auth and rate limits (D-dc7429a35127): an
        // out-of-credits refusal on 402, 403, 429 or 400 is the account's to fix,
        // and the chain moves on to the next decision model.
        if (response.status === 402 || isBillingErrorMessage(message)) {
          throw new JudgementError("account", message, response.status, { billing: true });
        }
        if (response.status === 401 || response.status === 403) {
          throw new JudgementError("auth", message, response.status);
        }
        if (response.status === 404) {
          // The model is gone or the path moved: another decision model can cover it (as the other wires read it).
          throw new JudgementError("bad_response", message, response.status);
        }
        if (response.status === 429 || response.status === 529 || response.status >= 500) {
          throw new JudgementError("transient", message, response.status);
        }
        throw new JudgementError("invalid_request", message, response.status);
      }

      const payload = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      const rawAnswers = payload.answers;
      if (typeof rawAnswers !== "object" || rawAnswers === null || Array.isArray(rawAnswers)) {
        throw new JudgementError("bad_response", `${vendor} returned no answers`);
      }
      const answers: Record<string, JudgementAnswer> = Object.fromEntries(
        Object.keys(request.questions).map((id) => {
          if (!Object.hasOwn(rawAnswers, id)) {
            throw new JudgementError("bad_response", `${vendor} returned no answer for "${id}"`);
          }
          return [id, readEnvelopeAnswer(vendor, id, (rawAnswers as Record<string, unknown>)[id], true)];
        }),
      );
      const usage = readUsage(payload.usage);
      return {
        model: typeof payload.model === "string" && payload.model ? payload.model : request.model,
        answers,
        ...(usage ? { usage } : {}),
      };
    },
  };
}
