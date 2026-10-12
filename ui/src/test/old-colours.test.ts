import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SIDEBAR_TAB_CLASSES } from "@/components/nav/sidebar-tab";
import { PREVIEW_CONTROL_BUTTON, PREVIEW_CONTROLS_SURFACE } from "@/components/right-panel/preview-controls";
import { generateIconSvg } from "@/lib/generate-icon";
import { PERSON_AVATAR_DATA_URI } from "@/lib/person-avatar";
import { CATEGORY_CHIP_CLASS } from "@/lib/templates";
import { EDGE_TAB_BASE } from "@/site-assist/edge-tab";

/**
 * The old colour scheme's leftovers (planning/ui-shell rulings 4 and 7, B24,
 * B34). The navy, the cyan and the indigo are retired, the primary is the
 * warm near-black in light and the near-white in dark, and colour is kept for
 * meaning: status, severity, agent avatars, charts. These pin the sweep that
 * moved the edge tabs and the preview controls onto the floating surface and
 * took the decorative blue, sky, indigo, violet and cyan out of the chrome.
 */

const read = (path: string) => readFileSync(path, "utf8");

/** Tailwind palette classes in the retired cool hues (and slate, which has no
 *  dark value where it was used). Status and avatar colours use tokens or
 *  other hues, so a hit in these files is a regression. */
const RETIRED_PALETTE =
  /\b(?:bg|text|border|border-[ltrb]|ring|from|to|via|fill|stroke|outline|decoration)-(?:blue|indigo|violet|purple|sky|cyan|slate)-\d{2,3}\b/;

const floatingSurface = ["bg-card", "text-muted-foreground", "shadow-raised", "hover:bg-accent", "hover:text-foreground"];

describe("the edge tabs wear the floating surface", () => {
  it("the assist panel's tab, open and closed, is opaque card on the raised tier", () => {
    const classes = EDGE_TAB_BASE.split(/\s+/);
    for (const cls of floatingSurface) expect(classes).toContain(cls);
    // Keeps the bookmark geometry the two states share.
    for (const cls of ["h-14", "w-6"]) expect(classes).toContain(cls);
    // No filled primary slab, no old shadow, no translucent fill.
    expect(EDGE_TAB_BASE).not.toMatch(/bg-primary|text-primary-foreground|shadow-lg|text-white|brand-icon|\/\d{2}\b/);
    // `.shell-backed` sets position: relative from unlayered CSS and would
    // beat the `fixed` and `absolute` the two callers position the tab with.
    expect(EDGE_TAB_BASE).not.toContain("shell-backed");
  });

  it("the Admin sidebar's collapse tab drops the coloured ring and tint", () => {
    const classes = SIDEBAR_TAB_CLASSES.split(/\s+/);
    for (const cls of floatingSurface) expect(classes).toContain(cls);
    expect(SIDEBAR_TAB_CLASSES).not.toMatch(/brand-icon|shadow-md|linear-gradient|\bborder\b/);
  });
});

describe("the preview controls wear the floating surface", () => {
  it("the shared pill is .shell-float with no frost and no dark slab", () => {
    expect(PREVIEW_CONTROLS_SURFACE.split(/\s+/)).toContain("shell-float");
    expect(PREVIEW_CONTROLS_SURFACE).not.toMatch(/backdrop-blur|gray-900|white\//);
    for (const cls of ["text-muted-foreground", "hover:bg-accent", "hover:text-foreground"]) {
      expect(PREVIEW_CONTROL_BUTTON.split(/\s+/)).toContain(cls);
    }
  });

  it("both preview panes use it, and nothing frosted or white-on-dark is left", () => {
    for (const file of ["src/components/right-panel/FilePreviewPane.tsx", "src/components/right-panel/UrlPreviewPane.tsx"]) {
      const source = read(file);
      expect(source, file).toContain("PREVIEW_CONTROLS_SURFACE");
      expect(source, file).not.toMatch(/backdrop-blur|bg-gray-900|text-white\/|hover:bg-white\/|bg-white\b/);
    }
  });

  it("the artifact buttons, the image zoom pill and the file modal arrows are opaque", () => {
    const artifact = read("src/components/chat-artifacts/ArtifactPane.tsx");
    expect(artifact).not.toMatch(/bg-white\b/);
    expect(artifact.match(/shell-float/g)?.length).toBe(3);
    expect(read("src/components/workspace/viewers/ImageViewer.tsx")).not.toMatch(/backdrop-blur|bg-card\/\d/);
    expect(read("src/components/workspace/WorkspaceFileModal.tsx")).not.toMatch(/bg-background\/80 border border-border shadow-lg/);
  });
});

describe("no decorative cool hue is left in the swept files", () => {
  const SWEPT = [
    "src/components/right-panel/FilePreviewPane.tsx",
    "src/components/right-panel/UrlPreviewPane.tsx",
    "src/components/right-panel/forgePreviewShared.tsx",
    "src/components/chat-artifacts/ArtifactPane.tsx",
    "src/components/workspace/CloudMountsPanel.tsx",
    "src/components/workspace/FoldPanel.tsx",
    "src/components/CreateAgentModal.tsx",
    "src/components/UsageBar.tsx",
    "src/components/PromptTab.tsx",
    "src/components/setup/PairingPrompt.tsx",
    "src/components/chat/AgentSlider.tsx",
    "src/components/assistant-ui/thread/cards.tsx",
    "src/components/assistant-ui/thread/ProgressLog.tsx",
    "src/components/PassthroughIndicator.tsx",
    "src/lib/templates.ts",
    "src/pages/Webhooks.tsx",
    "src/pages/Contacts.tsx",
    "src/pages/projects/ProjectSkillsPanel.tsx",
  ];

  it.each(SWEPT)("%s", (file) => {
    expect(read(file)).not.toMatch(RETIRED_PALETTE);
  });

  it("the template category chip is one neutral chip, shared by the agent modal", () => {
    expect(CATEGORY_CHIP_CLASS).toBe("bg-muted text-foreground");
    expect(read("src/components/CreateAgentModal.tsx")).not.toContain("CATEGORY_COLOURS");
  });

  it("Search's result types are neutral; the agent avatars keep their pastels", () => {
    const search = read("src/pages/Search.tsx");
    const typeMeta = search.slice(search.indexOf("const HIT_TYPE_META"), search.indexOf("};", search.indexOf("const HIT_TYPE_META")));
    expect(typeMeta).not.toMatch(/color|badgeBg|bg-|text-/);
    expect(search).not.toMatch(/text-\[hsl\(var\(--status-running\)\)\] dark:text-\[hsl\(var\(--status-running\)\)\] hover:underline/);
  });

  it("the flow run's goto event is not indigo", () => {
    expect(read("src/pages/FlowRunDetail.tsx")).not.toMatch(/text-indigo-\d/);
  });
});

describe("hard-coded old colours", () => {
  it("the generated app icon is the light primary, not the old cyan-blue", () => {
    const svg = generateIconSvg("E");
    expect(svg).toContain('fill="#262523"');
    expect(svg).toContain('fill="#FCFCFA"');
    expect(svg).not.toMatch(/#0099ff/i);
  });

  it("the runtime's fallback icon draws the same colours (the copy is pinned)", () => {
    const runtime = read("../runtime/src/branding/defaults.ts");
    const fallback = runtime.slice(runtime.indexOf("export function fallbackIconSvg"), runtime.indexOf("export function ogSvg"));
    expect(fallback).toContain('fill="#262523"');
    expect(fallback).toContain('fill="#FCFCFA"');
    expect(fallback).not.toMatch(/#0099ff/i);
  });

  it("the selected flow card strokes the ring tone, not the old primary blue", () => {
    const card = read("src/components/flowdown/FlowCard.tsx");
    expect(card).not.toMatch(/#4f6ef7/i);
    expect(card).toContain('const SELECTED_BORDER = "currentColor"');
    expect(card).toMatch(/className="fc-rough-border text-ring"/);
  });

  it("the audio waveform reads the theme's tokens", () => {
    const player = read("src/components/workspace/viewers/AudioPlayer.tsx");
    expect(player).not.toMatch(/#60a5fa|#1d4ed8/i);
    expect(player).toContain('getPropertyValue("--primary")');
    expect(player).toContain('getPropertyValue("--muted-foreground")');
  });

  it("the default person silhouette is warm grey, not slate", () => {
    const svg = decodeURIComponent(PERSON_AVATAR_DATA_URI);
    expect(svg).not.toMatch(/#94a3b8|#f1f5f9/i);
    expect(svg).toContain("#a7a6a2");
  });

  it("native checkboxes, radios and ranges take the primary instead of the browser's blue", () => {
    expect(read("src/index.css")).toMatch(/input,\s*progress \{\s*accent-color: hsl\(var\(--primary\)\);/);
  });

  it("the dashboard wears the shared page wash, and its branding card has no grey glow", () => {
    const dashboard = read("src/pages/Dashboard.tsx");
    expect(dashboard).toContain("page-backdrop");
    expect(dashboard).not.toContain("--brand-icon");
    expect(read("src/components/dashboard/DashboardStatusRow.tsx")).not.toMatch(/bg-brand-icon\/10 blur/);
  });

  it("the dead Vite starter stylesheet is gone", () => {
    expect(existsSync("src/App.css")).toBe(false);
  });
});
