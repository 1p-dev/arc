/**
 * The error a protocol proxy answers a client's request with, carrying the
 * HTTP status it maps to. Its own module so that the request shaper
 * (protocol-proxy-inference.ts) can refuse a request without importing the
 * handler helpers that import it.
 */
export class ProtocolRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** When to come back, for the `Retry-After` header. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}
