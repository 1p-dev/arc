import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import resolveConfig from "tailwindcss/resolveConfig";
import { describe, expect, it } from "vitest";
import config from "../../tailwind.config";
import { block, contrast, over, rgb, token } from "@/test/helpers/token-contrast";

/**
 * Small green, orange/amber and red words on the page, on a card and on a tint of their own colour.
 * The raw status colours and light --destructive sit under 4.5:1 in light (about 2.6:1, 2.1:1 and 3.8:1 on a card),
 * so text-success, text-warning and text-destructive map in tailwind.config.ts to --tone-*-fg, and explicit sites
 * use --tone-success-fg, --tone-warning-fg and --tone-danger-fg directly.
 */
const src = path.resolve(process.cwd(), "src");
const status = readFileSync(path.join(src, "styles/figma-tokens.css"), "utf8");
const light = block(":root");
const dark = block(".dark");
const THEMES = [
  ["light", light],
  ["dark", dark],
] as const;
const TONES: ReadonlyArray<{ name: string; fg: string; tint: (body: string) => ReturnType<typeof rgb> }> = [
  { name: "success", fg: "tone-success-fg", tint: () => rgb(token(status, "status-done")) },
  { name: "warning", fg: "tone-warning-fg", tint: () => rgb(token(status, "status-warn")) },
  { name: "danger", fg: "tone-danger-fg", tint: (body) => rgb(token(body, "destructive")) },
];
const STATUS_PAIRS = [
  ["status-done", "tone-success-fg"],
  ["status-warn", "tone-warning-fg"],
] as const;

/** Still to fix: kept empty now that every weak status-word tint site uses --tone-*-fg. */
const WAITING = new Set<string>([]);

/** How far a word's colour can stand from its tint: a wrapped class list, an object's next key, or an icon in its circle. */
const NEAR = 3;

function weakWords(source: string): string[] {
  const lines = source.split("\n");
  return lines.filter((line, i) => {
    const around = lines.slice(Math.max(0, i - NEAR), i + NEAR + 1);
    return STATUS_PAIRS.some(([hue]) => {
      const tint = new RegExp(`(?<![\\w:-])bg-\\[(?:hsl\\(var\\(--${hue}\\) ?/|color-mix\\([^\\]]*--${hue}\\))`);
      return line.includes(`text-[hsl(var(--${hue}))]`) && around.some((near) => tint.test(near));
    });
  });
}

function heavyToneTintWords(source: string): string[] {
  const lines = source.split("\n");
  const heavyTint = /(?<![\w:-])bg-(success|warning|destructive)\/(?:2\d|3\d)\b/g;
  return lines.filter((line, i) => {
    const matches = [...line.matchAll(heavyTint)];
    if (matches.length === 0) return false;
    const around = lines.slice(Math.max(0, i - 2), i + 3);
    return matches.some((m) => {
      const words = new RegExp(`\\btext-${m[1]}(?![\\w-])`);
      return around.some((near) => words.test(near));
    });
  });
}

describe("small green, orange and red words", () => {
  it.each(TONES)("--$fg reaches 4.5:1 on the page, on a card and on 10%, 12% and 15% of its own tint in light and dark", ({ fg, tint }) => {
    for (const [themeName, body] of THEMES) {
      const fgRgb = rgb(token(body, fg));
      const tintRgb = tint(body);
      for (const surfaceName of ["background", "card"] as const) {
        const surface = rgb(token(body, surfaceName));
        expect(contrast(fgRgb, surface), `${themeName} --${fg} on --${surfaceName}`).toBeGreaterThanOrEqual(4.5);
        for (const alpha of [0.10, 0.12, 0.15]) {
          expect(
            contrast(fgRgb, over(tintRgb, surface, alpha)),
            `${themeName} --${fg} on ${Math.round(alpha * 100)}% tint over --${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("dark --tone-danger-fg stays a true red and reaches 4.5:1 on 16% --tone-danger tint too", () => {
    const fgRgb = rgb(token(dark, "tone-danger-fg"));
    // Keeps clear red saturation rather than washing to pink (#FCA5A5 has r - g = 87; #FF8A8A has 117).
    expect(fgRgb[0] - fgRgb[1], "dark red chroma (r - g)").toBeGreaterThanOrEqual(105);
    const dangerHue = rgb(token(light, "tone-danger"));
    for (const surfaceName of ["background", "card"] as const) {
      const surface = rgb(token(dark, surfaceName));
      expect(
        contrast(fgRgb, over(dangerHue, surface, 0.16)),
        `dark --tone-danger-fg on 16% --tone-danger over --${surfaceName}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("the raw status hues and light --destructive are under 4.5:1 in light, which is why words take --tone-*-fg", () => {
    const card = rgb(token(light, "card"));
    for (const [hue] of STATUS_PAIRS) {
      const colour = rgb(token(status, hue));
      expect(contrast(colour, card)).toBeLessThan(3);
      expect(contrast(colour, over(colour, card, 0.12))).toBeLessThan(3);
    }
    const destructive = rgb(token(light, "destructive"));
    expect(contrast(destructive, card)).toBeLessThan(4.5);
    expect(contrast(destructive, over(destructive, card, 0.12))).toBeLessThan(4.5);
  });

  it("maps text-destructive, text-success and text-warning to --tone-*-fg without changing backgrounds, borders or *-foreground", () => {
    const resolved = resolveConfig(config).theme;
    const group = (bucket: unknown, key: string) => (bucket as Record<string, Record<string, string>>)[key];

    expect(group(resolved.textColor, "destructive").DEFAULT).toBe("hsl(var(--tone-danger-fg))");
    expect(group(resolved.textColor, "success").DEFAULT).toBe("hsl(var(--tone-success-fg))");
    expect(group(resolved.textColor, "warning").DEFAULT).toBe("hsl(var(--tone-warning-fg))");

    expect(group(resolved.textColor, "destructive").foreground).toBe("hsl(var(--destructive-foreground))");
    expect(group(resolved.textColor, "success").foreground).toBe("hsl(var(--success-foreground))");
    expect(group(resolved.textColor, "warning").foreground).toBe("hsl(var(--warning-foreground))");

    expect(group(resolved.backgroundColor, "destructive").DEFAULT).toBe("hsl(var(--destructive))");
    expect(group(resolved.backgroundColor, "success").DEFAULT).toBe("hsl(var(--success))");
    expect(group(resolved.backgroundColor, "warning").DEFAULT).toBe("hsl(var(--warning))");
    expect(group(resolved.borderColor, "destructive").DEFAULT).toBe("hsl(var(--destructive))");
  });

  it("finds the weak status-on-tint form, and nowhere in the app uses it", () => {
    expect(weakWords('"bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]"')).toHaveLength(1);
    expect(weakWords('bg: "bg-[hsl(var(--status-warn)/0.10)]",\ntext: "text-[hsl(var(--status-warn))]",')).toHaveLength(1);
    expect(weakWords('"bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]"')).toEqual([]);
    const found = readdirSync(src, { recursive: true, encoding: "utf8" })
      .map((file) => file.split(path.sep).join("/"))
      .filter((file) => /\.tsx?$/.test(file) && !/\.(test|spec)\.tsx?$/.test(file) && !file.startsWith("test/"))
      .filter((file) => !WAITING.has(file))
      .flatMap((file) => weakWords(readFileSync(path.join(src, file), "utf8")).map((line) => `${file}: ${line.trim()}`));
    expect(found).toEqual([]);
  });

  it("keeps bg-success|warning|destructive/20 or stronger off matching tone words (light green /20 on page and dark red /20 on card fall under 4.5:1)", () => {
    expect(heavyToneTintWords('<span className="bg-destructive/20 text-destructive">Failed</span>')).toHaveLength(1);
    expect(heavyToneTintWords('<span className="bg-success/20 text-success">Done</span>')).toHaveLength(1);
    expect(heavyToneTintWords('<span className="bg-warning/20 text-warning">Working</span>')).toHaveLength(1);
    expect(heavyToneTintWords('<span className="bg-destructive/15 text-destructive">Failed</span>')).toEqual([]);
    expect(heavyToneTintWords('<span className="bg-success/15 text-success">Done</span>')).toEqual([]);
    expect(heavyToneTintWords('<span className="bg-warning/15 text-warning">Working</span>')).toEqual([]);
    expect(heavyToneTintWords('<button className="bg-destructive/10 text-destructive hover:bg-destructive/20" />')).toEqual([]);
    const found = readdirSync(src, { recursive: true, encoding: "utf8" })
      .map((file) => file.split(path.sep).join("/"))
      .filter((file) => /\.tsx?$/.test(file) && !/\.(test|spec)\.tsx?$/.test(file) && !file.startsWith("test/"))
      .flatMap((file) => heavyToneTintWords(readFileSync(path.join(src, file), "utf8")).map((line) => `${file}: ${line.trim()}`));
    expect(found).toEqual([]);
  });

  it("uses readable tones for task result status labels in TeamChatMessageCard", () => {
    const source = readFileSync(path.join(src, "components/chat/TeamChatMessageCard.tsx"), "utf8");
    expect(source).toContain('ok: "text-[hsl(var(--tone-success-fg))]"');
    expect(source).toContain('failed: "text-destructive"');
    expect(source).toContain('warn: "text-[hsl(var(--tone-warning-fg))]"');
  });
});
