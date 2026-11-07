/**
 * The chunk discipline (private-repo/1p/plans/ui-cards/): nothing in
 * the card components or their styles imports from outside
 * `ui/src/components/ui-cards/`, `ui/src/components/ui/`, `ui/src/lib/` and
 * the installed packages. Seam S8 adds the reason: no component may reach the
 * engine, the gateway, the router or any store, and the lazy card chunk must
 * not drag the app's pages in with it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const componentsDir = __dirname;
const uiCardsDir = path.resolve(__dirname, "..");
const uiSrc = path.resolve(__dirname, "../../..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? walk(file) : [file];
  });
}

const SPECIFIER = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  for (const match of text.matchAll(SPECIFIER)) out.push(match[1] ?? match[2] ?? match[3]);
  return out;
}

/**
 * The one import from the app, with its reason: the markdown field's editor loads as a chunk of its own through
 * TextField's lazy import, never in the card chunk, so it drags no page into it (RichTextField.tsx).
 */
const LAZY_EDITOR = { file: path.join("components", "ui-cards", "components", "RichTextField.tsx"), specifier: "@/components/MarkdownEditor" };

function allowed(file: string, specifier: string): boolean {
  if (file.endsWith(LAZY_EDITOR.file) && specifier === LAZY_EDITOR.specifier) return true;
  if (specifier.startsWith("@/")) {
    return specifier.startsWith("@/components/ui/") || specifier.startsWith("@/components/ui-cards/") || specifier.startsWith("@/lib/");
  }
  if (specifier.startsWith(".")) {
    const resolved = path.resolve(path.dirname(file), specifier);
    return resolved.startsWith(uiCardsDir + path.sep) || resolved.startsWith(path.join(uiSrc, "components", "ui") + path.sep) || resolved.startsWith(path.join(uiSrc, "lib") + path.sep);
  }
  if (specifier.startsWith("/")) return false;
  // A bare package name, or node's own modules in a test.
  return true;
}

describe("import discipline", () => {
  const files = [...walk(componentsDir), ...walk(path.join(uiCardsDir, "styles"))].filter((file) => /\.(tsx?|css)$/.test(file));

  it("sees the components it is about to check", () => {
    expect(files.some((file) => file.endsWith("Button.tsx"))).toBe(true);
    expect(files.some((file) => file.endsWith("components.css"))).toBe(true);
    expect(specifiers(path.join(componentsDir, "Button.tsx"))).toContain("framer-motion");
  });

  it("imports nothing but React's types into the contract file", () => {
    expect(specifiers(path.join(componentsDir, "contract.ts"))).toEqual(["react"]);
  });

  it("keeps every import inside ui-cards, the shadcn primitives, lib and installed packages", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (file.endsWith(".css")) {
        const text = readFileSync(file, "utf8");
        if (/@import\b/.test(text)) offenders.push(`${path.relative(uiSrc, file)}: @import`);
        continue;
      }
      for (const specifier of specifiers(file)) {
        if (!allowed(file, specifier)) offenders.push(`${path.relative(uiSrc, file)}: ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("would catch a reach into the app", () => {
    const file = path.join(componentsDir, "Text.tsx");
    expect(allowed(file, "@/components/assistant-ui/thread/markdown")).toBe(false);
    expect(allowed(file, "@/gateway/hooks")).toBe(false);
    expect(allowed(file, "../../assistant-ui/thread/markdown")).toBe(false);
    expect(allowed(file, "../host/engine")).toBe(true);
    expect(allowed(file, "@/components/ui/button")).toBe(true);
    expect(allowed(file, "react")).toBe(true);
  });
});
