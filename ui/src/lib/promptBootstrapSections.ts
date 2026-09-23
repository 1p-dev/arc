import type { PromptConfig } from "@/monitors/hooks";

/** The part of a prompt-inspect section this merge reads. */
type BootstrapSectionLike = {
  name: string;
  kind: string;
  enabled: boolean;
};

/**
 * The file switches an agent's prompt tab shows: exactly the files the
 * runtime's inspect answer lists (its toggleable bootstrap files that exist,
 * and the custom files), with the draft's on or off state laid over them.
 *
 * A stored key the runtime no longer lists is never a switch. Saved prompt
 * configs keep a `"USER.md": true` from before the operator card's notes
 * replaced USER.md, and nothing reads it; a switch for it would claim a
 * control the runtime does not honour.
 */
export function bootstrapSectionsFor<T extends BootstrapSectionLike>(
  inspectSections: readonly T[],
  bootstrap: PromptConfig["bootstrap"] | undefined,
): T[] {
  const raw = inspectSections.filter((section) => section.kind === "bootstrap" || section.kind === "custom");
  if (!bootstrap) return raw;
  return raw
    .filter((section) => section.kind !== "custom" || bootstrap.custom.some((file) => file.path === section.name))
    .map((section) => {
      if (section.kind === "bootstrap" && section.name in bootstrap.standard) {
        return { ...section, enabled: bootstrap.standard[section.name] !== false };
      }
      if (section.kind === "custom") {
        const match = bootstrap.custom.find((file) => file.path === section.name);
        if (match) return { ...section, enabled: match.enabled };
      }
      return section;
    });
}
