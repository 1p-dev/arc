/**
 * The fields of a `site_admin` agent update that live on the agent's contact
 * card, not in its registration: its name, its emoji and its picture (operator
 * rulings, 2026-10-27). They are taken out of the payload before the config is
 * written (`takeAgentCardFields`), checked and read before the write
 * (`prepareAgentCardFields`), and applied to the card once the write landed
 * (`applyAgentCardFields`), so a refusal changes nothing and a lost write
 * moves no card.
 *
 * SPELLINGS. `name` (and `identity.name`, the older spelling agents still
 * send), `identity.emoji` (and the top-level `emoji` the entry schema still
 * parses) and `identity.avatar`: a file in the agent's workspace or a
 * `data:image` URL (`agents/agent-picture-param.ts`). Every agent's card,
 * local or imported, takes them.
 */

import { checkAgentCardEmoji } from "../../flowdown/runtime/agent-card-emoji.js";
import { agentCardNameFromText, readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { renameAgentCard, setAgentCardEmoji } from "../../flowdown/runtime/agent-card.js";
import { readAgentPictureParam, setAgentPictureFromBytes } from "../agent-picture-param.js";

/** What an update asks of the card. `emoji: null` clears it. */
export type AgentCardFields = { name?: string; emoji?: string | null; avatar?: string };

type Refusal = { ok: false; error: string; message: string };

/** The card's fields taken out of an update payload, checked, and the rest of the payload. */
export function takeAgentCardFields(
  updates: Record<string, unknown>,
): { ok: true; updates: Record<string, unknown>; card: AgentCardFields } | Refusal {
  const {
    name: rawName,
    "identity.name": rawIdentityName,
    emoji: rawTopEmoji,
    "identity.emoji": rawEmoji,
    "identity.avatar": rawAvatar,
    ...rest
  } = updates;
  const card: AgentCardFields = {};
  const name = agentCardNameFromText(
    typeof rawName === "string" ? rawName : typeof rawIdentityName === "string" ? rawIdentityName : null,
  );
  if (name) {
    card.name = name;
  }
  const emojiValue = typeof rawEmoji === "string" ? rawEmoji : typeof rawTopEmoji === "string" ? rawTopEmoji : null;
  if (emojiValue !== null) {
    const check = checkAgentCardEmoji(emojiValue);
    if (!check.ok) {
      return { ok: false, error: check.code, message: check.message };
    }
    card.emoji = check.emoji;
  }
  if (typeof rawAvatar === "string" && rawAvatar.trim()) {
    card.avatar = rawAvatar.trim();
  }
  return { ok: true, updates: rest, card };
}

/** The update keys that move the card, as `changed` reports them. A picture always counts. */
export function agentCardFieldsChanged(agentId: string, card: AgentCardFields): string[] {
  const held = readAgentCardName(agentId);
  return [
    ...(card.name !== undefined && held?.name !== card.name ? ["name"] : []),
    ...(card.emoji !== undefined && (held?.emoji ?? null) !== card.emoji ? ["identity.emoji"] : []),
    ...(card.avatar !== undefined ? ["identity.avatar"] : []),
  ];
}

/** The card's fields, with the picture already read from where it was named. */
export type PreparedAgentCardFields = { name?: string; emoji?: string | null; picture?: Buffer };

/** Read the picture the fields name, before anything is written. */
export async function prepareAgentCardFields(
  card: AgentCardFields,
  workspaceDir: string | undefined,
): Promise<{ ok: true; prepared: PreparedAgentCardFields } | Refusal> {
  const { avatar, ...rest } = card;
  if (avatar === undefined) {
    return { ok: true, prepared: rest };
  }
  const read = await readAgentPictureParam(avatar, workspaceDir);
  return read.ok ? { ok: true, prepared: { ...rest, picture: read.bytes } } : read;
}

/** Apply prepared fields to the card, after the config write they rode with. */
export async function applyAgentCardFields(
  agentId: string,
  fields: PreparedAgentCardFields,
  kind: "team" | "external",
): Promise<{ ok: true } | Refusal> {
  if (fields.name) {
    renameAgentCard({ agentId, name: fields.name, kind });
  }
  if (fields.emoji !== undefined) {
    setAgentCardEmoji({ agentId, emoji: fields.emoji });
  }
  if (fields.picture) {
    const placed = await setAgentPictureFromBytes({ agentId, bytes: fields.picture });
    if (!placed.ok) {
      return placed;
    }
  }
  return { ok: true };
}
