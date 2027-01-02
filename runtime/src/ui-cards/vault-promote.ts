import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { VaultService } from "../vault/service.js";
import type { VaultAuthorizationContext, VaultItemKind, VaultRef } from "../vault/types.js";
import type { SaveUserPromptVaultCredentialInput, SavedUserPromptVaultCredential } from "../vault/user-prompt-vault.js";
import {
  type AcceptUiResponseInput,
  type AcceptUiResponseResult,
  normalizeUiResponse,
  type UiResponseAcceptor,
  type UiResponseRefusal,
} from "./accept.js";
import { normalizeChoiceValues } from "./card-values.js";
import { composeUiResponseText } from "./compose.js";
import { offeredFiles } from "./file-chips.js";
import type { UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";
import { type CardVaultField, collectVaultFields, isVaultValueKey } from "./vault-fields.js";
import { type CardVaultTicketGrant, type CardVaultTickets, isCardVaultTicketId } from "./vault-tickets.js";

/**
 * The vault field end to end on the runtime side (private-repo/1p/plans/ui-cards/, DESIGN
 * section 7, lane vault-field): tickets for the owner, promotion inside the
 * accepted press, discard on everything else.
 *
 * - `ticketsFor(card, reader)`: the tickets `ui.cards.get` adds to an open
 *   card for its owner only: the operator's chat UI, with write scope, reading
 *   the card's own session. Nobody else, and never the transcript. None at
 *   all in a chat that takes no secret (`secret-chats.ts`: a hosted A2A chat
 *   or a jailed agent's), where `secretsRefused(card)` says so for the view
 *   and a press carrying a vault key is refused.
 * - `observe(store)`: the card store with its moves watched, so a dismissed,
 *   answered, reopened or updated card drops its tickets and staged values,
 *   and so does a session that is deleted or rebuilt.
 * - `withPromotion(accept, store)`: the door's acceptor with the vault step.
 *   A press keys a vault field's ticket id under `__vault/<name>`. The press
 *   is checked by the acceptor without those keys; when it is a final action
 *   and has taken the lock, each staged value is taken out (single use) and
 *   saved through `saveUserPromptVaultCredential`, the hardened capture
 *   path (name ownership, the kind kept on rotation, captures write-only),
 *   with the metadata the card's own `persist` block declares. Only then is
 *   the text composed, carrying the native reference
 *   `{"source":"vault","provider":"player-one","id":"<item>"}` under the field's key
 *   and never the value. A press carrying secrets that is refused anywhere,
 *   before or after the lock, discards the card's staged values; a refusal
 *   after the lock gives it back.
 */

let logger: ReturnType<typeof createSubsystemLogger> | null = null;
/** Created on first use: nothing runs when the doors import this module. */
function log(): ReturnType<typeof createSubsystemLogger> {
  logger ??= createSubsystemLogger("ui-cards/vault");
  return logger;
}

export type CardVaultSave = (
  input: SaveUserPromptVaultCredentialInput,
  dependencies: { service?: VaultService; context?: VaultAuthorizationContext },
) => Promise<SavedUserPromptVaultCredential>;

export type CardVaultDeps = {
  tickets: CardVaultTickets;
  /** How long a ticket for this card lives: the in-memory secret TTL for its agent (`ttlForAgent`). */
  ticketTtlMs: (card: CardRecord) => number;
  /** The hardened capture path, `saveUserPromptVaultCredential`. */
  save: CardVaultSave;
  service: () => Promise<VaultService>;
  /** Whether the card's chat takes no secret at all, and why (`chatRefusingSecrets`); null where it may. */
  closedChat: (card: CardRecord) => string | null;
};

/** Who is reading a card, from facts the gateway established at connect. */
export type CardVaultReader = {
  /** The operator's own chat UI (`isOperatorChatConnection`). */
  operatorChat: boolean;
  /** Whether the connection's scopes cover writing (a capture is a write). */
  canWrite: boolean;
  /** The canonical session key the reader asked for the card in, or null. */
  sessionKey: string | null;
};

export type CardVault = {
  deps: CardVaultDeps;
  ticketsFor(card: CardRecord, reader: CardVaultReader): CardVaultTicketGrant[] | undefined;
  /** True for a card with a vault field in a chat that takes no secret: the view closes the field and says why. */
  secretsRefused(card: CardRecord): boolean;
  observe(store: UiInstancesStore): UiInstancesStore;
  withPromotion(
    accept: UiResponseAcceptor,
    store: UiInstancesStore,
  ): (input: AcceptUiResponseInput) => Promise<AcceptUiResponseResult>;
};

/** True whatever the answer would wait for: a reply that runs, messages before it, or a paused queue. */
const SECRET_CANNOT_WAIT =
  "This chat can't take an answer with a secret right now, so it wasn't sent and your secret wasn't stored. " +
  "Enter it again and send it when nothing is running or waiting here.";

/** Refusals that are not about this session's card: they discard nothing. */
const FOREIGN_REFUSALS = new Set(["unavailable", "invalid_request", "not_operator", "unknown_card", "wrong_session"]);

function refuse(
  reason: UiResponseRefusal["reason"],
  message: string,
  details: UiResponseRefusal["details"],
): UiResponseRefusal {
  return { ok: false, reason, message, details };
}

/** The context a card capture is saved under: the operator's, as the browser capture route saves one. */
function captureContext(projectId: string | null): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "operator-ui",
    projectId: projectId ?? undefined,
    consumer: "vault-capture",
    purpose: "store user-supplied secret material",
    operator: true,
  };
}

function vaultRefusal(error: unknown): { reason: UiResponseRefusal["reason"]; vault: string; message: string } {
  const name = error instanceof Error ? error.name : "";
  if (name === "VaultCredentialNameOwnedError") {
    return { reason: "vault_refused", vault: "name_owned", message: (error as Error).message };
  }
  if (name === "VaultCredentialKindChangeError") {
    return { reason: "vault_refused", vault: "kind_change", message: (error as Error).message };
  }
  if (name === "InvalidCredentialNameError") {
    return { reason: "vault_refused", vault: "invalid_name", message: (error as Error).message };
  }
  if (name === "VaultInvalidMaterialError") {
    return { reason: "vault_refused", vault: "invalid_material", message: (error as Error).message };
  }
  return {
    reason: "vault_unavailable",
    vault: "store_failed",
    message: "The vault could not store the secret. Try again.",
  };
}

export function createCardVault(deps: CardVaultDeps): CardVault {
  const { tickets } = deps;

  const ticketsFor = (card: CardRecord, reader: CardVaultReader): CardVaultTicketGrant[] | undefined => {
    if (!reader.operatorChat || !reader.canWrite || reader.sessionKey !== card.sessionKey || card.state !== "open") {
      return undefined;
    }
    const fields = collectVaultFields(card.spec);
    if (fields.size === 0 || deps.closedChat(card)) {
      return undefined;
    }
    const names = [...fields.values()].map((field) => field.name);
    return tickets.issue(
      { uiId: card.uiId, sessionKey: card.sessionKey, round: card.round, revision: card.revision },
      names,
      deps.ticketTtlMs(card),
    );
  };

  const secretsRefused = (card: CardRecord): boolean =>
    collectVaultFields(card.spec).size > 0 && deps.closedChat(card) !== null;

  const observe = (store: UiInstancesStore): UiInstancesStore => ({
    ...store,
    transition(uiId, from, to, patch) {
      const moved = store.transition(uiId, from, to, patch);
      if (moved) {
        tickets.settleCard(moved);
      }
      return moved;
    },
    replaceSession(sessionKey, records) {
      store.replaceSession(sessionKey, records);
      // A rebuild keeps the tickets of the cards it still has, as they now stand; the rest go.
      tickets.dropWhere({ sessionKey, keepUiIds: new Set(records.map((record) => record.uiId)) });
      for (const record of records) {
        tickets.settleCard(record);
      }
    },
    deleteBySession(sessionKey) {
      const removed = store.deleteBySession(sessionKey);
      tickets.dropWhere({ sessionKey });
      return removed;
    },
  });

  const withPromotion = (accept: UiResponseAcceptor, store: UiInstancesStore) => {
    return async (input: AcceptUiResponseInput): Promise<AcceptUiResponseResult> => {
      const response = normalizeUiResponse(input.uiResponse);
      const raw = response?.values ?? {};
      const vaultEntries = Object.entries(raw).filter(([key]) => isVaultValueKey(key));
      // Only a refused press that carried secrets discards: a stale or repeated press from
      // another tab, carrying none, must not wipe what this tab just staged.
      const discardOnRefusal = (result: UiResponseRefusal): UiResponseRefusal => {
        if (response && vaultEntries.length > 0 && !FOREIGN_REFUSALS.has(result.reason)) {
          const discarded = tickets.discardStaged(response.uiId);
          if (discarded > 0) {
            log().info("card vault captures discarded on a refused press", {
              uiId: response.uiId,
              sessionKey: input.sessionKey,
              reason: result.reason,
              discarded,
            });
          }
        }
        return result;
      };

      if (!response || vaultEntries.length === 0) {
        return accept({ ...input, providedVaultKeys: undefined });
      }

      const details = { uiId: response.uiId };
      const card = store.get(response.uiId);
      // A chat that takes no secret: no ticket was issued there, and a press that carries one anyway is forged.
      const closed = card ? deps.closedChat(card) : null;
      if (closed) {
        log().info("card vault capture refused in a chat that takes no secret", {
          uiId: response.uiId,
          sessionKey: input.sessionKey,
          chat: closed,
        });
        return discardOnRefusal(
          refuse("vault_refused", "Secrets can't be entered in this chat.", {
            ...details,
            path: `/values/${vaultEntries[0][0]}`,
            vault: "secrets_refused",
          }),
        );
      }
      if (card && input.operatorConnection && card.sessionKey === input.sessionKey) {
        // A secret travels only with the card's answer: a repeatable action or a
        // dismiss never takes the lock, so it could never promote.
        if (!card.finalActions.includes(response.action)) {
          return discardOnRefusal(
            refuse("invalid_values", "A secret is sent only with the card's answer.", {
              ...details,
              path: `/values/${vaultEntries[0][0]}`,
            }),
          );
        }
        const fields = collectVaultFields(card.spec);
        for (const [key, value] of vaultEntries) {
          if (!fields.has(key)) {
            return discardOnRefusal(
              refuse("invalid_values", `"${key}" is not a vault field of this card.`, {
                ...details,
                path: `/values/${key}`,
              }),
            );
          }
          if (!isCardVaultTicketId(value)) {
            return discardOnRefusal(
              refuse("invalid_values", `"${key}" must carry the field's ticket id, never a value.`, {
                ...details,
                path: `/values/${key}`,
              }),
            );
          }
        }
      }

      // The secret is taken once, when the agent gets the answer, and an answer that waits in the queue may never get
      // there: refused before anything is stored.
      if (card && input.queue === "entering" && input.operatorConnection && card.sessionKey === input.sessionKey) {
        return discardOnRefusal(
          refuse("vault_refused", SECRET_CANNOT_WAIT, {
            ...details,
            path: `/values/${vaultEntries[0][0]}`,
            vault: "chat_busy",
          }),
        );
      }

      // The acceptor checks the rest of the press, and takes the lock, without the vault keys.
      const rest = Object.fromEntries(Object.entries(raw).filter(([key]) => !isVaultValueKey(key)));
      const accepted = accept({
        ...input,
        uiResponse: { ...(input.uiResponse as Record<string, unknown>), values: rest },
        providedVaultKeys: new Set(vaultEntries.map(([key]) => key)),
      });
      if (!accepted.ok) {
        return discardOnRefusal(accepted);
      }
      if (!accepted.final) {
        // Unreachable with the checks above unless the card moved under us; never promote without the lock.
        accepted.release();
        return discardOnRefusal(refuse("invalid_values", "A secret is sent only with the card's answer.", details));
      }

      // The lock is ours. Take every staged value out before the first await, so no other press can.
      const lockedCard = accepted.card;
      const fields = collectVaultFields(lockedCard.spec);
      const taken: Array<{ key: string; field: CardVaultField; material: Buffer; persist: boolean; ticketId: string }> =
        [];
      const zeroTaken = () => {
        for (const entry of taken) {
          entry.material.fill(0);
        }
      };
      for (const [key, ticketId] of vaultEntries) {
        const field = fields.get(key);
        if (!field || !isCardVaultTicketId(ticketId)) {
          zeroTaken();
          accepted.release();
          return discardOnRefusal(
            refuse("invalid_values", `"${key}" is not a vault field of this card.`, {
              ...details,
              path: `/values/${key}`,
            }),
          );
        }
        const out = tickets.take(ticketId, {
          uiId: lockedCard.uiId,
          sessionKey: input.sessionKey,
          round: lockedCard.round,
          revision: lockedCard.revision,
          name: field.name,
        });
        if (!out.ok) {
          zeroTaken();
          accepted.release();
          log().info("card vault capture refused at the answer", {
            uiId: lockedCard.uiId,
            sessionKey: input.sessionKey,
            field: field.name,
            reason: out.reason,
          });
          return discardOnRefusal(
            refuse("vault_capture", out.message, { ...details, path: `/values/${key}`, vault: out.reason }),
          );
        }
        taken.push({ key, field, material: out.material, persist: out.persist, ticketId });
      }

      const refs = new Map<string, VaultRef>();
      let service: VaultService;
      try {
        service = await deps.service();
      } catch {
        zeroTaken();
        accepted.release();
        return discardOnRefusal(
          refuse("vault_unavailable", "The vault could not store the secret. Try again.", {
            ...details,
            vault: "store_failed",
          }),
        );
      }
      for (const entry of taken) {
        const persist = entry.persist ? entry.field.persist : undefined;
        try {
          const saved = await deps.save(
            {
              name: persist?.name ?? `capture-${randomUUID()}`,
              value: entry.material,
              agentId: lockedCard.ownerAgentId ?? undefined,
              projectId: lockedCard.projectId ?? undefined,
              fieldId: entry.field.name,
              title: persist?.title ?? entry.field.label,
              description: persist?.description,
              // The persist block names the kind; the field's own kind is only what a new item takes.
              kind: persist?.kind,
              defaultKind: entry.field.kind as VaultItemKind | undefined,
              tags: persist?.tags,
              aliases: persist?.aliases,
            },
            { service, context: captureContext(lockedCard.projectId) },
          );
          refs.set(entry.key, saved.ref);
          log().info("card vault capture promoted", {
            uiId: lockedCard.uiId,
            sessionKey: input.sessionKey,
            field: entry.field.name,
            itemId: saved.ref.id,
            persisted: Boolean(persist),
            rotated: saved.rotated,
          });
        } catch (error) {
          const refusal = vaultRefusal(error);
          zeroTaken();
          accepted.release();
          log().info("card vault capture refused by the vault", {
            uiId: lockedCard.uiId,
            sessionKey: input.sessionKey,
            field: entry.field.name,
            reason: refusal.vault,
          });
          return discardOnRefusal(
            refuse(refusal.reason, refusal.message, { ...details, path: `/values/${entry.key}`, vault: refusal.vault }),
          );
        } finally {
          entry.material.fill(0);
        }
      }

      // The text the agent reads: each vault key carries the native reference, in the press's own order.
      const normalized = normalizeChoiceValues(lockedCard, rest);
      const values: Record<string, unknown> = {};
      for (const [key] of Object.entries(raw)) {
        values[key] = isVaultValueKey(key) ? refs.get(key) : normalized[key];
      }
      const composed = composeUiResponseText({
        card: lockedCard,
        action: response.action,
        round: lockedCard.round,
        revision: lockedCard.revision,
        values,
        files: offeredFiles(lockedCard, values),
      });
      return { ...accepted, message: composed.text, marker: composed.marker };
    };
  };

  return { deps, ticketsFor, secretsRefused, observe, withPromotion };
}
