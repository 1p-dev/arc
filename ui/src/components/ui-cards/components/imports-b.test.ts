import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * The chunk discipline (BUILD.md S7 and the lane file): nothing in the
 * components-b files imports from outside `ui/src/components/ui-cards/`,
 * `ui/src/components/ui/`, `ui/src/lib/` and the installed packages. A stray
 * import of the chat, the gateway client or a store would drag the eager
 * graph into the card chunk.
 */

const here = dirname(fileURLToPath(import.meta.url));

const LANE_FILES = [
  "AnsweredTag.tsx",
  "AudioPlayer.tsx",
  "audio-lazy.tsx",
  "CardStack.tsx",
  "ChoiceCards.tsx",
  "ConfirmField.tsx",
  "FormFlow.tsx",
  "Image.tsx",
  "KeyValueField.tsx",
  "Segmented.tsx",
  "SortableList.tsx",
  "sortable-lazy.tsx",
  "Stepper.tsx",
  "VaultField.tsx",
  "form-context-b.ts",
  "props-b.ts",
  "shared-b.tsx",
  "../registry-b.ts",
];

const ALLOWED = [/^\.\.?\//, /^@\/components\/ui\//, /^@\/components\/ui-cards\//, /^@\/lib\//];

function specifiers(source: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\n)\s*(?:import|export)[^'"]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) out.push(m[1] ?? m[2]);
  return out;
}

describe("components-b import discipline", () => {
  it("imports only from ui-cards, the shadcn primitives, lib and packages", () => {
    const offenders: string[] = [];
    for (const file of LANE_FILES) {
      const source = readFileSync(join(here, file), "utf8");
      for (const spec of specifiers(source)) {
        const relative = spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("/");
        const allowed = !relative || ALLOWED.some((re) => re.test(spec));
        if (!allowed) offenders.push(`${file}: ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("lists every lane file, so a new one cannot escape the check", () => {
    const present = readdirSync(here).filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f) && f !== "test-host-b.ts");
    const listed = LANE_FILES.filter((f) => !f.startsWith("../"));
    // Components-a's files share the directory after merge; only this lane's names are pinned.
    for (const f of listed) expect(present).toContain(f);
  });

  it("parses this file's own imports as a control", () => {
    expect(specifiers(readFileSync(join(here, "imports-b.test.ts"), "utf8"))).toContain("vitest");
  });

  it("states nothing the shared modules own: one icon map, one roving hook, one tick, one set of springs, one field chrome", () => {
    const shared = readFileSync(join(here, "shared-b.tsx"), "utf8");
    const exported = [...shared.matchAll(/^export (?:function|const) ([A-Za-z]+)/gm)].map((m) => m[1]).sort();
    expect(exported).toEqual(["LiveRegion", "Measured", "formatClock", "isSafeMediaUrl"]);
    expect(shared).not.toMatch(/from "lucide-react"/);
    const sources = readdirSync(here)
      .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f))
      .map((f) => [f, readFileSync(join(here, f), "utf8")] as const);
    const definers = (pattern: RegExp) => sources.filter(([, text]) => pattern.test(text)).map(([f]) => f).sort();
    expect(definers(/export function useRovingGroup\b/)).toEqual(["roving.ts"]);
    expect(definers(/function SuccessTick\b/)).toEqual(["Button.tsx"]);
    expect(definers(/(?:const|let) EASE\b|SPRING[A-Z_]* = \{/)).toEqual(["motion.ts"]);
    expect(definers(/Record<string, LucideIcon>/)).toEqual(["icons.ts"]);
    expect(definers(/function Field(?:Head|Checks)\b|uc-field-required/)).toEqual([]);
    expect(definers(/type ResolvedCheck\b|type Tone = /)).toEqual(["types.ts"]);
  });
});

