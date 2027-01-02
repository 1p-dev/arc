/**
 * The browser half of a card's vault field (private-repo/1p/plans/ui-cards/, DESIGN 7, lane
 * vault-field). The runtime hands the card's owner one capture ticket per
 * vault field on `ui.cards.get` (`vaultTickets`, never in the transcript). A
 * field's `captureSecret({ name, value, persist })` stages the value on the
 * vault's own capture route with that ticket in place of a capture nonce:
 *
 *   PUT /__jobs__/vault/capture/<ticket>[?persist=1]   (Bearer, application/octet-stream)
 *   -> { staged: { ticketId, name, expiresAt } }
 *
 * Nothing is in the vault yet: the card's accepted answer promotes it. The
 * answer waits for every staging the submit started (`settle`), carries each
 * field's ticket id under `__vault/<name>` and never the value, and is not
 * sent at all when a staging failed; the server's reason is what the card
 * shows. The value lives only in the request body: it is not kept here.
 */
import { useCallback, useMemo, useRef } from "react";
import type { CaptureSecret } from "../components/contract";
import type { CardRecord } from "../host/cardRecord";
import { rememberVaultAgain } from "./vault-again";

/** One vault field's ticket, as `ui.cards.get` returns it to the card's owner. */
export type CardVaultTicket = { name: string; path: string; ticketId: string; ticket: string; expiresAt: number };

/** The prefix of a vault field's key in a press's values: the bound path without its leading slash. */
export const VAULT_VALUE_PREFIX = "__vault/";

const TICKET_ID = /^vt_[a-z2-7]{20}$/;

/** The record's tickets, checked: anything malformed is ignored, so a field without one says it is not connected. */
export function readVaultTickets(record: CardRecord | null): CardVaultTicket[] {
  const raw = (record as (CardRecord & { vaultTickets?: unknown }) | null)?.vaultTickets;
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is CardVaultTicket => {
    const t = entry as Partial<CardVaultTicket> | null;
    return (
      Boolean(t) &&
      typeof t!.name === "string" &&
      typeof t!.ticket === "string" &&
      t!.ticket.startsWith("card:") &&
      typeof t!.ticketId === "string" &&
      TICKET_ID.test(t!.ticketId) &&
      typeof t!.expiresAt === "number"
    );
  });
}

function reasonOf(payload: unknown, status: number): string {
  const message = (payload as { message?: unknown } | null)?.message;
  return typeof message === "string" && message.trim() ? message : `The vault did not take the secret (${status}).`;
}

/** Stage one value against its ticket on the capture route; resolves with what the press will carry, or throws the server's reason. */
export async function stageCardSecret(params: {
  baseUrl: string;
  token: string;
  ticket: string;
  value: string;
  persist: boolean;
}): Promise<{ ticketId: string; name: string; expiresAt: number }> {
  const response = await fetch(`${params.baseUrl}/__jobs__/vault/capture/${encodeURIComponent(params.ticket)}${params.persist ? "?persist=1" : ""}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${params.token}`,
      "Content-Type": "application/octet-stream",
    },
    body: new Blob([params.value], { type: "application/octet-stream" }),
  });
  const payload = (await response.json().catch(() => null)) as { staged?: { ticketId?: unknown; name?: unknown; expiresAt?: unknown } } | null;
  const staged = payload?.staged;
  if (!response.ok || !staged || typeof staged.ticketId !== "string" || typeof staged.name !== "string") {
    throw new Error(reasonOf(payload, response.status));
  }
  return { ticketId: staged.ticketId, name: staged.name, expiresAt: typeof staged.expiresAt === "number" ? staged.expiresAt : 0 };
}

export type VaultSettlement = { ok: true; values: Record<string, string> } | { ok: false; message: string };

type HttpGateway = { httpBaseUrl: string; token: string };

/**
 * The mount's capture service: `captureSecret` for the card's vault fields
 * and `settle()` for the answer, which waits for every staging in flight and
 * returns the ticket ids to carry (only the current record's tickets: a card
 * that moved on has new ones), or the first failure's reason.
 */
export function useCardVaultCapture(gateway: HttpGateway, record: CardRecord | null) {
  const recordRef = useRef(record);
  recordRef.current = record;
  const inflight = useRef(new Set<Promise<void>>());
  const staged = useRef(new Map<string, string>());
  const failures = useRef<string[]>([]);

  const captureSecret = useCallback<CaptureSecret>( // secret-scan-ok: the capture function
    ({ name, value, persist }) => {
      const ticket = readVaultTickets(recordRef.current).find((entry) => entry.name.toLowerCase() === name.toLowerCase());
      const attempt = (async () => {
        if (!ticket) throw new Error("This field cannot reach the vault right now. Reload the card and enter the secret again.");
        const baseUrl = gateway.httpBaseUrl;
        const token = gateway.token; // secret-scan-ok: the connection's own bearer, read at the call
        if (!baseUrl || !token) throw new Error("Reconnect to the runtime to save this secret.");
        const result = await stageCardSecret({ baseUrl, token, ticket: ticket.ticket, value, persist: Boolean(persist) });
        staged.current.set(ticket.name, result.ticketId);
      })();
      const tracked: Promise<void> = attempt.then(
        () => undefined,
        (error: unknown) => {
          const current = recordRef.current;
          if (current) rememberVaultAgain(current.uiId, current.round, current.revision, [ticket?.name ?? name]);
          failures.current.push(error instanceof Error ? error.message : String(error));
        },
      );
      inflight.current.add(tracked);
      void tracked.finally(() => inflight.current.delete(tracked));
      return attempt;
    },
    [gateway],
  );

  const settle = useCallback(async (): Promise<VaultSettlement> => {
    while (inflight.current.size > 0) {
      await Promise.all([...inflight.current]);
    }
    const failed = failures.current.splice(0);
    if (failed.length > 0) {
      // What did stage stays staged on this mount; if the card moves before retry, those fields must also ask again.
      const current = recordRef.current;
      if (current && staged.current.size > 0) rememberVaultAgain(current.uiId, current.round, current.revision, [...staged.current.keys()]);
      return { ok: false, message: failed[0] };
    }
    const current = new Set(readVaultTickets(recordRef.current).map((entry) => entry.ticketId));
    const values: Record<string, string> = {};
    for (const [name, ticketId] of staged.current) {
      if (current.has(ticketId)) values[`${VAULT_VALUE_PREFIX}${name}`] = ticketId;
    }
    staged.current.clear();
    return { ok: true, values };
  }, []);

  return useMemo(() => ({ captureSecret, settle }), [captureSecret, settle]);
}
