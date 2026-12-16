import { isBillingErrorMessage } from "../agents/pi-embedded-helpers/failover-matches.js";
import type {
  JudgementAnswer,
  JudgementDescription,
  JudgementQuestion,
  JudgementQuestions,
  JudgementState,
} from "../canon/judgement-contract.js";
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
 * OpenAI's Decisions API on the wire (catalogue `judgementApi:
 * "openai-decisions"`). The ONLY place its field names and error shapes appear;
 * everything above speaks the judgement contract.
 *
 * The same request and response serve every endpoint that copies it: Vercel AI
 * Gateway's `/v1/decisions` routes it to any decision model it carries
 * (vercel.com/docs/ai-gateway/sdks-and-apis/openai-decisions, read 2026-11-08;
 * its catalogue file names the path, since its connection's base is the root,
 * where the Messages API lives), and an operator's own decisions endpoint
 * (judge/decisions-endpoints.ts) can speak it too. So the adapter is made per
 * provider (`openAiDecisionsAdapter`), with the vendor's name for its messages
 * and the path of its decisions endpoint against the connection's base.
 *
 * Read from OpenAI's Decisions guide and verified against the live API on
 * 2026-10-27 (one-token requests on an OpenAI API key, gpt-6-luna):
 *   POST {base}/decisions  { model, input, questions: [...] }
 *     -> { model, answers: [...], usage: { input_tokens, ... } }
 *   a question is { type: "predicate" | "choice" | "score", name, instructions,
 *   choices?: [{ value, description? }], levels?: [{ label, description }] };
 *   an answer is { type, name, ... } in the question's order:
 *     predicate { probability }, choice { choice, probabilities: [{ value, probability }], confidence },
 *     score { score, probabilities: [{ value (the 0-based level), label, probability }], confidence };
 *   a refusal comes back in place of an answer; question names must be unique;
 *   an error is { error: { message, type, param, code } } (a wrong model is 404 model_not_found,
 *   an empty `questions` is 400). Output tokens are not billed; input is $0.10 per 1M.
 *
 * The contract's three primitives map one to one: noul is OpenAI's predicate. Its
 * question ids never reach the model: each question is sent as `q0`, `q1`, ... and
 * mapped back. Choice option ids are the answer values (an option with no meaning is sent
 * with no description, which the API accepts: probed live); score levels are labelled
 * with their index, so a score's probabilities are keyed "0", "1", ... exactly as
 * TypeSafe's are.
 */

/** Where the Decisions API is against the base, when the provider names no path of its own. */
const DECISIONS_PATH = "decisions";

/** Error codes that mean the account is out of credit or billing is stopped. */
const BILLING_ACCOUNT_CODES = new Set(["insufficient_quota", "billing_hard_limit_reached", "billing_not_active"]);
/** Error codes that mean the account, not the key or the request. */
const ACCOUNT_CODES = new Set([...BILLING_ACCOUNT_CODES, "model_not_found"]);

function text(description: JudgementDescription): string {
  return typeof description === "string" ? description : JSON.stringify(description);
}

function instructionsOf(question: JudgementQuestion): string {
  const base = text(question.instructions);
  if (question.type !== "noul" || !question.criteria) {
    return base;
  }
  // A predicate has no criteria field, so what yes and no mean joins the instructions.
  const lines = [base];
  if (question.criteria.true !== undefined) {
    lines.push(`Yes means: ${text(question.criteria.true)}`);
  }
  if (question.criteria.false !== undefined) {
    lines.push(`No means: ${text(question.criteria.false)}`);
  }
  return lines.join("\n");
}

function wireQuestion(name: string, question: JudgementQuestion): Record<string, unknown> {
  const instructions = instructionsOf(question);
  if (question.type === "choice") {
    return {
      type: "choice",
      name,
      instructions,
      choices: Object.entries(question.criteria).map(([value, meaning]) => ({
        value,
        ...(meaning === null ? {} : { description: text(meaning) }),
      })),
    };
  }
  if (question.type === "score") {
    return {
      type: "score",
      name,
      instructions,
      levels: question.criteria.map((meaning, index) => ({ label: String(index), description: text(meaning) })),
    };
  }
  return { type: "predicate", name, instructions };
}

/** Text goes as the input; an object or an array goes as one JSON part of a user message. */
function wireInput(state: JudgementState): unknown {
  return typeof state === "string" ? state : [{ role: "user", content: [{ type: "input_json", data: state }] }];
}

function describeFailure(status: number, body: unknown): string {
  const error = (typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined) as
    | { message?: unknown; code?: unknown; param?: unknown }
    | undefined;
  if (typeof error?.message === "string" && error.message) {
    return error.message;
  }
  return `HTTP ${status}`;
}

function errorCode(body: unknown): string | undefined {
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** `[{ value, probability }]` as a map keyed by the value, or undefined when any entry is malformed. */
function probabilityMap(value: unknown): Record<string, number> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  // Built from entries, so an option or level named `__proto__` is an own key, not the prototype.
  const out: Array<[string, number]> = [];
  for (const entry of value) {
    const item = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const key = typeof item.value === "string" || typeof item.value === "number" ? String(item.value) : undefined;
    const probability = num(item.probability);
    if (key === undefined || probability === undefined) {
      return undefined;
    }
    out.push([key, probability]);
  }
  return Object.fromEntries(out);
}

function readAnswer(vendor: string, id: string, question: JudgementQuestion, raw: unknown): JudgementAnswer {
  const a = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (a.type === "refusal") {
    const reason = typeof a.refusal === "string" && a.refusal ? `: ${a.refusal}` : "";
    throw new JudgementError("invalid_request", `${vendor} declined to answer "${id}"${reason}`);
  }
  if (question.type === "noul" && a.type === "predicate") {
    const probability = num(a.probability);
    if (probability !== undefined) {
      return { type: "noul", noul: probability };
    }
  } else if (question.type === "choice" && a.type === "choice") {
    const probabilities = probabilityMap(a.probabilities);
    const confidence = num(a.confidence);
    if (typeof a.choice === "string" && probabilities && confidence !== undefined) {
      return { type: "choice", choice: a.choice, probabilities, confidence };
    }
  } else if (question.type === "score" && a.type === "score") {
    const score = num(a.score);
    const probabilities = probabilityMap(a.probabilities);
    const confidence = num(a.confidence);
    if (score !== undefined && probabilities && confidence !== undefined) {
      const legend = Object.fromEntries(question.criteria.map((meaning, index) => [String(index), text(meaning)]));
      return { type: "score", score, probabilities, legend, confidence };
    }
  }
  throw new JudgementError("bad_response", `${vendor} returned an answer for "${id}" that does not match its type`);
}

/** The call's token counts, or undefined when the vendor sent none. Output is not billed, so it is usually 0. */
function readUsage(raw: unknown): JudgementAdapterResponse["usage"] {
  const counts = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const input = num(counts.input_tokens);
  const output = num(counts.output_tokens) ?? 0;
  return input === undefined ? undefined : { inputTokens: input, outputTokens: output };
}

/** An adapter for one provider whose decisions endpoint speaks OpenAI's Decisions API. */
export function openAiDecisionsAdapter(spec: JudgementWireSpec): JudgementAdapter {
  const vendor = spec.vendor;
  return {
    provider: spec.provider,
    supports: ["choice", "score", "noul"],
    async judge(request): Promise<JudgementAdapterResponse> {
      const fetchFn = request.fetchFn ?? fetch;
      const url = decisionsUrl(request.baseUrl, spec.path ?? DECISIONS_PATH);
      if (!url) {
        throw new JudgementError("not_connected", `${vendor} has no endpoint address`);
      }
      const ids = Object.keys(request.questions);
      const questions: JudgementQuestions = request.questions;
      // Built before the call: a state that cannot be written as JSON is the caller's, not a network failure to retry.
      let requestBody: string;
      try {
        requestBody = JSON.stringify({
          model: request.model,
          input: wireInput(request.state),
          questions: ids.map((id, index) => wireQuestion(`q${index}`, questions[id])),
        });
      } catch (error) {
        throw new JudgementError(
          "invalid_request",
          `the state or a question cannot be sent as JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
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
            body: requestBody,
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
        const code = errorCode(body) ?? "";
        // Billing is checked before auth and rate limits (D-dc7429a35127).
        if (response.status === 402 || BILLING_ACCOUNT_CODES.has(code) || isBillingErrorMessage(message)) {
          throw new JudgementError("account", message, response.status, { billing: true });
        }
        if (response.status === 401 || response.status === 403) {
          throw new JudgementError("auth", message, response.status);
        }
        if (ACCOUNT_CODES.has(code)) {
          // A spent quota, a billing limit or no access to the model is the account's to fix: no retry mends it.
          throw new JudgementError("account", message, response.status);
        }
        if (response.status === 429 || response.status >= 500) {
          throw new JudgementError("transient", message, response.status);
        }
        throw new JudgementError("invalid_request", message, response.status);
      }

      const payload = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      if (!Array.isArray(payload.answers)) {
        throw new JudgementError("bad_response", `${vendor} returned no answers`);
      }
      const byName = new Map<string, unknown>();
      for (const entry of payload.answers) {
        const name = typeof entry === "object" && entry !== null ? (entry as { name?: unknown }).name : undefined;
        if (typeof name === "string") {
          byName.set(name, entry);
        }
      }
      const answers: Record<string, JudgementAnswer> = Object.fromEntries(
        ids.map((id, index) => {
          const raw = byName.get(`q${index}`);
          if (raw === undefined) {
            throw new JudgementError("bad_response", `${vendor} returned no answer for "${id}"`);
          }
          return [id, readAnswer(vendor, id, questions[id], raw)];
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
