/**
 * Why a connection cannot be used, named the same across providers, so an agent
 * can offer the one thing that helps. The tool says what to offer for each.
 * `invalid_request` is the one that is the caller's to fix: the call was wrong,
 * and the connection is fine.
 */
export type ConnectionFailureCode =
  | "not_connected"
  | "needs_reconnect"
  | "missing_capability"
  | "not_allowed"
  | "invalid_request"
  | "client_unavailable";

export class ConnectionFailure extends Error {
  readonly code: ConnectionFailureCode;
  readonly adapter?: string;

  constructor(code: ConnectionFailureCode, message: string, adapter?: string) {
    super(message);
    this.name = "ConnectionFailure";
    this.code = code;
    this.adapter = adapter;
  }
}
