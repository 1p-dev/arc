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

export type FoldControl = {
  call(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<unknown>;
};

/** The account's control part, or the refusal that says to add its address. */
export function foldControl(account: AccountAccess, fetchImpl: typeof fetch = fetch): FoldControl {
  const base = account.controlUrl?.replace(/\/+$/, "");
  if (!base) {
    throw new FoldSourcesError(
      "fold_control_address_missing",
      "This Fold account has no control address, where Fold takes changes. The operator adds it to the account on the Accounts page.",
    );
  }
  return {
    call: (method, path, body) =>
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
              throw new FoldSpacesError({
                status: response.status,
                code: refusal?.error ?? "internal",
                detail: refusal?.detail ?? "",
              });
            }
            return answer;
          },
          { timeoutMs: CONTROL_TIMEOUT_MS, label: `Fold control ${method}` },
        ),
      ),
  };
}

/** A space's path on the control part. */
export function spacePath(space: string): string {
  return `/v1/spaces/${encodeURIComponent(space)}`;
}
