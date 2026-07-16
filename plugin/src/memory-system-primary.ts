export type CorePrimaryMemoryIdentity = {
  ownerAgent: string;
  slug: string;
  legacyAltSlugs: readonly string[];
};

/** Canonical and historical slugs that can identify one core agent's primary
 * Memory Space without relying on display names or mutable access labels. */
export const CORE_PRIMARY_MEMORY_IDENTITIES = {
  main: {
    ownerAgent: "main",
    slug: "main-mem",
    legacyAltSlugs: ["engram", "main"],
  },
  coordinator: {
    ownerAgent: "coordinator",
    slug: "coordinator-mem",
    legacyAltSlugs: ["coordinator"],
  },
  general: {
    ownerAgent: "general",
    slug: "general-mem",
    legacyAltSlugs: ["general"],
  },
} as const satisfies Record<string, CorePrimaryMemoryIdentity>;

const CORE_AGENT_BY_MEMORY_SLUG = new Map<string, string>(
  Object.values(CORE_PRIMARY_MEMORY_IDENTITIES).flatMap((identity) =>
    [identity.slug, ...identity.legacyAltSlugs].map((slug) => [slug, identity.ownerAgent] as const),
  ),
);

export function corePrimaryAgentForMemorySlug(slug: string): string | null {
  return CORE_AGENT_BY_MEMORY_SLUG.get(slug) ?? null;
}
