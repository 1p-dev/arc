import type { JudgementAnswer } from "../canon/judgement-contract.js";
import {
  JudgementError,
  withoutKey,
  type JudgementAdapter,
  type JudgementAdapterResponse,
  type JudgementFailureKind,
} from "./types.js";

/**
 * TypeSafe (Jev) on the wire. The ONLY place TypeSafe's endpoint, field names
 * and error shapes appear; everything above speaks the judgment contract.
 *
 * Verified against the live API on 2026-09-17 (private-repo/1p/plans/typesafe/):
 *   POST {base}/systemone  { model, state, questions } -> { model, answers, usage }
 *   the contract's question shapes ARE TypeSafe's, so the body passes through;
 *   `model` in the response is the resolved version even when an alias was sent;
 *   401 and 400 answer {"detail": {"error_type", "message"}}, 422 answers a
 *   validation array; an oversized request is 400 `max_tokens_exceeded` with no
 *   message; 429 and 529 are the documented back-off statuses.
 * The JS SDK casts the response body without checking it, so this adapter does
 * not use the SDK: every answer is shape-checked before it is trusted.
 *
 * The envelope (`{ model, state, questions }` in, `answers` keyed by question
 * name out) is also what OpenRouter's decisions endpoint speaks, so the adapter
 * is made per vendor (`typeSafeEnvelopeAdapter`): the vendor's name for its
 * messages, the full URL it posts to, and its own words for a failed response.
 * TypeSafe's own adapter is the instance at the foot of this file.
 */

const DEFAULT_BASE_URL = "https://api.typesafe.ai/v1";

export interface TypeSafeEnvelopeOptions {
  /** The provider id the adapter serves. */
  provider: string;
  /** The vendor's name, as the adapter's messages say it. */
  vendor: string;
  /** The full URL a request posts to, from the connection's base (undefined when it names none). */
  url: (baseUrl: string | undefined) => string;
  /** The vendor's own words for a failed response, or `HTTP <status>` when its body says none. */
  failureMessage: (status: number, body: unknown) => string;
  /**
   * The failure kind for a status the common mapping (401 and 403 auth; 429, 529
   * and 5xx transient; the rest invalid_request) would misread. Absent or
   * undefined: the common mapping stands.
   */
  failureKind?: (status: number) => JudgementFailureKind | undefined;
  /**
   * The vendor may answer one question with `{ type: "refusal" }` and the rest
   * normally. Off, such an answer is read as one that does not match its type.
   */
  refusals?: boolean;
}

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
        return "the request is too large: TypeSafe accepts 64k tokens across state and all questions, and 32k for state plus the longest question. Send less state or fewer questions.";
      }
      if (typeof d.message === "string" && d.message) {
        return d.message;
      }
      if (typeof d.error_type === "string") {
        return d.error_type;
      }
    }
  }
  return `HTTP ${status}`;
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

/** An adapter for one vendor whose endpoint speaks TypeSafe's envelope. */
export function typeSafeEnvelopeAdapter(options: TypeSafeEnvelopeOptions): JudgementAdapter {
  const vendor = options.vendor;
  return {
    provider: options.provider,
    supports: ["choice", "score", "noul"],
    async judge(request): Promise<JudgementAdapterResponse> {
      const fetchFn = request.fetchFn ?? fetch;
      let response: Response;
      try {
        response = await fetchFn(options.url(request.baseUrl), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${request.apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ model: request.model, state: request.state, questions: request.questions }),
          signal: request.signal,
        });
      } catch (error) {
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
        const message = `${vendor}: ${options.failureMessage(response.status, body)}`;
        const kind = options.failureKind?.(response.status);
        if (kind) {
          throw new JudgementError(kind, message, response.status);
        }
        if (response.status === 401 || response.status === 403) {
          throw new JudgementError("auth", message, response.status);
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
          if (!(id in rawAnswers)) {
            throw new JudgementError("bad_response", `${vendor} returned no answer for "${id}"`);
          }
          return [
            id,
            readEnvelopeAnswer(vendor, id, (rawAnswers as Record<string, unknown>)[id], options.refusals === true),
          ];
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

/** TypeSafe's own Jev, at `{base}/systemone`. */
export const typeSafeJudgementAdapter: JudgementAdapter = typeSafeEnvelopeAdapter({
  provider: "typesafe",
  vendor: "TypeSafe",
  url: (baseUrl) => `${(baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "")}/systemone`,
  failureMessage: describeFailure,
});
