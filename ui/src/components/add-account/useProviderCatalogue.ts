import { useEffect, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import {
  memoryAccountsApi,
  type ConnectedMemory,
  type MemoryAccount,
  type MemoryProviderChoice,
} from "@/gateway/memoryAccountsApi";
import { parseConnectableProviders, type ConnectableProvider } from "@/lib/providerConnectCards";
import type { ConnectedAccount } from "./catalogue";

/**
 * The connectable list (`providers.available`): the generic cards, the
 * catalogue's notes, links and kinds, and what a new account would serve and
 * bill. Read once per mount (the chooser and the connect step mount afresh each
 * time the dialog opens), so a client object that changes identity between
 * renders cannot read it in a loop. A failed read leaves the hand-written cards
 * alone; `loaded` says the answer, or its failure, is in.
 */
export function useConnectableProviders(enabled = true): {
  rows: ConnectableProvider[];
  loaded: boolean;
  failed: boolean;
} {
  const gw = useGateway();
  const gwRef = useRef(gw);
  gwRef.current = gw;
  const [state, setState] = useState<{ rows: ConnectableProvider[]; loaded: boolean; failed: boolean }>({
    rows: [],
    loaded: !enabled,
    failed: false,
  });
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void (async () => {
      let rows: ConnectableProvider[] | undefined;
      let failed = false;
      try {
        const res = await gwRef.current.request("providers.available", {});
        if (res?.ok) rows = parseConnectableProviders(res.payload);
        else failed = true;
      } catch {
        // Keep the hand-written cards, and surface failure so connect warnings do not go silently missing.
        failed = true;
      }
      if (!cancelled) setState((prev) => ({ rows: rows ?? prev.rows, loaded: true, failed }));
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return state;
}

/**
 * The accounts already stored (`onboard.status`), so a card can say it is
 * connected. Read once per mount; a failed read says nothing is, which only
 * leaves the tags off.
 */
export function useConnectedAccounts(enabled = true): ConnectedAccount[] {
  const gw = useGateway();
  const gwRef = useRef(gw);
  gwRef.current = gw;
  const [accounts, setAccounts] = useState<ConnectedAccount[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await gwRef.current.request("onboard.status", {});
        const rows = res?.ok ? (res.payload as { providers?: unknown } | undefined)?.providers : undefined;
        if (cancelled || !Array.isArray(rows)) return;
        setAccounts(
          rows.flatMap((row): ConnectedAccount[] => {
            const fields = row as {
              provider?: unknown;
              type?: unknown;
              via?: unknown;
              accountKind?: unknown;
              account?: { profileSource?: unknown } | null;
            } | null;
            const provider = fields?.provider;
            if (typeof provider !== "string") return [];
            const type = fields.type;
            const viaRouter = typeof fields.via === "object" && fields.via !== null;
            const profileSource = fields.account?.profileSource;
            const accountKind = fields.accountKind;
            return [
              {
                provider,
                ...(typeof type === "string" ? { type } : {}),
                ...(viaRouter ? { viaRouter } : {}),
                ...(viaRouter && typeof profileSource === "string" ? { profileSource } : {}),
                ...(viaRouter && typeof accountKind === "string" ? { accountKind } : {}),
              },
            ];
          }),
        );
      } catch {
        // No tags.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return accounts;
}

type MemoryCatalogue = {
  providers: MemoryProviderChoice[];
  accounts: MemoryAccount[];
  memories: ConnectedMemory[];
  loaded: boolean;
};

/**
 * The memory providers an account can be added for, the memory accounts
 * there are and the memories connected from them (`memory_accounts.list`), so
 * the Memory Accounts modal has its cards, a card can say it is connected, and a memory
 * an account's new key did not reach is named with its ref and connected again
 * from its space. Read once per mount when enabled; a failed read leaves the list empty.
 */
export function useMemoryProviderCatalogue(enabled = true): MemoryCatalogue {
  const gw = useGateway();
  const gwRef = useRef(gw);
  gwRef.current = gw;
  const [state, setState] = useState<MemoryCatalogue>({ providers: [], accounts: [], memories: [], loaded: !enabled });
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void memoryAccountsApi
      .list(gwRef.current)
      .then((answer) => {
        if (!cancelled) {
          setState({
            providers: answer.providers ?? [],
            accounts: answer.accounts ?? [],
            memories: answer.memories ?? [],
            loaded: true,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState((prev) => ({ ...prev, loaded: true }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return state;
}
