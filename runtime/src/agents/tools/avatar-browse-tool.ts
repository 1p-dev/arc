/**
 * Tool: avatar_browse
 *
 * Lets an agent browse the spare/unassigned avatar pool to pick a slug for a
 * newly-created or synthesised agent, then pass that slug to avatar_set as
 * source: "pool:<slug>".
 *
 * Returns metadata only (slug, name, gender, description, category) plus a
 * relative `imageUrl` served by the /__avatar-pool__/<slug> runtime route --
 * embed it in chat markdown (`![name](imageUrl)`) to show previews. Image
 * BYTES are never inlined in the response (no base64/data URLs): a handful of
 * previews would otherwise flood the model context -- see
 * engram/concepts/problems/agent-avatar-inline-bloat.md.
 *
 * Duplicate-face guards, in two layers:
 *   - build time: the index generator (scripts/build-avatar-pool-index.mjs)
 *     drops any pool image a catalogue PACK ships as its avatar;
 *   - browse time (here): pool images already worn by a LIVE agent on this
 *     instance (workspace avatar.webp content-hash match) are hidden by
 *     default, so every suggestion is a fresh face. `includeUsed: true`
 *     surfaces them too, flagged `inUse` and sorted last.
 *
 * The runtime index lives at plugin/assets/avatar-pool/index.json (built by
 * scripts/build-avatar-pool-index.mjs); the image bytes are the sibling
 * <slug>.webp files, read on demand by the HTTP route and avatar_set.
 */

import { createHash } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { resolveAvatarPoolDir } from "../../canon/avatar-assets.js";
import { resolvePlayerOneConfigPath, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

type PoolGender = "male" | "female" | "androgynous";

interface AvatarPoolEntry {
  slug: string;
  name: string;
  gender: PoolGender;
  description: string;
  category: string;
}

interface AvatarPoolIndex {
  count: number;
  avatars: AvatarPoolEntry[];
}

const MAX_LIMIT = 25;
const DEFAULT_LIMIT = 10;

/**
 * The pool is static per deploy, so both caches are read-through and a split
 * across the plugin loader's two module graphs would cost one extra read
 * rather than give a wrong answer. Held on the singleton anyway: it is free,
 * and it makes "hashed once per process" true instead of nearly true.
 */
const cache = resolveGlobalSingleton(Symbol.for("player-one.agents.avatar-pool-cache"), () => ({
  index: null as AvatarPoolIndex | null,
  hashes: null as Map<string, string> | null,
}));

/**
 * Drop both memoised reads. Needed because the cache is process-wide by
 * design: `vi.resetModules()` gives a test a fresh module but NOT a fresh
 * singleton, so a suite that changes the pool between cases would otherwise
 * keep answering from the first one. Mirrors
 * `clearAgentAvatarImageCacheForTests` on the sibling module.
 */
export function clearAvatarPoolCacheForTests(): void {
  cache.index = null;
  cache.hashes = null;
}

async function loadIndex(): Promise<AvatarPoolIndex> {
  if (cache.index) {
    return cache.index;
  }
  try {
    const raw = await fs.readFile(path.join(resolveAvatarPoolDir(), "index.json"), "utf-8");
    const parsed = JSON.parse(raw) as AvatarPoolIndex;
    cache.index = parsed && Array.isArray(parsed.avatars) ? parsed : { count: 0, avatars: [] };
  } catch {
    cache.index = { count: 0, avatars: [] };
  }
  return cache.index;
}

/** slug -> md5 of the bundled pool image. Pool files are static per deploy,
 *  so hash them once per process. */

async function poolHashes(index: AvatarPoolIndex): Promise<Map<string, string>> {
  if (cache.hashes) {
    return cache.hashes;
  }
  const map = new Map<string, string>();
  const dir = resolveAvatarPoolDir();
  for (const a of index.avatars) {
    try {
      const buf = await fs.readFile(path.join(dir, `${a.slug}.webp`));
      map.set(a.slug, createHash("md5").update(buf).digest("hex"));
    } catch {
      // image missing on disk -- route would 404; leave unhashed
    }
  }
  cache.hashes = map;
  return map;
}

/** Content hashes of every LIVE agent's workspace avatar.webp on this
 *  instance. NOT cached -- agents (and their avatars) change at runtime;
 *  it's a few dozen small reads at most. Fails open to an empty set. */
async function liveAgentAvatarHashes(): Promise<Set<string>> {
  const used = new Set<string>();
  let list: Array<Record<string, any>> = [];
  try {
    const config = composeAgentsIntoConfig(JSON.parse(await fs.readFile(resolvePlayerOneConfigPath(), "utf-8")));
    if (Array.isArray(config?.agents?.list)) {
      list = config.agents.list;
    }
  } catch {
    return used;
  }
  await Promise.all(
    list.map(async (agent) => {
      const id = typeof agent?.id === "string" ? agent.id : undefined;
      if (!id) {
        return;
      }
      const workspace =
        typeof agent.workspace === "string" ? agent.workspace : path.join(resolvePlayerOneWorkspacesDir(), id);
      const avatarFile =
        typeof agent.identity?.avatar === "string" && agent.identity.avatar.trim()
          ? agent.identity.avatar.trim()
          : "avatar.webp";
      try {
        const buf = await fs.readFile(path.join(workspace, avatarFile));
        used.add(createHash("md5").update(buf).digest("hex"));
      } catch {
        // no avatar on disk for this agent
      }
    }),
  );
  return used;
}

const AvatarBrowseInput = {
  type: "object",
  properties: {
    gender: {
      type: "string",
      enum: ["male", "female", "androgynous"],
      description: "Filter to avatars of this apparent gender.",
    },
    category: {
      type: "string",
      description: "Filter to avatars whose category contains this text (case-insensitive).",
    },
    query: {
      type: "string",
      description: "Free-text substring match against name / description / category (case-insensitive).",
    },
    limit: {
      type: "number",
      description: `Max results to return (default ${DEFAULT_LIMIT}, hard cap ${MAX_LIMIT}).`,
    },
    includeUsed: {
      type: "boolean",
      description:
        "Pool avatars already worn by one of this instance's agents are hidden by default (every suggestion is a fresh face). Pass true to include them too -- they come flagged inUse and sorted last.",
    },
  },
} as const;

export function createAvatarBrowseTool() {
  return {
    name: "avatar_browse",
    label: "Browse Avatar Pool",
    description:
      'Browse the spare avatar pool by gender / category / free-text to pick an avatar for a new or synthesised agent. Returns metadata (slug, name, gender, description, category) + a relative imageUrl per result -- show previews in chat by embedding it as markdown (![name](imageUrl)); never inline image bytes. Results come in a fresh random order each call (browse again for different faces). Avatars already worn by this instance\'s agents are hidden unless includeUsed. Assign a chosen slug with avatar_set source "pool:<slug>".',
    parameters: AvatarBrowseInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { gender, category, query, limit, includeUsed } = params as {
        gender?: string;
        category?: string;
        query?: string;
        limit?: number;
        includeUsed?: boolean;
      };

      const index = await loadIndex();
      let results = index.avatars;

      if (gender) {
        results = results.filter((a) => a.gender === gender);
      }
      if (category) {
        const c = category.toLowerCase();
        results = results.filter((a) => a.category.toLowerCase().includes(c));
      }
      if (query) {
        const q = query.toLowerCase();
        results = results.filter(
          (a) =>
            a.name.toLowerCase().includes(q) ||
            a.description.toLowerCase().includes(q) ||
            a.category.toLowerCase().includes(q),
        );
      }

      // Runtime duplicate-face guard: drop (or flag + sort last) pool entries
      // whose image a live agent on this instance already wears.
      const [hashes, usedHashes] = await Promise.all([poolHashes(index), liveAgentAvatarHashes()]);
      const isUsed = (a: AvatarPoolEntry): boolean => {
        const h = hashes.get(a.slug);
        return h !== undefined && usedHashes.has(h);
      };
      let hiddenUsed = 0;
      if (includeUsed) {
        results = [...results];
      } else {
        const fresh = results.filter((a) => !isUsed(a));
        hiddenUsed = results.length - fresh.length;
        results = fresh;
      }

      // Randomise the order on every call (Fisher-Yates) so repeated browses
      // churn through the whole pool instead of always surfacing the same
      // alphabetical first page. With includeUsed, in-use faces still sort
      // last (stable partition after the shuffle).
      for (let i = results.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [results[i], results[j]] = [results[j], results[i]];
      }
      if (includeUsed) {
        results = [...results.filter((a) => !isUsed(a)), ...results.filter(isUsed)];
      }

      const cap = Math.min(Math.max(1, Number(limit) || DEFAULT_LIMIT), MAX_LIMIT);
      const total = results.length;
      const page = results.slice(0, cap);

      // Every entry carries a cheap relative image URL (served by the
      // /__avatar-pool__/<slug> route, same-origin like /__avatars__/<id>).
      // Previews render by embedding it in chat markdown -- image bytes are
      // NEVER inlined here (a handful of base64 previews would flood context).
      const out = page.map((a) => ({
        slug: a.slug,
        name: a.name,
        gender: a.gender,
        description: a.description,
        category: a.category,
        imageUrl: `/__avatar-pool__/${a.slug}`,
        ...(includeUsed && isUsed(a) ? { inUse: true } : {}),
      }));

      const notes: string[] = [];
      if (page.length < total) {
        notes.push(
          `${total - page.length} more match -- narrow with gender/category/query or raise limit (max ${MAX_LIMIT}).`,
        );
      }
      if (hiddenUsed > 0) {
        notes.push(
          `${hiddenUsed} hidden (already worn by an agent on this instance) -- pass includeUsed:true to see them.`,
        );
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              total,
              returned: out.length,
              avatars: out,
              hint: "Show previews by embedding imageUrl in chat markdown: ![<name>](<imageUrl>). Never fetch/inline the image bytes.",
              ...(notes.length ? { note: notes.join(" ") } : {}),
            }),
          },
        ],
      };
    },
  };
}
