import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { block, contrast, indexCss as css, over, rgb, token } from "@/test/helpers/token-contrast";

/**
 * Dark-mode contrast contract for highlighted menu rows (`--accent`) and
 * chosen picker rows (`--row-current`). Light mode tokens stay untouched;
 * dark `--accent` lifts off `--popover` so pointer hover reads clearly,
 * highlighted secondary and destructive inks lift on the highlighted surface
 * alone to stay at 4.5:1 or better, and chosen rows sit one clear step above
 * hover with 4.5:1 text and 3:1 focus rings.
 */

const light = block(":root");
const dark = block(".dark");
const repoRoot = path.resolve(process.cwd(), "..");
const liveTokensCss = readFileSync(
  path.join(repoRoot, "runtime/assets/apps/arc-live/tokens.css"),
  "utf8",
);
const dropdownMenuSource = readFileSync(
  path.join(process.cwd(), "src/components/ui/dropdown-menu.tsx"),
  "utf8",
);
const pickerStylesSource = readFileSync(
  path.join(process.cwd(), "src/components/chat/model-picker/pickerStyles.ts"),
  "utf8",
);

function liveDarkBlock(): string {
  const start = liveTokensCss.indexOf(':root[data-theme="dark"] {');
  expect(start, "arc-live dark token block").toBeGreaterThan(-1);
  const end = liveTokensCss.indexOf("\n}", start);
  return liveTokensCss.slice(start, end);
}

describe("dark highlighted menu rows (--accent)", () => {
  it("lifts dark --accent clearly off --popover and mirrors it in Live arc, leaving --muted, --secondary and light untouched", () => {
    expect(token(dark, "accent")).toBe("40 3% 24%");
    expect(token(dark, "muted")).toBe("30 2% 19%");
    expect(token(dark, "secondary")).toBe("30 2% 19%");
    expect(token(liveDarkBlock(), "accent")).toBe("40 3% 24%");

    expect(contrast(token(dark, "accent"), token(dark, "popover"))).toBeGreaterThanOrEqual(1.2);
    expect(contrast(token(dark, "accent"), token(dark, "card"))).toBeGreaterThanOrEqual(1.2);

    // Light mode stays byte-for-byte unchanged.
    expect(token(light, "popover")).toBe("0 0% 100%");
    expect(token(light, "accent")).toBe("50 12% 91%");
    expect(token(light, "muted")).toBe("50 12% 91%");
    expect(token(light, "secondary")).toBe("50 12% 91%");
    expect(token(light, "muted-foreground")).toBe("45 2% 38%");
    expect(token(light, "destructive")).toBe("0 84% 60%");
  });

  it("keeps primary, muted, destructive and description text at 4.5:1 or better on dark --accent", () => {
    const surface = token(dark, "accent");
    const primary = token(dark, "accent-foreground");
    const muted = token(dark, "accent-muted-foreground");
    const destructive = token(dark, "accent-destructive");
    const description = over(rgb(muted), rgb(primary), 0.75);

    expect(contrast(primary, surface), "primary text on --accent").toBeGreaterThanOrEqual(4.5);
    expect(contrast(muted, surface), "muted text on --accent").toBeGreaterThanOrEqual(4.5);
    expect(contrast(destructive, surface), "destructive text on --accent").toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrast(description, surface), "model description on --accent").toBeGreaterThanOrEqual(
      4.5,
    );
  });

  it("keeps focus rings and off switches at 3:1 or better on dark --accent", () => {
    const surface = token(dark, "accent");
    expect(
      contrast(token(dark, "focus-ring"), surface),
      "--focus-ring on --accent",
    ).toBeGreaterThanOrEqual(3);
    expect(
      contrast(token(dark, "switch-off"), surface),
      "--switch-off on --accent",
    ).toBeGreaterThanOrEqual(3);
  });

  it("scopes the lighter muted and destructive inks to highlighted dark rows in shared CSS and removes shortcut opacity", () => {
    expect(css).toContain("--muted-foreground: var(--accent-muted-foreground);");
    expect(css).toContain("--destructive: var(--accent-destructive);");
    expect(css).toContain("--tone-danger-fg: var(--accent-destructive);");
    // DropdownMenuShortcut keeps opaque text-muted-foreground so it inherits --accent-muted-foreground on dark highlight.
    const shortcutBlock = dropdownMenuSource.match(/const DropdownMenuShortcut[\s\S]*?};/);
    expect(shortcutBlock, "DropdownMenuShortcut").not.toBeNull();
    expect(shortcutBlock![0]).toContain("text-muted-foreground");
    expect(shortcutBlock![0]).not.toContain("opacity-60");
  });
});

describe("chosen rows beside hovered rows in dark pickers (--row-current)", () => {
  it("drops the dark sidebar-primary hover override from model picker ROW_HOVER and lifts ROW_CURRENT clearly above hover", () => {
    const rowHover = pickerStylesSource.match(/export const ROW_HOVER\s*=[\s\S]*?;/);
    expect(rowHover, "ROW_HOVER").not.toBeNull();
    expect(rowHover![0]).not.toContain("dark:hover:bg-sidebar-primary");
    expect(rowHover![0]).not.toContain("dark:focus-visible:bg-sidebar-primary");

    const rowCurrent = pickerStylesSource.match(/export const ROW_CURRENT\s*=[\s\S]*?;/);
    expect(rowCurrent, "ROW_CURRENT").not.toBeNull();
    expect(rowCurrent![0]).toContain("row-current-surface");
    expect(rowCurrent![0]).toContain("hover:bg-sidebar-primary");

    const menu = token(dark, "popover");
    const hovered = token(dark, "accent");
    const chosen = token(dark, "row-current");

    expect(contrast(chosen, menu), "chosen vs menu").toBeGreaterThanOrEqual(1.45);
    expect(contrast(chosen, hovered), "chosen vs hovered").toBeGreaterThanOrEqual(1.2);
  });

  it("keeps primary, muted, destructive and description text at 4.5:1+ and rings at 3:1+ on dark --row-current", () => {
    const chosen = token(dark, "row-current");
    const primary = token(dark, "foreground");
    const muted = token(dark, "row-current-muted-foreground");
    const destructive = token(dark, "row-current-destructive");
    const ring = token(dark, "row-current-ring");
    const description = over(rgb(muted), rgb(primary), 0.75);

    expect(contrast(primary, chosen), "primary text on --row-current").toBeGreaterThanOrEqual(4.5);
    expect(contrast(muted, chosen), "muted text on --row-current").toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(destructive, chosen),
      "destructive text on --row-current",
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(description, chosen),
      "model description on --row-current",
    ).toBeGreaterThanOrEqual(4.5);
    expect(contrast(ring, chosen), "focus ring on --row-current").toBeGreaterThanOrEqual(3);
  });

  it("aligns composer trigger hover classes beside --accent controls", () => {
    for (const rel of [
      "src/components/chat/model-picker/ModelEffortPicker.tsx",
      "src/components/pools/ChatPoolChip.tsx",
      "src/components/pools/HarnessPoolChip.tsx",
    ]) {
      const src = readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src, rel).not.toContain("dark:hover:bg-sidebar-primary");
    }
  });
});
