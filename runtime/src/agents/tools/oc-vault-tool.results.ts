// Split out of `oc-vault-tool.ts` by chunk 18 (result shaping and error mapping).
// Bodies are the original lines, unchanged.

import { truncateForModel } from "../../infra/truncate-for-model.js";
import { VaultAccessDeniedError } from "../../vault/service.js";

export function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

/** Bound anything that reaches an agent-visible error result. */
export function boundedErrorText(value: string): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  return truncateForModel(flat, 299, { what: "error", when: 300 });
}

/**
 * What actually went wrong, in a form the agent can act on (#608, one layer up).
 *
 * This tool used to throw away two diagnoses the layer below had already made.
 * A denial arrived as a bare `access_denied` even though `VaultAccessDeniedError`
 * now carries the recorded reason, and everything else collapsed to the single
 * word `vault_unavailable` — which is what a live shakedown reported for a
 * failing self-grant, leaving nobody able to say whether the vault was down, the
 * request was malformed, or the item simply refused that shape of grant.
 *
 * Classification is by `name` as well as `instanceof`: the class this module
 * imports from the SDK declaration is not necessarily the one the gateway
 * constructs, so `instanceof` alone can silently misfile a real denial as an
 * unavailable vault.
 *
 * Bounded on purpose: name, reason and a trimmed message. Never a stack, never
 * item material — the vault's own errors carry none, and the cap stops an
 * unexpected one becoming an unbounded transcript row.
 */
export function describeThrownVaultError(error: unknown): {
  denied: boolean;
  reason?: string;
  detail?: string;
  errorName?: string;
  message?: string;
} {
  const candidate = error as
    | { name?: unknown; reason?: unknown; detail?: unknown; message?: unknown }
    | null
    | undefined;
  const name = typeof candidate?.name === "string" ? candidate.name : undefined;
  const denied = error instanceof VaultAccessDeniedError || name === "VaultAccessDeniedError";
  const reason =
    typeof candidate?.reason === "string" && candidate.reason.trim() ? candidate.reason : undefined;
  const detail =
    typeof candidate?.detail === "string" && candidate.detail.trim() ? candidate.detail : undefined;
  const message =
    typeof candidate?.message === "string" && candidate.message.trim()
      ? candidate.message
      : undefined;
  return {
    denied,
    ...(reason ? { reason } : {}),
    ...(detail ? { detail: boundedErrorText(detail) } : {}),
    ...(name ? { errorName: name } : {}),
    ...(message ? { message: boundedErrorText(message) } : {}),
  };
}

export function errorResult(
  error: "invalid_request" | "access_denied" | "vault_unavailable",
  details: Record<string, unknown> = {},
) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error, ...details }) }],
    isError: true,
  };
}
