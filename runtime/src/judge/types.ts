import type {
  JudgementAnswer,
  JudgementPrimitive,
  JudgementQuestions,
  JudgementState,
} from "../canon/judgement-contract.js";

/**
 * One vendor's execution layer. The catalogue owns which judgment models exist
 * and which provider leads (curatedJudgementChain); an adapter only knows how
 * to put the contract on its vendor's wire and read the answer back. Mirrors
 * the image-generation split: catalogue owns identity, adapter owns execution.
 */
export interface JudgementAdapter {
  /** Catalogue provider id this adapter serves. */
  provider: string;
  /** Primitives this backend can answer. The service refuses the rest before any call. */
  supports: readonly JudgementPrimitive[];
  judge(request: JudgementAdapterRequest): Promise<JudgementAdapterResponse>;
}

/**
 * What a wire's adapter is made with (judge/wires.ts): the provider it serves,
 * the vendor's name for its messages, and the decisions path against the
 * connection's base when it is not where the wire puts it (the catalogue's
 * `judgementPath`). The base itself is the connection's, on every request.
 */
export interface JudgementWireSpec {
  provider: string;
  vendor: string;
  path?: string;
}

export interface JudgementAdapterRequest {
  model: string;
  apiKey: string;
  /** The connection's base URL, which the decisions path is resolved against (decisions-url.ts). */
  baseUrl?: string;
  state: JudgementState;
  questions: JudgementQuestions;
  signal: AbortSignal;
  fetchFn?: typeof fetch;
}

export interface JudgementAdapterResponse {
  /** The model that actually served the request (a vendor may resolve an alias). */
  model: string;
  answers: Record<string, JudgementAnswer>;
  usage?: { inputTokens: number; outputTokens: number };
}

export type JudgementFailureKind =
  /** No judgment provider is connected. Setup, not a retry. */
  | "not_connected"
  /** The request breaks the contract, or the vendor refused it as malformed or too large. */
  | "invalid_request"
  /** The vendor refused the credential. */
  | "auth"
  /** The vendor took the credential but not the account: a spent quota, a billing limit, no access to the model. */
  | "account"
  /** Rate limit, overload, timeout, network. Safe to retry later. */
  | "transient"
  /** The vendor answered with something this adapter cannot read. */
  | "bad_response";

export class JudgementError extends Error {
  readonly kind: JudgementFailureKind;
  readonly status?: number;
  /** True when the vendor explicitly signaled out-of-credits or a billing stop. */
  readonly billing?: boolean;
  constructor(kind: JudgementFailureKind, message: string, status?: number, options?: { billing?: boolean }) {
    super(message);
    this.name = "JudgementError";
    this.kind = kind;
    this.status = status;
    if (options?.billing) {
      this.billing = true;
    }
  }
}

/**
 * A message with the API key struck out. An error built from a library's own
 * text can echo a header value (undici does for a malformed one), and an error
 * reaches the tool result, the transcript and the logs.
 */
export function withoutKey(message: string, apiKey: string): string {
  return apiKey ? message.split(apiKey).join("[key]") : message;
}
