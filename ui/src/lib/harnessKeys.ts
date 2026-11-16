import { useCallback, useEffect, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { isMcpScope } from "@/lib/apiKeyScopes";

/**
 * Harness keys as the MCP page and the API keys MCP tab need them: the
 * redacted records `apikeys.list` returns, and the key the page is holding.
 *
 * A key's secret exists in plaintext only in the answer to `apikeys.create` or
 * `apikeys.reissue`, or when the operator pastes one they saved: the store
 * keeps only its SHA-256. The page keeps a held key in React state and nowhere
 * else, never in localStorage or sessionStorage, so it is gone once the page
 * is left.
 */

/** A redacted key record, as `apikeys.list`, `apikeys.create` and `apikeys.reissue` return it. */
export type HarnessKeyRecord = {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  /** The contact a harness key speaks as; null on every other key. */
  contactId?: string | null;
};

/** What `apikeys.create` and `apikeys.reissue` answer: the plaintext token top-level, beside the record. */
export type HarnessKeyIssued = { record: HarnessKeyRecord; token: string; contactId?: string };

/** A key whose secret the page holds, and how it came to hold it. */
export type HeldHarnessKey = {
  record: HarnessKeyRecord;
  token: string;
  how: "created" | "pasted" | "reissued";
};

export function isHarnessKey(key: Pick<HarnessKeyRecord, "scopes">): boolean {
  return key.scopes.some(isMcpScope);
}

/** Not revoked and not expired: a key a harness can still connect with. */
export function isLiveKey(key: Pick<HarnessKeyRecord, "revokedAt" | "expiresAt">, nowMs = Date.now()): boolean {
  return key.revokedAt === null && (key.expiresAt === null || key.expiresAt > nowMs);
}

/** The key as it may be shown: the stored display prefix and dots. */
export function maskHarnessKey(held: Pick<HeldHarnessKey, "record" | "token">): string {
  const prefix = held.record.keyPrefix || held.token.slice(0, 12);
  return `${prefix}••••••••`;
}

/**
 * A secret inside a block of text: masked on screen until revealed, always
 * copied in full. `onCopied` is told when a block carrying it is copied, so
 * the page knows the operator has the key somewhere.
 */
export type KeySecret = { value: string; masked: string; revealed: boolean; onCopied?: () => void };

/** How a held key shows inside the blocks that carry it. */
export function heldKeySecret(
  held: HeldHarnessKey | null,
  revealed: boolean,
  onCopied?: () => void,
): KeySecret | undefined {
  return held ? { value: held.token, masked: maskHarnessKey(held), revealed, onCopied } : undefined;
}

/**
 * Said before the page, or the key dialog, is left while a key just created or
 * reissued has not been copied anywhere: its secret cannot be shown again
 * (operator, 2026-09-24: "add the warning").
 */
export const UNSAVED_HARNESS_KEY_WARNING =
  "Your new key has not been copied anywhere. Leave now and it cannot be shown again (you could only reissue it). Leave anyway?";

/**
 * Whether a pasted value is plausibly the secret of this key: it starts with
 * the key's stored display prefix and is longer than it. A mistyped or wrong
 * key is caught here, before every prompt on the page carries it.
 */
export function pastedKeyMatches(record: Pick<HarnessKeyRecord, "keyPrefix">, value: string): boolean {
  return Boolean(record.keyPrefix) && value.startsWith(record.keyPrefix) && value.length > record.keyPrefix.length + 16;
}

/**
 * The instance's live harness keys, newest first, kept current by the
 * runtime's `apikeys.changed` broadcast.
 */
export function useLiveHarnessKeys(): { keys: HarnessKeyRecord[] | null; error: string | null; refresh: () => void } {
  const gw = useGateway();
  const [keys, setKeys] = useState<HarnessKeyRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    void gw
      .request("apikeys.list", {})
      .then((res) => {
        if (!res.ok) throw new Error(res.error?.message ?? "apikeys.list failed");
        const all = ((res.payload ?? {}) as { keys?: HarnessKeyRecord[] }).keys;
        const live = (Array.isArray(all) ? all : []).filter((key) => isHarnessKey(key) && isLiveKey(key));
        setKeys(live.sort((a, b) => b.createdAt - a.createdAt));
        setError(null);
      })
      .catch((err: unknown) => {
        setKeys((current) => current ?? []);
        setError(err instanceof Error ? err.message : String(err));
      });
  }, [gw]);

  useEffect(() => {
    refresh();
    return gw.on("apikeys.changed", refresh);
  }, [gw, refresh]);

  return { keys, error, refresh };
}

/** The key picker's choice for making a new key. */
export const NEW_KEY_CHOICE = "new";

/**
 * Which key the page is using, and every secret it holds, by key id: a key
 * just created or reissued, or one the operator pasted. Switching to another
 * key and back finds the secret still held; leaving the page drops them all.
 * The choice is `""` until the operator picks, `NEW_KEY_CHOICE` or a key id.
 */
export function useHarnessKeyChoice(initial = "") {
  const [choice, setChoiceState] = useState(initial);
  const [heldById, setHeldById] = useState<ReadonlyMap<string, HeldHarnessKey>>(() => new Map());
  const [revealed, setRevealed] = useState(false);
  // Keys whose secret the operator has copied: the key itself, or a prompt or
  // command carrying it. A pasted key is theirs already and never counts.
  const [copiedIds, setCopiedIds] = useState<ReadonlySet<string>>(() => new Set());

  const setChoice = useCallback((next: string) => {
    setChoiceState(next);
    setRevealed(false);
  }, []);

  const hold = useCallback((key: HeldHarnessKey) => {
    setHeldById((current) => new Map(current).set(key.record.id, key));
    // A second reissue is a new secret, not yet copied anywhere.
    setCopiedIds((current) => {
      if (!current.has(key.record.id)) return current;
      const next = new Set(current);
      next.delete(key.record.id);
      return next;
    });
    setChoiceState(key.record.id);
    setRevealed(false);
  }, []);

  const markHeldCopied = useCallback(() => {
    setCopiedIds((current) =>
      heldById.has(choice) && !current.has(choice) ? new Set(current).add(choice) : current,
    );
  }, [choice, heldById]);

  return {
    choice,
    setChoice,
    /** The held key for the current choice, when the page has its secret. */
    held: heldById.get(choice) ?? null,
    hold,
    /** Records of every held key, for a list that has not caught up with a key just made. */
    heldRecords: [...heldById.values()].map((key) => key.record),
    revealed,
    setRevealed,
    /** The operator copied the held key, or a block carrying it. */
    markHeldCopied,
    /** A key just created or reissued is held and has not been copied anywhere. */
    unsavedKey: [...heldById.values()].some((key) => key.how !== "pasted" && !copiedIds.has(key.record.id)),
  };
}

export type HarnessKeyChoice = ReturnType<typeof useHarnessKeyChoice>;

/**
 * The existing key the page has chosen but holds no secret for, or null: no key
 * is chosen, a new one is being made, or the chosen key's secret is held. It
 * lets a tab that is not Access say which key is chosen and why its prompts
 * still say `<your key>`, rather than looking as if nothing had been chosen.
 */
export function chosenKeyWithoutSecret(
  choice: Pick<HarnessKeyChoice, "choice" | "held" | "heldRecords">,
  keys: readonly HarnessKeyRecord[] | null,
): HarnessKeyRecord | null {
  if (choice.held || !choice.choice || choice.choice === NEW_KEY_CHOICE) return null;
  return [...choice.heldRecords, ...(keys ?? [])].find((key) => key.id === choice.choice) ?? null;
}
