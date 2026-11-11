import { SETTINGS_SUB_TABS } from "./agent-settings-tabs";

/**
 * The agent page's submenus for Info and Skills, which entry a URL path
 * segment names, and where links from before a section moved now land.
 * Settings' and Advanced's sections live in their own files. The page reads
 * the entry from the URL (`/agents/<id>/<tab>/<entry>`) and draws the submenu
 * under its menu, so a tab's sections are linkable and survive a reload.
 */

/**
 * The agent page's menu, in order (operator, 2026-11-11). No Chat tab: the
 * agent's chats live in the agent-scoped sidebar and on the chat surface. No
 * Task tab: an old `/task` link opens the first tab. Settings holds what the
 * operator changes often (permissions, models, voice, memory); Advanced keeps
 * tools, the captured prompt and the danger zone.
 */
export const AGENT_PAGE_TABS = ["Info", "Workspace", "Skills", "Settings", "Projects", "Advanced"] as const;

export type AgentPageTab = (typeof AGENT_PAGE_TABS)[number];

/** A tab's label: the first tab is the agent itself, so it carries the agent's name. */
export function agentTabLabel(tab: AgentPageTab, agentName: string): string {
  return tab === "Info" ? agentName : tab;
}

/**
 * Info's instruction files. No USER.md: what agents know about the operator is
 * the notes on the operator's contact card, which every agent reads (operator,
 * 2026-09-23); the Info tab links there.
 */
export const INFO_FILES = [
  { key: "ROLE.md", label: "Role", segment: "role", safeEdit: true },
  // AGENTS.md is how the agent works; "Agents" read as a list of agents, so
  // the tab says what the file is (operator, 2026-11-11). `/info/agents`, the
  // address before the rename, still opens it.
  { key: "AGENTS.md", label: "Instructions", segment: "instructions", safeEdit: false },
] as const;

export type InfoFileKey = (typeof INFO_FILES)[number]["key"];

/** Info's sections: the two files, then the agent's strengths (moved from Skills, operator 2026-11-11). */
export type InfoSection = InfoFileKey | "strengths";

export const INFO_SECTIONS: ReadonlyArray<{ key: InfoSection; label: string; segment: string }> = [
  ...INFO_FILES.map((file) => ({ key: file.key, label: file.label, segment: file.segment })),
  { key: "strengths", label: "Strengths", segment: "strengths" },
];

/**
 * The section a segment names: its segment, its file name with or without
 * `.md` (so `/info/agents` from before the rename still opens Instructions);
 * Role for none or one gone (an old `/info/user`).
 */
export function infoSectionFromPath(segment: string | null | undefined): InfoSection {
  const wanted = segment?.toLowerCase();
  const match = wanted
    ? INFO_SECTIONS.find((section) => {
      const file = section.key.toLowerCase();
      return section.segment === wanted || file === wanted || file === `${wanted}.md`;
    })
    : undefined;
  return (match ?? INFO_SECTIONS[0]).key;
}

/** The file a segment names, for the Info file view; Role for anything that is not a file. */
export function infoFileFromPath(segment: string | null | undefined): InfoFileKey {
  const section = infoSectionFromPath(segment);
  return section === "strengths" ? INFO_FILES[0].key : section;
}

export type SkillsSubTab = "select" | "import";

export const SKILLS_SUB_TABS: ReadonlyArray<{ key: SkillsSubTab; label: string }> = [
  { key: "select", label: "Select" },
  { key: "import", label: "Import" },
];

/** The Skills section a segment names; Select for none or one this page does not have. */
export function skillsSubTabFromPath(segment: string | null | undefined): SkillsSubTab {
  return SKILLS_SUB_TABS.find((tab) => tab.key === segment)?.key ?? "select";
}

/**
 * The tab and section a URL names, with links from before a section moved
 * read in their new place: `/advanced/permissions` (approval cards and chats
 * already sent carry it), `/advanced/models`, `/advanced/voice` and
 * `/advanced/memory` name Settings, and `/skills/strengths` names Info.
 * `moved` is the new address's tab and section, so the page can rewrite it;
 * every other path is returned as it came.
 */
export function agentPageLocation(urlTab: string | null, urlSubTab: string | null): {
  urlTab: string | null;
  urlSubTab: string | null;
  moved: { tab: string; section: string } | null;
} {
  const tab = urlTab?.toLowerCase();
  const toSettings = tab === "advanced" ? SETTINGS_SUB_TABS.find((entry) => entry.key === urlSubTab)?.key : undefined;
  const moved = toSettings
    ? { tab: "settings", section: toSettings }
    : tab === "skills" && urlSubTab === "strengths"
      ? { tab: "info", section: "strengths" }
      : null;
  return moved ? { urlTab: moved.tab, urlSubTab: moved.section, moved } : { urlTab, urlSubTab, moved: null };
}
