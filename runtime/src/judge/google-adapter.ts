import { isBillingErrorMessage } from "../agents/pi-embedded-helpers/failover-matches.js";
import type {
  JudgementAnswer,
  JudgementDescription,
  JudgementQuestion,
  JudgementState,
  NoulQuestion,
} from "../canon/judgement-contract.js";
import { parseGeminiAuth } from "../infra/gemini-auth.js";
import { fetchDecisions } from "./decisions-fetch.js";
import { decisionsUrl } from "./decisions-url.js";
import {
  JudgementError,
  withoutKey,
  type JudgementAdapter,
  type JudgementAdapterRequest,
  type JudgementAdapterResponse,
  type JudgementWireSpec,
} from "./types.js";
import { num, readEnvelopeAnswer } from "./typesafe-adapter.js";

/**
 * Google's Decisions API (Gemini Decision 1) on the wire (catalogue
 * `judgementApi: "google-decisions"`). The ONLY place its field names and error shape
 * appear; everything above speaks the judgement contract.
 *
 * Read from Google's pages on 2026-11-12:
 *   aistudio.google.com/docs/decisions-api (request, response, limits),
 *   aistudio.google.com/docs/models/gemini-decision-1, /docs/api-errors.
 * No call with a real key has been made. A keyless call on 2026-11-12 proved the path and the key errors:
 *   POST /v1beta/decisions with no key is 403 PERMISSION_DENIED (reason ACCESS_DENIED), with a deliberately invalid
 *   key it is 400 INVALID_ARGUMENT "API key not valid" (reason API_KEY_INVALID), and a mistyped path is a bare 404.
 * The request and the answers below are from the pages and unproven.
 *   POST {base}/decisions   (the Gemini API base, https://generativelanguage.googleapis.com/v1beta)
 *     x-goog-api-key: <key>
 *     { model, input, questions: { <key>: { type, instructions, criteria? } } }
 *     -> { answers: { <key>: ... }, usage: { total_input_tokens, total_output_tokens, ... } }
 *   `input` is a string (or content blocks); JSON state is passed as its serialized text, as Google advises.
 *   A question is noul (criteria { true_description, false_description }, optional), choice (criteria:
 *   option -> description, "" allowed) or score (criteria: ordered level descriptions).
 *   An answer is the envelope TypeSafe's API uses: noul { noul, confidence }, choice { choice, probabilities,
 *   confidence }, score { score, probabilities, legend, confidence }, so the answers are read by the same checker
 *   (typesafe-adapter.ts). Google's examples show no `model` in the response, so the requested id stands unless
 *   one comes back.
 *   An error is { error: { code, message } } with the HTTP status. api-errors documents a snake_case string code
 *   (a blocked input is 400 with `safety` and its kin), and Google's classic format (numeric code, a `status` such as
 *   INVALID_ARGUMENT and `details` with an ErrorInfo reason) is what the edge answered, so both are read.
 *
 * The model never sees question keys, so each question is sent as `q0`, `q1`, ... (Google's key rule is
 * [A-Za-z0-9_-]{1,64}, which a caller's id need not meet) and mapped back. A choice's option ids ARE shown to
 * the model, so they go as they are.
 */

/** Where the Decisions API is against the base, when the provider names no path of its own. */
const DECISIONS_PATH = "decisions";

/**
 * Error codes that unambiguously mean billing/credits are spent (D-dc7429a35127:
 * keep bare quota out of billing because Gemini uses quota_exceeded for genuine
 * rate limits, and failed_precondition covers non-billing errors such as region
 * restrictions).
 */
const BILLING_ACCOUNT_CODES = new Set(["payment_required"]);
/**
 * Error codes (Google's api-errors page; the classic `status` in lower case spells the same ones) for an account the
 * key cannot use: no credit, no billing, no quota, no access.
 */
const ACCOUNT_CODES = new Set(["payment_required", "failed_precondition", "quota_exceeded", "model_not_found"]);

function text(description: JudgementDescription): string {
  return typeof description === "string" ? description : JSON.stringify(description);
}

/** True/false meanings travel as criteria only as a pair; one alone joins the instructions, as OpenAI's adapter does. */
function wireNoul(question: NoulQuestion): Record<string, unknown> {
  const instructions = text(question.instructions);
  const yes = question.criteria?.true;
  const no = question.criteria?.false;
  if (yes !== undefined && no !== undefined) {
    return {
      type: "noul",
      instructions,
      criteria: { true_description: text(yes), false_description: text(no) },
    };
  }
  const lines = [instructions];
  if (yes !== undefined) {
    lines.push(`Yes means: ${text(yes)}`);
  }
  if (no !== undefined) {
    lines.push(`No means: ${text(no)}`);
  }
  return { type: "noul", instructions: lines.join("\n") };
}

function wireQuestion(question: JudgementQuestion): Record<string, unknown> {
  if (question.type === "choice") {
    return {
      type: "choice",
      instructions: text(question.instructions),
      // From entries, so an option named `__proto__` is an own key and not the prototype.
      criteria: Object.fromEntries(
        Object.entries(question.criteria).map(([option, meaning]) => [option, meaning === null ? "" : text(meaning)]),
      ),
    };
  }
  if (question.type === "score") {
    return { type: "score", instructions: text(question.instructions), criteria: question.criteria.map(text) };
  }
  return wireNoul(question);
}

/** Text goes as the input; an object or an array goes as its JSON text, so its keys stay plain data. */
function wireInput(state: JudgementState): string {
  return typeof state === "string" ? state : JSON.stringify(state);
}

function readError(body: unknown): { code?: string; message?: string; keyRejected: boolean } {
  const error = (typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined) as
    | { code?: unknown; status?: unknown; message?: unknown; details?: unknown }
    | undefined;
  // The documented snake_case code, else the classic status (FAILED_PRECONDITION) spelled the same way.
  const code =
    typeof error?.code === "string"
      ? error.code
      : typeof error?.status === "string"
        ? error.status.toLowerCase()
        : undefined;
  // Google's classic error format answers a bad key as 400 INVALID_ARGUMENT with an ErrorInfo reason API_KEY_*.
  const keyRejected =
    Array.isArray(error?.details) &&
    error.details.some((detail) => {
      const reason =
        typeof detail === "object" && detail !== null ? (detail as { reason?: unknown }).reason : undefined;
      return typeof reason === "string" && reason.startsWith("API_KEY_");
    });
  return {
    ...(code ? { code } : {}),
    ...(typeof error?.message === "string" && error.message ? { message: error.message } : {}),
    keyRejected,
  };
}

function failureFor(vendor: string, status: number, body: unknown, apiKey: string): JudgementError {
  const { code, message, keyRejected } = readError(body);
  const described = withoutKey(`${vendor}: ${message ?? `HTTP ${status}`}`, apiKey);
  if (status === 402 || (code !== undefined && BILLING_ACCOUNT_CODES.has(code)) || isBillingErrorMessage(described)) {
    // Spent credit, no billing, or a spent quota is the account's to fix: no retry mends it.
    return new JudgementError("account", described, status, { billing: true });
  }
  if (code !== undefined && ACCOUNT_CODES.has(code)) {
    return new JudgementError("account", described, status);
  }
  if (status === 401 || status === 403 || keyRejected) {
    return new JudgementError("auth", described, status);
  }
  if (status === 404) {
    // The model is gone or the path moved: another decision model can cover it.
    return new JudgementError("bad_response", described, status);
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new JudgementError("transient", described, status);
  }
  // Includes a blocked input (400 `safety` and its kin): the caller's to change.
  return new JudgementError("invalid_request", described, status);
}

/** The call's token counts, or undefined when Google sent no input count. Output is always 0. */
function readUsage(raw: unknown): JudgementAdapterResponse["usage"] {
  const counts = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const input = num(counts.total_input_tokens);
  const output = num(counts.total_output_tokens) ?? 0;
  return input === undefined ? undefined : { inputTokens: input, outputTokens: output };
}

function readAnswer(vendor: string, id: string, question: JudgementQuestion, raw: unknown): JudgementAnswer {
  const answer = readEnvelopeAnswer(vendor, id, raw, false);
  if (answer.type !== question.type) {
    throw new JudgementError("bad_response", `${vendor} answered "${id}" as a ${answer.type}, not a ${question.type}`);
  }
  return answer;
}

/** An adapter for one provider whose decisions endpoint speaks Google's Decisions API. */
export function googleDecisionsAdapter(spec: JudgementWireSpec): JudgementAdapter {
  const vendor = spec.vendor;
  return {
    provider: spec.provider,
    supports: ["choice", "score", "noul"],
    judge: (request) => judgeOnGoogleWire(vendor, spec.path ?? DECISIONS_PATH, request),
  };
}

async function judgeOnGoogleWire(
  vendor: string,
  path: string,
  request: JudgementAdapterRequest,
): Promise<JudgementAdapterResponse> {
  const fetchFn = request.fetchFn ?? fetch;
  const url = decisionsUrl(request.baseUrl, path);
  if (!url) {
    throw new JudgementError("not_connected", `${vendor} has no endpoint address`);
  }
  const ids = Object.keys(request.questions);
  // Built before the call: a state that cannot be written as JSON is the caller's, not a network failure to retry.
  let requestBody: string;
  try {
    requestBody = JSON.stringify({
      model: request.model,
      input: wireInput(request.state),
      questions: Object.fromEntries(ids.map((id, index) => [`q${index}`, wireQuestion(request.questions[id])])),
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
        headers: { ...parseGeminiAuth(request.apiKey).headers, Accept: "application/json" },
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
    throw failureFor(vendor, response.status, body, request.apiKey);
  }

  const payload = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const rawAnswers = payload.answers;
  if (typeof rawAnswers !== "object" || rawAnswers === null || Array.isArray(rawAnswers)) {
    throw new JudgementError("bad_response", `${vendor} returned no answers`);
  }
  const answers: Record<string, JudgementAnswer> = Object.fromEntries(
    ids.map((id, index) => {
      const key = `q${index}`;
      if (!Object.hasOwn(rawAnswers, key)) {
        throw new JudgementError("bad_response", `${vendor} returned no answer for "${id}"`);
      }
      return [id, readAnswer(vendor, id, request.questions[id], (rawAnswers as Record<string, unknown>)[key])];
    }),
  );
  const usage = readUsage(payload.usage);
  return {
    model: typeof payload.model === "string" && payload.model ? payload.model : request.model,
    answers,
    ...(usage ? { usage } : {}),
  };
}
