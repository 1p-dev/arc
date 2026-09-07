// Split out of `oc-vault-manage-tool.ts` by chunk 18 (result shaping).
// Bodies are the original lines, unchanged.

export function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

export type ManagementError =
  | "invalid_request"
  | "access_denied"
  | "item_in_use"
  | "reference_check_failed"
  | "vault_unavailable";

export function errorResult(error: ManagementError, details: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error, ...details }) }],
    isError: true,
  };
}

/**
 * An `invalid_request` that says which field is wrong and what it accepts.
 *
 * Every branch of `oc_vault_manage` used to answer the bare word, so a missing
 * `action`, an unknown one, a malformed `ref` and a wrong `confirm` phrase were
 * one indistinguishable refusal. The 0.3.198 shakedown hit the `confirm` branch
 * with `confirm: true`, could not tell it from a route that had stopped
 * existing, tried six more shapes, and left two vault items on the tenant. The
 * confirmation phrase had not changed since the tool moved in; the refusal was
 * simply unreadable.
 *
 * `field` and `expected` are the caller's own vocabulary. Nothing about the
 * stored item is added: an id in a message is one the caller sent.
 */
export function invalidRequest(field: string, expected: string) {
  return errorResult("invalid_request", {
    field,
    message: `${field} is missing or invalid. Expected ${expected}.`,
  });
}
