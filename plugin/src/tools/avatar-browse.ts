/**
 * Tool: avatar_browse
 *
 * Lets an agent browse the spare/unassigned avatar pool -- metadata only,
 * never image bytes -- to pick a slug for a newly-created or synthesised
 * agent, then pass that slug to avatar_set as source: "pool:<slug>".
 *
 * The runtime index lives at plugin/assets/avatar-pool/index.json (built by
 * scripts/build-avatar-pool-index.mjs). The image bytes stay as discrete
 * <slug>.webp files read on demand by avatar_set -- deliberately not inlined
 * here (see engram/concepts/problems/agent-avatar-inline-bloat.md).
 */

import { existsSync } from "fs";
import * as fs from "fs/promises";
import * as path from "path";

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

/** Resolve the avatar-pool asset dir relative to this module, mirroring
 *  agent-provision.ts's avatarAssetsDir() candidate-path pattern so it
 *  resolves from the bundled dist and the plugin-root copy alike. */
function avatarPoolDir(): string {
  const thisFile = new URL(import.meta.url).pathname;
  const normalised = process.platform === "win32" ? thisFile.slice(1) : thisFile;
  const moduleDir = path.dirname(normalised);
  const candidates = [
    path.resolve(moduleDir, "assets", "avatar-pool"),
    path.resolve(moduleDir, "..", "assets", "avatar-pool"),
    path.resolve(moduleDir, "..", "..", "assets", "avatar-pool"),
  ];
  return candidates.find((c) => existsSync(c)) ?? candidates[1]!;
}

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
      'Browse the spare avatar pool by gender / category / free-text to pick an avatar for a new or synthesised agent. Returns metadata only (slug, name, gender, description, category) -- never image bytes. Pass a chosen slug to avatar_set as source: "pool:<slug>".',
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

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              total,
              returned: page.length,
              avatars: page,
              ...(page.length < total
                ? {
                    note: `${total - page.length} more match -- narrow with gender/category/query or raise limit (max ${MAX_LIMIT}).`,
                  }
                : {}),
            }),
          },
        ],
      };
    },
  };
}
