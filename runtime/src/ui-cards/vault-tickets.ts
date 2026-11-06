import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { VAULT_CAPTURE_TTL_MS } from "../vault/capture.js";

/**
 * Capture tickets and staged values for a card's vault fields (private-repo/1p/plans/ui-cards/,
 * DESIGN section 7, lane vault-field).
 *
 * A ticket is the right to stage one secret for one vault field of one card in
 * one session. The runtime mints it when the card's owner reads the open card
 * (`ui.cards.get`); it never enters the transcript or a tool result. It has two
 * parts: a public id (`vt_` and 20 base32 characters), which is what a press
 * carries in its values, and a secret, which only the capture route accepts.
 * The browser posts the value to the existing capture route with the whole
 * ticket (`PUT /__jobs__/vault/capture/<ticket>`) and the runtime stages it
 * here, in this process's memory, keyed by the ticket: nothing is in the vault
 * yet. The accepted press takes the staged value out (single use) and the
 * acceptor promotes it through the hardened capture path (`vault/user-prompt-vault.ts`).
 *
 * Lifetimes, both borrowed rather than restated: a ticket lives as long as an
 * in-memory secret lives for the card's agent (`ttlForAgent`, the
 * TTLs of 2026-05-13: 24 hours for an owner agent, one hour otherwise; the
 * caller supplies it), and a staged value lives at most `VAULT_CAPTURE_TTL_MS`
 * (two minutes, the capture window the vault route already uses) and never past
 * its ticket. A staged value is zeroed when it expires, when it is replaced by
 * a later staging, when its press is refused, when the card is dismissed,
 * reopened or answered, and when the card's session goes. A restart wipes all
 * of it, which is safe: the owner's next read mints new tickets.
 *
 * One store per PROCESS, like the vault's own capture store: the HTTP route
 * that stages and the cards runtime that promotes may sit in different module
 * graphs (`vault/capture.ts` explains why).
 */

/** The prefix that tells the capture route a card ticket from a capture nonce (`capture:`). */
export const CARD_VAULT_TICKET_PREFIX = "card:";

/** The public half of a ticket: what a press carries for a vault field. */
export const CARD_VAULT_TICKET_ID_PATTERN = /^vt_[a-z2-7]{20}$/;

const TICKET_RE = /^card:(vt_[a-z2-7]{20})\.([A-Za-z0-9_-]{43})$/;
const BASE32_LOWER = "abcdefghijklmnopqrstuvwxyz234567";
const MAX_TICKETS = 2048;
const MAX_STAGED = 64;

/** What the card's owner receives for each vault field of an open card. */
export type CardVaultTicketGrant = {
  /** The `<name>` of the field's `/__vault/<name>` binding. */
  name: string;
  path: string;
  /** The public id the press carries under the field's key. */
  ticketId: string;
  /** The capability the capture route takes. Owner only, never in the transcript. */
  ticket: string;
  expiresAt: number;
};

/** The card facts a ticket is bound to. */
export type CardVaultTicketScope = {
  uiId: string;
  sessionKey: string;
  round: number;
  revision: number;
};

export type CardVaultStageRefusal = "ticket_invalid" | "ticket_used" | "ticket_expired" | "too_many";

export type CardVaultStageResult =
  | { ok: true; ticketId: string; name: string; expiresAt: number }
  | { ok: false; reason: CardVaultStageRefusal; message: string };

export type CardVaultTakeRefusal =
  | "ticket_invalid"
  | "ticket_used"
  | "ticket_expired"
  | "wrong_card"
  | "wrong_field"
  | "wrong_session"
  | "stale_card"
  | "not_staged";

export type CardVaultTakeResult =
  | { ok: true; ticketId: string; name: string; material: Buffer; persist: boolean }
  | { ok: false; reason: CardVaultTakeRefusal; message: string };

type Staged = {
  material: Buffer;
  persist: boolean;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout> | null;
};

type TicketRecord = CardVaultTicketScope & {
  ticketId: string;
  ticket: string;
  secretHash: Buffer;
  name: string;
  expiresAt: number;
  used: boolean;
  staged: Staged | null;
};

function hash(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function newTicketId(): string {
  const bytes = randomBytes(20);
  let out = "vt_";
  for (const byte of bytes) {
    // 32 divides 256, so a byte masked to five bits is unbiased.
    out += BASE32_LOWER[byte & 31];
  }
  return out;
}

export function isCardVaultTicket(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(CARD_VAULT_TICKET_PREFIX);
}

export function isCardVaultTicketId(value: unknown): value is string {
  return typeof value === "string" && CARD_VAULT_TICKET_ID_PATTERN.test(value);
}

const STAGE_MESSAGES: Record<CardVaultStageRefusal, string> = {
  ticket_invalid: "This vault field's ticket is not valid. Reload the card and enter the secret again.",
  ticket_used: "This vault field has been answered already.",
  ticket_expired: "This vault field's ticket has expired. Reload the card and enter the secret again.",
  too_many: "Too many secrets are waiting to be saved. Try again in a moment.",
};

const TAKE_MESSAGES: Record<CardVaultTakeRefusal, string> = {
  ticket_invalid: "A secret in this answer has no valid ticket. Enter it again.",
  ticket_used: "A secret in this answer was used already. Enter it again.",
  ticket_expired: "A secret in this answer expired before the answer arrived. Enter it again.",
  wrong_card: "A secret in this answer belongs to another card.",
  wrong_field: "A secret in this answer belongs to another field.",
  wrong_session: "A secret in this answer belongs to another chat.",
  stale_card: "The card changed after the secret was entered. Enter it again.",
  not_staged: "A secret in this answer did not reach the vault in time. Enter it again.",
};

export class CardVaultTickets {
  readonly #byId = new Map<string, TicketRecord>();
  /** `uiId \0 name` to the field's current ticket id. */
  readonly #byField = new Map<string, string>();
  readonly #now: () => number;
  readonly #stagedTtlMs: number;
  readonly #maxTickets: number;
  readonly #maxStaged: number;

  constructor(options: { now?: () => number; stagedTtlMs?: number; maxTickets?: number; maxStaged?: number } = {}) {
    this.#now = options.now ?? Date.now;
    // A staged value lives this long at most: the vault capture window.
    this.#stagedTtlMs = options.stagedTtlMs ?? VAULT_CAPTURE_TTL_MS;
    this.#maxTickets = options.maxTickets ?? MAX_TICKETS;
    this.#maxStaged = options.maxStaged ?? MAX_STAGED;
  }

  /**
   * The live ticket for each named vault field of an open card, minting what is
   * missing: a field whose ticket was used, has expired, or was minted for an
   * earlier round or revision gets a new one. Calling it again returns the same
   * tickets, so a second tab and a reload see what the first one saw.
   */
  issue(scope: CardVaultTicketScope, names: readonly string[], ttlMs: number): CardVaultTicketGrant[] {
    this.prune();
    const grants: CardVaultTicketGrant[] = [];
    for (const name of names) {
      const key = fieldKey(scope.uiId, name);
      const currentId = this.#byField.get(key);
      const current = currentId ? this.#byId.get(currentId) : undefined;
      if (
        current &&
        !current.used &&
        current.round === scope.round &&
        current.revision === scope.revision &&
        current.sessionKey === scope.sessionKey
      ) {
        grants.push(grantOf(current));
        continue;
      }
      if (current) {
        this.#drop(current);
      }
      if (this.#byId.size >= this.#maxTickets && !this.#evictOldestUnstaged()) {
        // Full of tickets that hold staged values: mint nothing, and the field says it is not connected.
        continue;
      }
      const ticketId = newTicketId();
      const secret = randomBytes(32).toString("base64url"); // secret-scan-ok: generated per ticket, never a literal
      const ticket = `${CARD_VAULT_TICKET_PREFIX}${ticketId}.${secret}`; // secret-scan-ok
      const record: TicketRecord = {
        ...scope,
        ticketId,
        ticket,
        secretHash: hash(secret),
        name,
        expiresAt: this.#now() + ttlMs,
        used: false,
        staged: null,
      };
      this.#byId.set(ticketId, record);
      this.#byField.set(key, ticketId);
      grants.push(grantOf(record));
    }
    return grants;
  }

  /**
   * Stage a value under a ticket. The material is copied; the caller zeroes its
   * own buffer. A later staging under the same ticket replaces (and zeroes) the
   * earlier one; nothing reaches the vault here.
   */
  stage(ticket: string, material: Uint8Array, options: { persist: boolean }): CardVaultStageResult {
    // Found before the sweep, so an expired ticket is refused as expired rather than unknown.
    const record = this.#match(ticket);
    this.#prune(record);
    if (!record) {
      return stageRefusal("ticket_invalid");
    }
    if (record.used) {
      return stageRefusal("ticket_used");
    }
    if (record.expiresAt <= this.#now()) {
      this.#drop(record);
      return stageRefusal("ticket_expired");
    }
    if (!record.staged && this.#stagedCount() >= this.#maxStaged) {
      return stageRefusal("too_many");
    }
    this.#unstage(record);
    const expiresAt = Math.min(this.#now() + this.#stagedTtlMs, record.expiresAt);
    const staged: Staged = { material: Buffer.from(material), persist: options.persist, expiresAt, timer: null };
    // Zeroed on time even when nothing else touches the store; never keeps the process alive.
    staged.timer = setTimeout(
      () => {
        if (record.staged === staged) {
          this.#unstage(record);
        }
      },
      Math.max(0, expiresAt - this.#now()),
    );
    staged.timer.unref?.();
    record.staged = staged;
    return { ok: true, ticketId: record.ticketId, name: record.name, expiresAt };
  }

  /**
   * Take a staged value out for promotion, checking the ticket against the
   * press: the card, the field, the session, the round and revision. The ticket
   * is used from this moment, whatever the vault then says: one ticket, at most
   * one vault write. The caller owns (and zeroes) the returned material.
   */
  take(ticketId: string, expect: CardVaultTicketScope & { name: string }): CardVaultTakeResult {
    const record = isCardVaultTicketId(ticketId) ? this.#byId.get(ticketId) : undefined;
    this.#prune(record);
    if (!record) {
      return takeRefusal("ticket_invalid");
    }
    if (record.uiId !== expect.uiId) {
      return takeRefusal("wrong_card");
    }
    if (record.name.toLowerCase() !== expect.name.toLowerCase()) {
      return takeRefusal("wrong_field");
    }
    if (record.sessionKey !== expect.sessionKey) {
      return takeRefusal("wrong_session");
    }
    if (record.used) {
      return takeRefusal("ticket_used");
    }
    if (record.expiresAt <= this.#now()) {
      this.#drop(record);
      return takeRefusal("ticket_expired");
    }
    if (record.round !== expect.round || record.revision !== expect.revision) {
      this.#drop(record);
      return takeRefusal("stale_card");
    }
    const staged = record.staged;
    record.used = true;
    if (!staged || staged.expiresAt <= this.#now()) {
      this.#unstage(record);
      return takeRefusal("not_staged");
    }
    if (staged.timer) {
      clearTimeout(staged.timer);
    }
    record.staged = null;
    return {
      ok: true,
      ticketId: record.ticketId,
      name: record.name,
      material: staged.material,
      persist: staged.persist,
    };
  }

  /** Zero every value staged for a card; its tickets stay (a refused press: enter it again). */
  discardStaged(uiId: string): number {
    let discarded = 0;
    for (const record of this.#byId.values()) {
      if (record.uiId === uiId && record.staged) {
        this.#unstage(record);
        discarded += 1;
      }
    }
    return discarded;
  }

  /**
   * After a card moved: keep only the tickets of its current round and
   * revision, and only while it is open or being answered. Everything else
   * (a dismissed, answered or reopened card, an updated revision) is dropped
   * with its staged value.
   */
  settleCard(card: CardVaultTicketScope & { state: string }): number {
    const live = card.state === "open" || card.state === "pending";
    let dropped = 0;
    for (const record of this.#byId.values()) {
      if (record.uiId !== card.uiId) {
        continue;
      }
      if (
        live &&
        record.round === card.round &&
        record.revision === card.revision &&
        record.sessionKey === card.sessionKey
      ) {
        continue;
      }
      this.#drop(record);
      dropped += 1;
    }
    return dropped;
  }

  /** Drop every ticket of a session, or of one card, with its staged value; `keepUiIds` spares the cards named. */
  dropWhere(match: { sessionKey?: string; uiId?: string; keepUiIds?: ReadonlySet<string> }): number {
    let dropped = 0;
    for (const record of this.#byId.values()) {
      if (
        (match.sessionKey !== undefined && record.sessionKey !== match.sessionKey) ||
        (match.uiId !== undefined && record.uiId !== match.uiId) ||
        match.keepUiIds?.has(record.uiId)
      ) {
        continue;
      }
      this.#drop(record);
      dropped += 1;
    }
    return dropped;
  }

  /** Expired tickets and expired staged values go. */
  prune(): void {
    this.#prune(undefined);
  }

  /** The sweep, sparing the record the caller is about to answer for. */
  #prune(spare: TicketRecord | undefined): void {
    const now = this.#now();
    for (const record of this.#byId.values()) {
      if (record === spare) {
        continue;
      }
      if (record.expiresAt <= now) {
        this.#drop(record);
      } else if (record.staged && record.staged.expiresAt <= now) {
        this.#unstage(record);
      }
    }
  }

  /** For tests and diagnostics: how many tickets and staged values are held. */
  get size(): { tickets: number; staged: number } {
    return { tickets: this.#byId.size, staged: this.#stagedCount() };
  }

  #match(ticket: string): TicketRecord | undefined {
    const parts = TICKET_RE.exec(ticket);
    if (!parts) {
      return undefined;
    }
    const record = this.#byId.get(parts[1]);
    if (!record) {
      return undefined;
    }
    const presented = hash(parts[2]);
    return timingSafeEqual(presented, record.secretHash) ? record : undefined;
  }

  /**
   * Make room for the card the person is looking at: drop the ticket nearest
   * its expiry that holds nothing staged. Its card asks to be reloaded if it
   * is used again, and a reload mints a new one. A ticket holding a staged
   * value is never evicted.
   */
  #evictOldestUnstaged(): boolean {
    let oldest: TicketRecord | undefined;
    for (const record of this.#byId.values()) {
      if (!record.staged && (!oldest || record.expiresAt < oldest.expiresAt)) {
        oldest = record;
      }
    }
    if (!oldest) {
      return false;
    }
    this.#drop(oldest);
    return true;
  }

  #stagedCount(): number {
    let count = 0;
    for (const record of this.#byId.values()) {
      if (record.staged) {
        count += 1;
      }
    }
    return count;
  }

  #unstage(record: TicketRecord): void {
    const staged = record.staged;
    if (!staged) {
      return;
    }
    if (staged.timer) {
      clearTimeout(staged.timer);
    }
    staged.material.fill(0);
    record.staged = null;
  }

  #drop(record: TicketRecord): void {
    this.#unstage(record);
    this.#byId.delete(record.ticketId);
    const key = fieldKey(record.uiId, record.name);
    if (this.#byField.get(key) === record.ticketId) {
      this.#byField.delete(key);
    }
  }
}

function fieldKey(uiId: string, name: string): string {
  return `${uiId}\u0000${name.toLowerCase()}`;
}

function grantOf(record: TicketRecord): CardVaultTicketGrant {
  return {
    name: record.name,
    path: `/__vault/${record.name}`,
    ticketId: record.ticketId,
    ticket: record.ticket,
    expiresAt: record.expiresAt,
  };
}

function stageRefusal(reason: CardVaultStageRefusal): CardVaultStageResult {
  return { ok: false, reason, message: STAGE_MESSAGES[reason] };
}

function takeRefusal(reason: CardVaultTakeRefusal): CardVaultTakeResult {
  return { ok: false, reason, message: TAKE_MESSAGES[reason] };
}

/**
 * The process's one ticket store: the capture route stages into it, the cards
 * runtime issues and takes. Created on first use, so importing this module
 * (the capture route does, on every request path) evaluates nothing.
 */
export function getCardVaultTickets(): CardVaultTickets {
  return resolveGlobalSingleton<CardVaultTickets>(
    Symbol.for("player-one.ui-cards.vault-tickets"),
    () => new CardVaultTickets(),
  );
}
