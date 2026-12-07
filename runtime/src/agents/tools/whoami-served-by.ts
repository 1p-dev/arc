/**
 * whoami's `servedBy`: which account behind a CLIProxyAPI router served this session's latest routed turn (router
 * plan B-5c, read half).
 *
 * The capture half puts `routerTrace: { authIndex, requestId }` on each assistant message a router answered
 * (`agents/providers/cliproxy-trace.ts`), and the message's `provider` names the router. This reads the end of the
 * session's transcript only (`readTranscriptTailText`, bounded), takes the newest assistant message there with a valid
 * trace, and names its auth index from the router's last management read (`getRouterUpstreams`: each account's `ref`
 * is CLIProxyAPI's `auth_index`). A routed turn further back than the tail window is not found, and the field is
 * omitted.
 *
 * A router account's label is the owner's own email for a sign-in. A trusted agent reads it, as the operator does; a
 * sandboxed session gets the plan and the account's number instead, as `providers` action=list withholds the labels
 * (`providers-sandbox-emails.ts`).
 *
 * Never throws: any failure omits the field.
 */

import { resolveSessionFile, type SessionMeta } from "../../sessions/session-files.js";
import { readTranscriptTailText } from "../../sessions/transcript-tail-text.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { isCliProxyRouterTrace, type CliProxyRouterTrace } from "../providers/cliproxy-trace.js";
import type { RouterUpstream } from "../providers/router-provider.types.js";
import { getAdapterSnapshots } from "../providers/virtual-account-adapter.js";

export type WhoamiServedBy = {
  /** The router's provider id, e.g. "cliproxy". */
  router: string;
  /** The router's handle for the account (CLIProxyAPI's `auth_index`); never for a sandboxed session. */
  ref?: string;
  /** The account's label, or its plan and number for a sandboxed session. */
  account: string;
  plan?: string;
};

export type WhoamiServedByDeps = {
  /** The end of the session's transcript as whole lines, or undefined when there is none. */
  readTail: (sessionKey: string, meta: SessionMeta) => Promise<string | undefined>;
  /** The router's accounts from its last management read, or undefined when it has none. */
  getUpstreams: (provider: string) => readonly RouterUpstream[] | undefined;
};

export const ACCOUNT_NO_LONGER_LISTED = "an account the router no longer lists";
export const ACCOUNT_NOT_REPORTED = "an account the router does not report";

function virtualAccountUpstreamsFor(routerProvider: string): readonly RouterUpstream[] | undefined {
  const key = routerProvider.trim().toLowerCase();
  if (!key) {
    return undefined;
  }
  const byProvider = new Map<string, RouterUpstream>();
  const seenRefs = new Set<string>();
  const addEntry = (entry: {
    provider: string;
    kind: "subscription" | "api" | "included" | "unknown";
    ref: string;
    label: string;
    plan?: string;
    status: "active" | "disabled" | "needs-sign-in" | "blocked" | "error";
    models: string[];
  }) => {
    if (seenRefs.has(entry.ref)) {
      return;
    }
    seenRefs.add(entry.ref);
    const id = entry.provider.trim().toLowerCase();
    const existing = byProvider.get(id);
    if (existing) {
      existing.accounts.push({ ref: entry.ref, label: entry.label, status: entry.status });
      for (const m of entry.models) {
        if (!existing.models.includes(m)) {
          existing.models.push(m);
        }
      }
      return;
    }
    byProvider.set(id, {
      id,
      company: id,
      kind: entry.kind,
      label: entry.plan ?? id,
      ...(entry.plan ? { plan: entry.plan } : {}),
      source: "management",
      accounts: [{ ref: entry.ref, label: entry.label, status: entry.status }],
      models: [...entry.models],
    });
  };

  try {
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    for (const credential of Object.values(store.profiles ?? {})) {
      if (!isVirtualAccountCredential(credential)) {
        continue;
      }
      if (
        credential.via.adapter.trim().toLowerCase() !== key &&
        !credential.via.connectionProfileId.toLowerCase().startsWith(`${key}:`)
      ) {
        continue;
      }
      const status =
        credential.display?.status === "disabled_upstream"
          ? "disabled"
          : credential.display?.status === "sign_in_failed"
            ? "needs-sign-in"
            : "active";
      addEntry({
        provider: credential.provider,
        kind: credential.accountKind,
        ref: credential.via.ref,
        label: credential.metadata?.displayName?.trim() || credential.display?.email || credential.via.prefix,
        plan: credential.display?.plan,
        status,
        models: credential.servedModels,
      });
    }
  } catch {
    // Fail-open when store is unavailable.
  }

  for (const snap of getAdapterSnapshots(routerProvider) ?? []) {
    const status =
      snap.display?.status === "disabled_upstream"
        ? "disabled"
        : snap.display?.status === "sign_in_failed"
          ? "needs-sign-in"
          : "active";
    addEntry({
      provider: snap.provider,
      kind: snap.accountKind,
      ref: snap.ref,
      label: snap.display?.email || snap.prefix || snap.ref,
      plan: snap.display?.plan,
      status,
      models: snap.servedModels,
    });
  }
  const out = [...byProvider.values()];
  return out.length > 0 ? out : undefined;
}

const defaultDeps: WhoamiServedByDeps = {
  readTail: async (sessionKey, meta) => {
    const file = await resolveSessionFile(meta, sessionKey);
    return file ? readTranscriptTailText(file) : undefined;
  },
  getUpstreams: virtualAccountUpstreamsFor,
};

/** The newest assistant message in transcript text that carries a valid router trace, with its router. */
export function latestRoutedTurn(tail: string): { router: string; trace: CliProxyRouterTrace } | undefined {
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    // Cheap filter first: only an assistant message can end the walk.
    if (!line.includes('"assistant"')) {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || (entry as { type?: unknown }).type !== "message") {
      continue;
    }
    const message = (entry as { message?: unknown }).message as
      | { role?: unknown; provider?: unknown; routerTrace?: unknown }
      | undefined;
    if (!message || typeof message !== "object" || message.role !== "assistant") {
      continue;
    }
    if (!isCliProxyRouterTrace(message.routerTrace)) {
      // A wrapper-built error turn carries no trace and serves nothing: look past it. Any other turn without a trace
      // (a direct provider's, say) is the latest served one, so no router account served it (review-768 P3-1).
      if ((message as { stopReason?: unknown }).stopReason === "error") {
        continue;
      }
      return undefined;
    }
    const router = typeof message.provider === "string" ? message.provider.trim() : "";
    if (!router) {
      continue;
    }
    return {
      router,
      trace: { authIndex: message.routerTrace.authIndex, requestId: message.routerTrace.requestId },
    };
  }
  return undefined;
}

/** How whoami names the router account `ref`: its label, or for a sandboxed session its plan and number. */
export function routerAccountWords(
  upstreams: readonly RouterUpstream[] | undefined,
  ref: string,
  sandboxed: boolean,
): { account: string; plan?: string } {
  if (!upstreams || upstreams.every((upstream) => upstream.accounts.length === 0)) {
    return { account: ACCOUNT_NOT_REPORTED };
  }
  for (const upstream of upstreams) {
    const index = upstream.accounts.findIndex((account) => account.ref === ref);
    if (index < 0) {
      continue;
    }
    const plan = upstream.plan;
    const planWords = plan ?? upstream.label;
    const label = upstream.accounts[index].label;
    const account = sandboxed || !label ? `${planWords} account ${index + 1}` : label;
    return { account, ...(plan ? { plan } : {}) };
  }
  return { account: ACCOUNT_NO_LONGER_LISTED };
}

/** `servedBy` for whoami, or undefined when the session has no routed turn in reach or anything fails. */
export async function readWhoamiServedBy(
  params: { sessionKey: string; meta: SessionMeta | undefined; sandboxed: boolean },
  deps: WhoamiServedByDeps = defaultDeps,
): Promise<WhoamiServedBy | undefined> {
  try {
    if (!params.sessionKey || !params.meta) {
      return undefined;
    }
    const tail = await deps.readTail(params.sessionKey, params.meta);
    if (!tail) {
      return undefined;
    }
    const turn = latestRoutedTurn(tail);
    if (!turn) {
      return undefined;
    }
    const ref = turn.trace.authIndex;
    const words = routerAccountWords(deps.getUpstreams(turn.router), ref, params.sandboxed);
    // A sandboxed session gets no ref: it is a hash of the account's file, which an email can be matched to offline.
    return params.sandboxed ? { router: turn.router, ...words } : { router: turn.router, ref, ...words };
  } catch {
    return undefined;
  }
}
