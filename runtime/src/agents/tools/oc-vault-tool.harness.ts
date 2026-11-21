import type { VaultToolContext } from "../../vault/access.js";
import { provideHarnessKeyFileNow } from "../../vault/harness-key-file-now.js";
import { parseRef } from "./oc-vault-tool.params.js";
import { errorResult, jsonResult } from "./oc-vault-tool.results.js";

/**
 * `oc_vault` as a coding harness holds it on its session MCP (harness agents
 * plan, decision 14 and contract 8): the Vault as it is today, with the
 * harness as the recipient (`harness` principal, `createVaultAgentContext`
 * gives its context when `context.harness` is set) and the limits a harness
 * already has: discover and use, nothing else.
 *
 * - `search` is the ordinary search, as the harness: it finds what the harness
 *   may discover and no more.
 * - `request` is use, and for a harness use is a file: the key is written to
 *   an owner-only file for the rest of its session (`provideHarnessKeyFileNow`)
 *   and the answer names the file's path. The value is never returned, never
 *   in a result, a log or the transcript.
 * - Everything else (generate, share, access requests, grants, notes) is
 *   refused in one sentence: a harness asks whoever started it.
 *
 * The Vault service enforces the same limits again on its own side (a harness
 * principal is granted discover and use only, `vault/policy.ts`), so a call
 * that got past this gate would still be refused there.
 */

export const HARNESS_VAULT_ACTIONS = ["search", "request"] as const;

const HARNESS_VAULT_DESCRIPTION =
  "Find a key you may use (search, by name words or a pattern such as *deploy*) and get it as a file (request, with the item's ref and a short purpose). " +
  "The file is owner-only, stays for the rest of your session and goes when it ends or the key is withdrawn; the answer gives its path, never the key. If you find it gone, request it again. " +
  "Give the path to the command that needs the key. Never print, copy or send what is inside it, to anyone. " +
  "For a key you cannot find or are not granted, ask whoever started you.";

const NOT_FOR_A_HARNESS =
  "A coding harness finds keys (search) and uses them as files (request); it does not generate, share, read or request access to keys itself. Ask whoever started you (manager_respond). Nothing was changed.";

/** The full tool's schema, narrowed to what a harness may call. */
export function harnessVaultParameters(full: { properties: Record<string, unknown> }) {
  const keep = ["query", "match", "pattern", "kind", "tags", "limit", "cursor", "ref", "purpose"];
  return {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: [...HARNESS_VAULT_ACTIONS] },
      ...Object.fromEntries(
        keep.filter((name) => name in full.properties).map((name) => [name, full.properties[name]]),
      ),
    },
  } as const;
}

export function harnessVaultDescription(): string {
  return HARNESS_VAULT_DESCRIPTION;
}

type HarnessFileDeps = { provide?: typeof provideHarnessKeyFileNow };

/**
 * The harness's answer to an action, or undefined for `search`, which the
 * ordinary tool answers with the harness's own Vault context.
 */
export async function answerHarnessVaultAction(
  raw: Record<string, unknown>,
  context: VaultToolContext & { harness: NonNullable<VaultToolContext["harness"]> },
  deps: HarnessFileDeps = {},
) {
  if (raw.action === "search") {
    return undefined;
  }
  if (raw.action !== "request") {
    return errorResult("access_denied", { reason: "not_for_a_harness", message: NOT_FOR_A_HARNESS });
  }
  const ref = parseRef(raw.ref);
  const sessionKey = typeof context.sessionKey === "string" ? context.sessionKey.trim() : "";
  if (!ref || !sessionKey) {
    return errorResult("invalid_request", {
      reason: "missing_ref",
      message: "request needs the item's ref, as search gave it.",
    });
  }
  const provided = await (deps.provide ?? provideHarnessKeyFileNow)({
    sessionKey,
    harness: context.harness.recipientId,
    workdir: context.harness.workdir ?? "",
    itemId: ref.id,
  });
  if (!provided.ok) {
    return errorResult("access_denied", { reason: provided.reason, message: provided.message });
  }
  return jsonResult({
    ok: true,
    status: "file_ready",
    file: { path: provided.path, label: provided.key.label, variable: provided.key.env },
    note: "The key is in this file for the rest of your session; later turns also have its path in the variable named. Give the path to the command that needs it, and never print, copy or send what is inside.",
  });
}
