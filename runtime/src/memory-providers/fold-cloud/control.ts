/**
 * Fold's control part, where every change goes: a space's members, making a
 * space and writing its files (fold-enterprise docs/agents-and-mcp.md, "The
 * HTTP API"). Reads stay on the query part (`knowledge/fold-spaces/client.ts`).
 * One call at a time with a deadline, the account's token read for each call
 * and never kept, and Fold's own code in every refusal.
 */

import { withTimeout } from "../../infra/timeout.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { FoldSpacesError } from "../../knowledge/fold-spaces/client.js";
import { parseFoldSpacesErrorBody } from "../../knowledge/fold-spaces/wire.js";
import type { AccountAccess } from "../types.js";

const CONTROL_TIMEOUT_MS = 30_000;
/** How many times a call Fold asks to wait for is sent again, and the longest wait taken. */
const MAX_TRIES = 6;
const MAX_WAIT_MS = 30_000;

/** Fold's wait, from Retry-After in seconds, for a call it holds back (429 or 503): sending it again is safe. */
function waitFor(error: unknown): number | undefined {
  return error instanceof FoldSpacesError &&
    (error.status === 429 || error.status === 503) &&
    error.retryAfterMs !== undefined
    ? Math.min(error.retryAfterMs, MAX_WAIT_MS)
    : undefined;
}

export type FoldControl = {
  call(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<unknown>;
};

/** The account's control part, or the refusal that says to add its address. */
export function foldControl(account: AccountAccess, fetchImpl: typeof fetch = fetch): FoldControl {
  const base = account.controlUrl?.replace(/\/+$/, "");
  if (!base) {
    throw new FoldSourcesError(
      "fold_control_address_missing",
      "This Fold account has no control address, where Fold takes changes. The operator adds it to the account on the Memory Accounts page.",
    );
  }
  const once = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) =>
    account.key((token) =>
      withTimeout(
        async (signal) => {
          const response = await fetchImpl(`${base}${path}`, {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal,
          });
          const answer: unknown = await response.json().catch(() => undefined);
          if (!response.ok) {
            const refusal = parseFoldSpacesErrorBody(answer);
            const retryAfter = Number(response.headers.get("retry-after") ?? "");
            throw new FoldSpacesError({
              status: response.status,
              code: refusal?.error ?? "internal",
              detail: refusal?.detail ?? "",
              foldAnswered: refusal !== null,
              ...(Number.isFinite(retryAfter) && retryAfter >= 0 && response.headers.get("retry-after")
                ? { retryAfterMs: retryAfter * 1000 }
                : {}),
            });
          }
          return answer;
        },
        { timeoutMs: CONTROL_TIMEOUT_MS, label: `Fold control ${method}` },
      ),
    );
  return {
    // Fold's rate limits answer 429, and a busy space 503, each with the wait to take; the call is sent again after it.
    async call(method, path, body) {
      for (let tries = 1; ; tries++) {
        try {
          return await once(method, path, body);
        } catch (error) {
          const wait = waitFor(error);
          if (wait === undefined || tries >= MAX_TRIES) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
    },
  };
}

/** A space's path on the control part. */
export function spacePath(space: string): string {
  return `/v1/spaces/${encodeURIComponent(space)}`;
}
