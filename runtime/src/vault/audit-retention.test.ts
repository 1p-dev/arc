// Which vault audit rows the 72-hour trim may remove (operator ruling,
// 2026-10-03): reads and resolves that succeeded, and nothing else.

import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { isVaultReadAudit, VAULT_READ_AUDIT_ACTION_PREFIXES, VAULT_READ_AUDIT_ACTIONS } from "./types.js";

/** The actions `VaultService` writes: string literals, and the fixed head of template literals. */
function auditActionsWritten(): { literals: Set<string>; templateHeads: Set<string> } {
  const source = fs.readFileSync(new URL("./service.ts", import.meta.url), "utf8");
  const literals = new Set<string>();
  const templateHeads = new Set<string>();
  for (const match of source.matchAll(/this\.#(?:audit|deny)\(\s*[^,]+,\s*(?:"([a-z_]+)"|`([a-z_:]+)\$\{)/g)) {
    if (match[1]) {
      literals.add(match[1]);
    } else if (match[2]) {
      templateHeads.add(match[2]);
    }
  }
  return { literals, templateHeads };
}

describe("vault audit retention", () => {
  it("names only actions the vault service still writes, so a rename cannot quietly end the trim", () => {
    const { literals, templateHeads } = auditActionsWritten();
    expect(literals.size).toBeGreaterThan(20);
    for (const action of VAULT_READ_AUDIT_ACTIONS) {
      const written = literals.has(action) || [...templateHeads].some((head) => action.startsWith(head));
      expect(written, `${action} is not an audit action service.ts writes`).toBe(true);
    }
    for (const prefix of VAULT_READ_AUDIT_ACTION_PREFIXES) {
      expect(templateHeads.has(prefix), `${prefix} is not an audit action service.ts writes`).toBe(true);
    }
  });

  it("removes reads and resolves that succeeded", () => {
    for (const action of ["integration_use", "get_use", "lease_consume", "session_authorize", "item_list", "search"]) {
      expect(isVaultReadAudit(action, "allowed"), action).toBe(true);
    }
    expect(isVaultReadAudit("capability_use:process-inspection", "allowed")).toBe(true);
  });

  it("keeps every refusal and error, reads included", () => {
    for (const outcome of ["denied", "error"]) {
      for (const action of ["integration_use", "get_use", "lease_consume", "capability_use:process-inspection"]) {
        expect(isVaultReadAudit(action, outcome), `${action} ${outcome}`).toBe(false);
      }
    }
  });

  it("keeps writes, deletions, sharing and grant changes, and administration", () => {
    const kept = [
      "create",
      "replace",
      "enable",
      "disable",
      "delete",
      "metadata_update",
      "integration_replace",
      "grant",
      "revoke",
      "access_mode",
      "access_request",
      "access_request_approve",
      "access_request_deny",
      "capability_grant",
      "capability_grant_revoke",
      "capability_request",
      "capability_request_decide",
      "use_request",
      "binding_create",
      "binding_revoke",
      "session_open",
      "session_release",
      "session_revoke",
      "key_rewrap",
      "migration_deduplicate",
      "backup_export",
      "backup_export_passphrase",
      "backup_move_code_mint",
      "backup_code_reveal",
      "backup_import",
      "credential_validation_link",
    ];
    const { literals } = auditActionsWritten();
    for (const action of kept) {
      expect(literals.has(action) || action === "enable" || action === "disable", `${action} is written`).toBe(true);
      expect(isVaultReadAudit(action, "allowed"), action).toBe(false);
    }
    // An action nobody has classified yet is kept.
    expect(isVaultReadAudit("some_future_action", "allowed")).toBe(false);
  });
});
