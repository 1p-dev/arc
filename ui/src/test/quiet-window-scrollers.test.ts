import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * No window gets narrower when its scroll bar appears: what scrolls down in it is a `QuietScroller`, or the window
 * asks for `scrolls`. A plain `overflow-y-auto` on a <div> or on the window itself takes 10 px on a desktop.
 */
const WINDOWS = [
  "components/FormSheet.tsx",
  "components/FullscreenMdEditor.tsx",
  "components/ModelInfoModal.tsx",
  "components/ModelPickerModal.tsx",
  "components/ProviderDetailModal.tsx",
  "components/add-account/AddAccountChooser.tsx",
  "components/add-account/AddAccountDialog.tsx",
  "components/chat-settings/ChatSettingsDialog.tsx",
  "components/chat/VoiceRecordingOptions.tsx",
  "components/connections/ChannelConnectDialog.tsx",
  "components/connections/ConnectDialog.tsx",
  "components/cron/CronJobForm.tsx",
  "components/memory-providers/ConnectMemorySheet.tsx",
  "components/memory-providers/ConnectedMemorySheet.tsx",
  "components/memory-providers/MemoryLastStep.tsx",
  "components/memory-providers/MemorySpacesStep.tsx",
  "components/settings/RoutingSection.tsx",
  "components/settings/used-for/AddProviderLastStep.tsx",
  "components/settings/vault/VaultItemEditorDialog.tsx",
  "components/setup/ProviderSetupScreen.tsx",
  "components/sharing/ShareDialog.tsx",
  "components/sharing/ShareSendsList.tsx",
  "components/workspace/FormConnectModal.tsx",
  "pages/Contacts.tsx",
  "pages/SidekickView.tsx",
  "pages/admin/harnesses/HarnessResetDialog.tsx",
  "pages/api-keys/ApiKeysDialogs.tsx",
  "pages/projects/FoldSourcesPanel.tsx",
];

/** Every opening tag of the file, whole, however many lines it takes, without the comments in it. */
function openingTags(file: string): string[] {
  const source = file.replace(/^\s*\/\/.*$/gm, "");
  return [...source.matchAll(/<([A-Za-z]+)(?=[\s>])/g)].map((match) => {
    let depth = 0;
    let at = match.index;
    for (; at < source.length; at += 1) {
      if (source[at] === "{") depth += 1;
      else if (source[at] === "}") depth -= 1;
      else if (source[at] === ">" && depth === 0 && source[at - 1] !== "=") break;
    }
    return source.slice(match.index, at + 1);
  });
}

/** Windows with a scroller of their own over the whole inside, and the opaque tone it has to paint (the window's). */
const GROUNDS = [
  ["components/settings/RoutingSection.tsx", "bg-card"],
  ["pages/admin/harnesses/HarnessResetDialog.tsx", "bg-background"],
];

describe("the windows' scrollers", () => {
  it.each(GROUNDS)("%s paints its scroller %s, so Chrome need not paint it again on every frame", (file, tone) => {
    const scrollers = openingTags(readFileSync(resolve(process.cwd(), "src", file), "utf8")).filter((tag) => tag.startsWith("<QuietScroller"));
    expect(scrollers).toHaveLength(1);
    expect(scrollers[0].split(/[\s"]+/)).toContain(tone);
  });

  it("the storage form hands its tone down from its own box, above the scroller", () => {
    const tags = openingTags(readFileSync(resolve(process.cwd(), "src", "components/workspace/FormConnectModal.tsx"), "utf8"));
    const setting = tags.filter((tag) => tag.includes("[--window-ground:var(--card)]"));
    expect(setting).toHaveLength(1);
    expect(setting[0]).toMatch(/^<div\b[^]*\bbg-card\b/);
  });

  it.each(WINDOWS)("%s has none that takes room for its bar", (file) => {
    const tags = openingTags(readFileSync(resolve(process.cwd(), "src", file), "utf8"));
    const plain = tags.filter(
      (tag) =>
        /\boverflow-(y-)?auto\b|\bFRAME_SCROLLER\b|\bBODY_(DESKTOP|PHONE)\b|\{(RAIL|BODY)\}/.test(tag) &&
        !/^<(QuietScroller|TabsContent asChild)\b/.test(tag),
    );
    expect(plain).toEqual([]);
    expect(tags.some((tag) => /^<(QuietScroller|ScrollingWindow)\b/.test(tag) || /^<(Dialog|Sheet)Content\b[^]*\bscrolls\b/.test(tag))).toBe(true);
  });
});
