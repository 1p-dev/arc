/**
 * Tool: avatar_browse
 *
 * Lets an agent browse the spare/unassigned avatar pool to pick a slug for a
 * newly-created or synthesised agent, then pass that slug to avatar_set as
 * source: "pool:<slug>".
 *
 * Returns metadata only (slug, name, gender, description, category) plus a
 * relative `imageUrl` served by the /__avatar-pool__/<slug> gateway route --
 * embed it in chat markdown (`![name](imageUrl)`) to show previews. Image
 * BYTES are never inlined in the response (no base64/data URLs): a handful of
 * previews would otherwise flood the model context -- see
 * engram/concepts/problems/agent-avatar-inline-bloat.md.
 *
 * The runtime index lives at plugin/assets/avatar-pool/index.json (built by
 * scripts/build-avatar-pool-index.mjs); the image bytes are the sibling
 * <slug>.webp files, read on demand by the HTTP route and avatar_set.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { avatarPoolDir } from "../agent-provision.js";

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

let cachedIndex: AvatarPoolIndex | null = null;

async function loadIndex(): Promise<AvatarPoolIndex> {
  if (cachedIndex) return cachedIndex;
  try {
    const raw = await fs.readFile(path.join(avatarPoolDir(), "index.json"), "utf-8");
    const parsed = JSON.parse(raw) as AvatarPoolIndex;
    cachedIndex = parsed && Array.isArray(parsed.avatars) ? parsed : { count: 0, avatars: [] };
  } catch {
    cachedIndex = { count: 0, avatars: [] };
  }
  return cachedIndex;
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
  },
} as const;

export function createAvatarBrowseTool() {
  return {
    name: "avatar_browse",
    label: "Browse Avatar Pool",
    description:
      'Browse the spare avatar pool by gender / category / free-text to pick an avatar for a new or synthesised agent. Returns metadata (slug, name, gender, description, category) + a relative imageUrl per result -- show previews in chat by embedding it as markdown (![name](imageUrl)); never inline image bytes. Assign a chosen slug with avatar_set source "pool:<slug>".',
    parameters: AvatarBrowseInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { gender, category, query, limit } = params as {
        gender?: string;
        category?: string;
        query?: string;
        limit?: number;
      };

      const index = await loadIndex();
      let results = index.avatars;

      if (gender) results = results.filter((a) => a.gender === gender);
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
      }));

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
              ...(page.length < total
                ? { note: `${total - page.length} more match -- narrow with gender/category/query or raise limit (max ${MAX_LIMIT}).` }
                : {}),
            }),
          },
        ],
      };
    },
  };
}
