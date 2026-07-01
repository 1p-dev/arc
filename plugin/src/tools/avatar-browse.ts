/**
 * Tool: avatar_browse
 *
 * Lets an agent browse the spare/unassigned avatar pool to pick a slug for a
 * newly-created or synthesised agent, then pass that slug to avatar_set as
 * source: "pool:<slug>".
 *
 * Returns metadata (slug, name, gender, description, category) plus a relative
 * `imageUrl` (served by the /__avatar-pool__/<slug> gateway route). Pass
 * `includeImages: true` to also inline a bounded number of base64 data URLs
 * (field `image`) so the agent can show previews in chat (embed as
 * `![name](image)`). Bytes are never inlined by default and are hard-capped
 * when requested -- see engram/concepts/problems/agent-avatar-inline-bloat.md.
 *
 * The runtime index lives at plugin/assets/avatar-pool/index.json (built by
 * scripts/build-avatar-pool-index.mjs); the image bytes are the sibling
 * <slug>.webp files.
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
// Hard cap on base64 previews inlined per call. Each webp is ~15-25 KB base64,
// so this bounds the response; metadata is unbounded, image bytes are not.
const MAX_INLINE_IMAGES = 8;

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

/** Read a pool image as a base64 data URL, guarding against a malformed slug. */
async function readImageDataUrl(slug: string): Promise<string | undefined> {
  const dir = path.resolve(avatarPoolDir());
  const filePath = path.resolve(dir, `${slug}.webp`);
  if (!filePath.startsWith(dir + path.sep)) return undefined;
  try {
    const buf = await fs.readFile(filePath);
    return `data:image/webp;base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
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
    includeImages: {
      type: "boolean",
      description: `Also inline each returned avatar's image as a base64 data URL (field \`image\`) so you can show previews in chat -- embed as ![name](image). Bounded to the first ${MAX_INLINE_IMAGES} results; narrow the filter for previews of the rest. Default false (metadata + imageUrl only).`,
    },
  },
} as const;

export function createAvatarBrowseTool() {
  return {
    name: "avatar_browse",
    label: "Browse Avatar Pool",
    description:
      'Browse the spare avatar pool by gender / category / free-text to pick an avatar for a new or synthesised agent. Returns metadata (slug, name, gender, description, category) + a relative imageUrl; pass includeImages:true to also inline bounded base64 previews for chat. Assign a chosen slug with avatar_set source "pool:<slug>".',
    parameters: AvatarBrowseInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { gender, category, query, limit, includeImages } = params as {
        gender?: string;
        category?: string;
        query?: string;
        limit?: number;
        includeImages?: boolean;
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
      // /__avatar-pool__/<slug> route, resolves against the gateway like
      // /__avatars__/<id>). Optionally inline bounded base64 previews.
      const imgBudget = includeImages ? MAX_INLINE_IMAGES : 0;
      const out: Record<string, unknown>[] = [];
      for (let i = 0; i < page.length; i++) {
        const a = page[i]!;
        const entry: Record<string, unknown> = {
          slug: a.slug,
          name: a.name,
          gender: a.gender,
          description: a.description,
          category: a.category,
          imageUrl: `/__avatar-pool__/${a.slug}`,
        };
        if (i < imgBudget) {
          const img = await readImageDataUrl(a.slug);
          if (img) entry.image = img;
        }
        out.push(entry);
      }

      const notes: string[] = [];
      if (page.length < total) {
        notes.push(`${total - page.length} more match -- narrow with gender/category/query or raise limit (max ${MAX_LIMIT}).`);
      }
      if (includeImages && page.length > imgBudget) {
        notes.push(`Inlined the first ${imgBudget} previews only (cap ${MAX_INLINE_IMAGES}); narrow the filter for previews of the rest.`);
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
              ...(notes.length ? { note: notes.join(" ") } : {}),
            }),
          },
        ],
      };
    },
  };
}
