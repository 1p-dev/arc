/**
 * Move every agent's picture and emoji onto its own contact card, and give
 * every imported A2A agent a card, once (operator rulings, 2026-10-27: "i want
 * pictures and emoji on the cards OBVIOUSLY", "yes a2a agents get cards in the
 * same round").
 *
 * WHY. Layer one (`2026-10-27-agent-cards`) made the card the one home of a
 * local agent's name. The picture still lived in the agent's workspace
 * (`identity.avatar`, default `avatar.webp`), the emoji in its registration
 * (`identity.emoji`), and an imported agent's name in its registration and its
 * picture in the shared store under its local id. Every reader now reads the
 * card (`agents/agent-name.ts`, `agents/agent-emoji.ts`,
 * `agents/identity-avatar.ts`), so this fills the cards once.
 *
 * WHAT IT DOES, per registered agent:
 *   - no card: one is made, `external` for an imported agent (named from its
 *     registration's `name`, else the id), `team` for a local one (named as
 *     layer one names them, `legacyAgentName`). This runs before layer one on
 *     an instance that has neither (the ids sort that way), so it makes those
 *     cards itself, and layer one then finds nothing to do.
 *   - a card with no picture gets the agent's: a local agent's workspace file,
 *     read through the Space readers (`agents/agent-picture-param.ts`); an
 *     imported agent's copy in the store under its local id, with the version
 *     its sender gave it. Re-encoded either way (`a2a/profile/picture-encode.ts`),
 *     so a polyglot or a decompression bomb in a workspace never reaches a
 *     card. A core agent whose file is still its shipped asset is `platform`,
 *     with the asset's digest, so its picture follows the asset from here on;
 *     any other picture is `operator`, kept.
 *   - a card with no emoji gets the registration's `identity.emoji`, when it is
 *     one emoji (`flowdown/runtime/agent-card-emoji.ts`).
 *
 * TWO HALVES, as `2026-09-23-operator-card-from-branding.ts` does it: `prepare`
 * reads the files and re-encodes in memory, `run` makes every write, and
 * `verify` reads the data. The old fields and files stay on disk, unread, for
 * a rollback.
 *
 * IDEMPOTENT. The cards live in the orchestration store, outside the runner's
 * `1p.db` transaction, so every write checks the card first: a card that has
 * a picture or an emoji keeps it, so a pass after an interrupted one writes
 * only what is still missing.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { findA2aSharedAvatar, readA2aSharedAvatarVersion } from "../a2a/profile/avatar-store.js";
import type { A2aSharedAvatarType } from "../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../a2a/profile/picture-encode.js";
import { isImportedAgentEntry } from "../agents/agent-name.js";
import { readAgentPictureParam } from "../agents/agent-picture-param.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { AGENT_PICTURE_MAX_EDGE } from "../agents/avatar-sizes.js";
import { CORE_AGENTS } from "../agents/registry/agent-entry-canon.js";
import { resolveAvatarAssetsDir } from "../canon/avatar-assets.js";
import { loadConfig as loadRuntimeConfig, type PlayerOneConfig } from "../config/config.js";
import { readAgentCardEmoji } from "../flowdown/runtime/agent-card-emoji.js";
import {
  agentCardNameFromText,
  agentPictureDigest,
  readAgentCardName,
  readAgentCardNames,
} from "../flowdown/runtime/agent-card-names.js";
import { fileEncodedAgentCardPictureSync } from "../flowdown/runtime/agent-card-picture.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { getContact, updateContact } from "../flowdown/runtime/contacts.js";
import type { ContactAvatarSource } from "../flowdown/runtime/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { legacyAgentName } from "./2026-10-27-agent-cards.js";
import type { PlayerOneMigration, PlayerOneMigrationContext, PlayerOneMigrationLogger } from "./types.js";

export const AGENT_CARD_FACES_ID = "2026-10-27-agent-card-faces";

type AgentEntry = NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number];

/** What one agent's registration and files said, read and re-encoded by `prepare`. */
export type PreparedAgentFace = {
  agentId: string;
  imported: boolean;
  /** The name a card made here starts with. */
  name: string;
  /** The registration's emoji, when it is one and the card has none. */
  emoji?: string;
  /** Whether the agent had a picture to move at all, refused or not. */
  hadPicture: boolean;
  /** That picture after the re-encode, for a card that has none. */
  picture?: {
    bytes: Buffer;
    type: A2aSharedAvatarType;
    source: ContactAvatarSource;
    digest: string;
    version: string | null;
  };
};

export type AgentCardFacesPrepared = { agents: PreparedAgentFace[] };

/** `identity.emoji` and `identity.avatar` are no longer in the config's types; this is their last reader. */
function legacyIdentity(entry: AgentEntry): { emoji?: unknown; avatar?: unknown } {
  return (entry.identity as { emoji?: unknown; avatar?: unknown } | undefined) ?? {};
}

/** A local agent's picture file, or an imported agent's kept copy, and who chose it. */
async function readLegacyPicture(
  config: PlayerOneConfig,
  entry: AgentEntry,
  agentId: string,
  imported: boolean,
  assetsDir: string,
): Promise<{ bytes: Buffer; source: ContactAvatarSource; version: string | null } | null> {
  if (imported) {
    const kept = findA2aSharedAvatar(agentId);
    return kept
      ? { bytes: await fs.readFile(kept.filePath), source: "peer", version: readA2aSharedAvatarVersion(agentId) }
      : null;
  }
  const named = legacyIdentity(entry).avatar;
  const value = typeof named === "string" && named.trim() ? named.trim() : "avatar.webp";
  const read = await readAgentPictureParam(value, resolveAgentWorkspaceDir(config, agentId));
  if (!read.ok) {
    return null;
  }
  // A core agent still wearing its shipped asset follows the asset from here on.
  const def = CORE_AGENTS.find((candidate) => candidate.id === agentId);
  const asset = def ? await fs.readFile(path.join(assetsDir, def.avatarAsset)).catch(() => null) : null;
  return { bytes: read.bytes, source: asset?.equals(read.bytes) ? "platform" : "operator", version: null };
}

async function prepareFace(
  config: PlayerOneConfig,
  entry: AgentEntry,
  assetsDir: string,
  log: PlayerOneMigrationLogger,
): Promise<PreparedAgentFace> {
  const agentId = normalizeAgentId(entry.id);
  const imported = isImportedAgentEntry(entry);
  const card = readAgentCardName(agentId);
  const emoji = card?.emoji ? undefined : readAgentCardEmoji(legacyIdentity(entry).emoji);
  const face: PreparedAgentFace = {
    agentId,
    imported,
    name: imported ? (agentCardNameFromText(entry.name) ?? agentId) : legacyAgentName(entry),
    ...(emoji ? { emoji } : {}),
    hadPicture: false,
  };
  if (card?.avatarRef) {
    return face;
  }
  const legacy = await readLegacyPicture(config, entry, agentId, imported, assetsDir).catch(() => null);
  if (!legacy) {
    return face;
  }
  face.hadPicture = true;
  // A local agent's picture is kept at full size for this installation's pages; an imported
  // agent's is its peer's, and stays at the peer size.
  const encoded = await encodeA2aSharedPicture(legacy.bytes, imported ? undefined : AGENT_PICTURE_MAX_EDGE);
  if (!encoded.ok) {
    log.warn(`${AGENT_CARD_FACES_ID}: ${agentId}'s picture is not an image a card keeps (${encoded.reason})`);
    return face;
  }
  face.picture = {
    ...encoded.picture,
    source: legacy.source,
    digest: agentPictureDigest(legacy.bytes),
    version: legacy.version,
  };
  return face;
}

function registeredEntries(config: PlayerOneConfig): AgentEntry[] {
  const seen = new Set<string>();
  const entries: AgentEntry[] = [];
  for (const entry of config.agents?.list ?? []) {
    const agentId = entry && typeof entry.id === "string" ? normalizeAgentId(entry.id) : "";
    if (agentId && !seen.has(agentId)) {
      seen.add(agentId);
      entries.push(entry);
    }
  }
  return entries;
}

function readPrepared(context: PlayerOneMigrationContext): AgentCardFacesPrepared | undefined {
  const value = context.prepared as AgentCardFacesPrepared | undefined;
  return value && typeof value === "object" && Array.isArray(value.agents) ? value : undefined;
}

export function createAgentCardFacesMigration(
  deps: { loadConfig?: () => PlayerOneConfig; avatarAssetsDir?: () => string } = {},
): PlayerOneMigration {
  const load = deps.loadConfig ?? loadRuntimeConfig;
  return {
    id: AGENT_CARD_FACES_ID,
    introducedIn: "4.0.14",
    kind: "boot-once",
    prepare: async ({ log }): Promise<AgentCardFacesPrepared> => {
      const config = load();
      const assetsDir = (deps.avatarAssetsDir ?? resolveAvatarAssetsDir)();
      const agents: PreparedAgentFace[] = [];
      for (const entry of registeredEntries(config)) {
        agents.push(await prepareFace(config, entry, assetsDir, log));
      }
      return { agents };
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        // Rolled back and retried on the next boot, which prepares first.
        throw new Error("not prepared: the agents' files were not read on this boot");
      }
      const made: string[] = [];
      const pictures: string[] = [];
      const refused: string[] = [];
      let emoji = 0;
      for (const face of prepared.agents) {
        const held = readAgentCardName(face.agentId);
        let card = held ? getContact(held.contactId) : null;
        if (!card) {
          card = ensureAgentCard({
            agentId: face.agentId,
            name: face.name,
            kind: face.imported ? "external" : "team",
            emoji: face.emoji ?? null,
          });
          made.push(`${face.agentId}=${card.handle}`);
        } else if (face.emoji && !card.emoji) {
          updateContact(card.id, { emoji: face.emoji });
          emoji += 1;
        }
        if (face.picture && !card.avatarRef) {
          const { bytes, type, source, digest, version } = face.picture;
          const filed = fileEncodedAgentCardPictureSync({
            contactId: card.id,
            picture: { bytes, type },
            source,
            digest,
            version,
          });
          (filed ? pictures : refused).push(face.agentId);
        } else if (face.hadPicture && !face.picture) {
          refused.push(face.agentId);
        }
      }
      // The one journal line this move leaves: ids and handles, never names.
      context.log.info(
        `${AGENT_CARD_FACES_ID}: ${made.length} card(s) made${made.length ? ` (${made.join(", ")})` : ""}, ` +
          `${pictures.length} picture(s) moved${pictures.length ? ` (${pictures.join(", ")})` : ""}, ` +
          `${emoji} emoji moved, ${refused.length} picture(s) left behind${refused.length ? ` (${refused.join(", ")})` : ""}`,
      );
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        return false;
      }
      const cards = readAgentCardNames();
      return prepared.agents.every((face) => {
        const card = cards.get(face.agentId);
        // A picture the re-encode refused leaves the card without, reported once.
        return Boolean(card) && (!face.picture || Boolean(card?.avatarRef)) && (!face.emoji || Boolean(card?.emoji));
      });
    },
  };
}

export const migration: PlayerOneMigration = createAgentCardFacesMigration();
