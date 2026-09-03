import * as fs from "fs/promises";
import * as nodePath from "path";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { materialisePack } from "../forge/pack-source.js";
import { ForgePackOpenInput } from "./registry/tool-schemas.js";

function toolText(obj: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(obj) }] };
}

/** Pull the `description:` value out of a SKILL.md's leading frontmatter block. */
function skillDescription(md: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  if (!fm) {
    return "";
  }
  const m = /^description:\s*(.+)$/m.exec(fm[1]);
  return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
}

/**
 * `forge_pack_open` -- open a BUNDLED PEK pack for READING / distilling.
 *
 * The "hybrid" journey is synthesis with existing packs as inputs (see
 * `synthesise-peks`): the synthesiser reads a pack as already-distilled seed
 * material and distils it into a new pack. A *synthesised* input is a dir the
 * agent already has, but a *bundled catalogue* pack lives read-only inside the
 * extension's templates dir with no path the agent can guess -- this resolves it
 * and hands back the on-disk location + a manifest, so the agent can read the
 * skill bodies under `<dir>/skills/<slug>/SKILL.md` and distil from them.
 *
 * READ-ONLY: it installs nothing and creates no agent. Reuses the same
 * `materialisePack({bundled})` seam the forge uses, so it can't drift from how
 * packs actually resolve.
 */
export function createForgePackOpenTool() {
  return {
    name: "forge_pack_open",
    label: "Open Pack (read)",
    description:
      "Open a BUNDLED PEK pack for reading/distilling (the 'hybrid' = synthesise-with-pack-inputs flow). Returns the pack's on-disk dir + a manifest (ROLE body, skill slugs + descriptions, welcome-pek presence). Read the skill bodies under <dir>/skills/<slug>/SKILL.md to seed `synthesise-peks` from an existing pack. Read-only: installs nothing, creates no agent. (A synthesised pack you just made is already a dir you can read directly -- use this for catalogue packs.)",
    parameters: ForgePackOpenInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const packId = textFromUnknown(params?.packId ?? "").trim();
      if (!packId) {
        return toolText({ ok: false, error: "missing_packId", message: "forge_pack_open requires a `packId`." });
      }

      const skillsDir = await materialisePack({ kind: "bundled", id: packId });
      if (!skillsDir) {
        return toolText({ ok: false, error: "pack_not_found", message: `No bundled pack '${packId}'.` });
      }
      const dir = nodePath.dirname(skillsDir);
      try {
        await fs.access(nodePath.join(dir, "template.yaml"));
      } catch {
        return toolText({
          ok: false,
          error: "pack_not_found",
          message: `No pack (template.yaml) for '${packId}' at ${dir}.`,
        });
      }

      let role = "";
      try {
        role = (await fs.readFile(nodePath.join(dir, "ROLE.md"), "utf-8")).trim();
      } catch {
        /* optional */
      }

      const skills: Array<{ slug: string; description: string }> = [];
      try {
        const entries = await fs.readdir(skillsDir, { withFileTypes: true });
        for (const e of entries) {
          if (!e.isDirectory()) {
            continue;
          }
          let description = "";
          try {
            const md = await fs.readFile(nodePath.join(skillsDir, e.name, "SKILL.md"), "utf-8");
            description = skillDescription(md);
          } catch {
            /* skill without a readable SKILL.md -- still list the slug */
          }
          skills.push({ slug: e.name, description });
        }
      } catch {
        /* no skills/ dir -- thin pack */
      }

      let welcomePek = false;
      try {
        await fs.access(nodePath.join(dir, "welcome-pek.md"));
        welcomePek = true;
      } catch {
        /* none */
      }

      return toolText({
        ok: true,
        packId,
        dir,
        skillsDir,
        role,
        skills,
        welcomePek,
        message: `Opened '${packId}' (${skills.length} skill(s)${welcomePek ? ", has welcome-pek" : ""}) at ${dir}. Read <dir>/skills/<slug>/SKILL.md to distil; do NOT copy verbatim -- synthesise.`,
      });
    },
  };
}
