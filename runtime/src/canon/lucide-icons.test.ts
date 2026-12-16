import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ICONS, RESERVED_ICONS, TONES } from "./a2ui-chat-catalogue.mjs";
import {
  isAllowedChoiceIcon,
  LUCIDE_ICON_NAMES,
  LUCIDE_ICONS_VERSION,
  normaliseChoiceColour,
  normaliseChoiceIcon,
} from "./lucide-icons.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const uiLucideDir = path.join(repoRoot, "ui", "node_modules", "lucide-react");
const uiLucideIconsDir = path.join(uiLucideDir, "dist", "esm", "icons");
const uiPackageLockPath = path.join(repoRoot, "ui", "package-lock.json");

describe("lucide-icons.json pins to the installed lucide-react package", () => {
  it("matches the ui lockfile lucide-react version and non-empty sorted kebab-case list", () => {
    const lock = JSON.parse(fs.readFileSync(uiPackageLockPath, "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };
    const lockedVersion = lock.packages?.["node_modules/lucide-react"]?.version;
    expect(lockedVersion).toBeTruthy();
    expect(LUCIDE_ICONS_VERSION).toBe(lockedVersion);
    expect(LUCIDE_ICON_NAMES.length).toBe(1744);
    expect([...LUCIDE_ICON_NAMES].toSorted()).toEqual([...LUCIDE_ICON_NAMES]);
    expect(new Set(LUCIDE_ICON_NAMES).size).toBe(LUCIDE_ICON_NAMES.length);
  });

  it("matches every icon shipped by ui/node_modules/lucide-react when installed", () => {
    if (!fs.existsSync(uiLucideIconsDir)) {
      // On runtime-only runners without ui/node_modules, the lockfile version + count test above pins the snapshot.
      return;
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(uiLucideDir, "package.json"), "utf8")) as {
      version?: string;
    };
    expect(LUCIDE_ICONS_VERSION).toBe(pkg.version);
    const installedIcons = fs
      .readdirSync(uiLucideIconsDir)
      .filter((file) => file.endsWith(".js"))
      .map((file) => file.slice(0, -3))
      .toSorted();
    expect([...LUCIDE_ICON_NAMES]).toEqual(installedIcons);
  });

  it("includes all 49 card icons and icons outside that subset (e.g. rocket, eye-off, pause, play)", () => {
    for (const name of ICONS) {
      expect(isAllowedChoiceIcon(name), name).toBe(true);
    }
    for (const name of ["rocket", "eye-off", "pause", "play", "flame", "sparkles", "trash-2"]) {
      expect(isAllowedChoiceIcon(name), name).toBe(true);
    }
  });

  it("refuses every RESERVED_ICONS chrome mark", () => {
    for (const reserved of RESERVED_ICONS) {
      expect(isAllowedChoiceIcon(reserved), reserved).toBe(false);
      const result = normaliseChoiceIcon(reserved);
      expect(result.icon).toBeUndefined();
      expect(result.warning).toContain(reserved);
    }
  });

  it("drops unknown icons with a warning and never throws", () => {
    expect(normaliseChoiceIcon("definitely-not-a-lucide-icon")).toEqual({
      warning: "icon 'definitely-not-a-lucide-icon' isn't in the set, so it was left off.",
    });
    expect(normaliseChoiceIcon("rocket")).toEqual({ icon: "rocket" });
    expect(normaliseChoiceIcon("  Rocket  ")).toEqual({ icon: "rocket" });
    expect(normaliseChoiceIcon(undefined)).toEqual({});
    expect(normaliseChoiceIcon("")).toEqual({});
  });

  it("validates TONES and aliases and coerces unknown colours to neutral with a warning", () => {
    for (const tone of TONES) {
      expect(normaliseChoiceColour(tone)).toEqual({ colour: tone });
    }
    expect(normaliseChoiceColour("red")).toEqual({ colour: "danger" });
    expect(normaliseChoiceColour("green")).toEqual({ colour: "success" });
    expect(normaliseChoiceColour("primary")).toEqual({ colour: "brand" });
    expect(normaliseChoiceColour("amber")).toEqual({ colour: "warning" });
    expect(normaliseChoiceColour("orange")).toEqual({ colour: "warning" });
    expect(normaliseChoiceColour("blue")).toEqual({ colour: "info" });
    expect(normaliseChoiceColour("magenta")).toEqual({
      colour: "neutral",
      warning: "colour 'magenta' isn't in the set, so 'neutral' was used.",
    });
    expect(normaliseChoiceColour(undefined)).toEqual({});
  });
});
