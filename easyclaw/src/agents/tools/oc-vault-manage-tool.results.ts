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
