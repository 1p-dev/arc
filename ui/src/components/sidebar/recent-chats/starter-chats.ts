/** Fixed starter chats shown under "Things to try" for new installations. */
import { effectiveSidebarFilter, type SidebarFilter } from "@/lib/sidebarFilter";

export const STARTER_CHATS_PREFS_KEY = "sidebar.starterChats";

export type StarterChatId =
  | "check-email" | "learn-business" | "create-website" | "research-competition" | "repeating-job"
  | "tidy-notes" | "optimize-computer" | "organize-files" | "accounts-tax" | "what-you-can-do";

export interface StarterChatItem {
  readonly id: StarterChatId;
  readonly title: string;
  readonly subtitle: string;
  readonly iconRef: string;
  readonly skills?: readonly string[];
}

export const STARTER_CHATS: readonly StarterChatItem[] = [
  { id: "check-email", title: "Check my email please", subtitle: "See what needs a reply", iconRef: "lucide:mail" },
  { id: "learn-business", title: "Find out about my business", subtitle: "So I can help you better", iconRef: "lucide:briefcase" },
  { id: "create-website", title: "Create a website for me", subtitle: "Pick a look, then we build it", iconRef: "lucide:globe", skills: ["website-builder", "starter-create-website"] },
  { id: "research-competition", title: "Research my competition", subtitle: "Who they are and what they do", iconRef: "lucide:search", skills: ["deep-research-pro"] },
  { id: "repeating-job", title: "Take a repeating job off my hands", subtitle: "Tell me what you do every week", iconRef: "lucide:repeat", skills: ["work-router"] },
  { id: "tidy-notes", title: "Tidy up my messy notes", subtitle: "Paste them or add a file", iconRef: "lucide:file-text" },
  { id: "optimize-computer", title: "Speed up and optimize my computer", subtitle: "Find out what slows it down", iconRef: "lucide:monitor", skills: ["starter-optimize-computer"] },
  { id: "organize-files", title: "Organize my files", subtitle: "On your computer or your drive", iconRef: "lucide:folder" },
  { id: "accounts-tax", title: "Do my accounts and tax", subtitle: "Start with a pile of receipts", iconRef: "lucide:calculator", skills: ["starter-accounts-tax"] },
  { id: "what-you-can-do", title: "Show me what you can do", subtitle: "A few ideas that fit you", iconRef: "lucide:sparkles", skills: ["things-we-can-do"] },
];

const STARTER_CHAT_IDS = new Set<string>(STARTER_CHATS.map((item) => item.id));

export function isStarterChatId(value: unknown): value is StarterChatId {
  return typeof value === "string" && STARTER_CHAT_IDS.has(value);
}

export interface StarterChatsPref {
  v: 1;
  enabled: boolean;
  used: StarterChatId[];
  dismissed: boolean;
}

export const DISABLED_STARTER_CHATS_PREF: StarterChatsPref = { v: 1, enabled: false, used: [], dismissed: false };

/** Absent or malformed server state defaults to off so existing installs never show starter chats. */
export function coerceStarterChatsPref(value: unknown): StarterChatsPref {
  if (!value || typeof value !== "object" || Array.isArray(value)) return DISABLED_STARTER_CHATS_PREF;
  const raw = value as { enabled?: unknown; used?: unknown; dismissed?: unknown };
  if (raw.enabled !== true) return DISABLED_STARTER_CHATS_PREF;
  const used: StarterChatId[] = [];
  if (Array.isArray(raw.used)) {
    for (const entry of raw.used) if (isStarterChatId(entry) && !used.includes(entry)) used.push(entry);
  }
  return { v: 1, enabled: true, used, dismissed: raw.dismissed === true };
}

/** Monotonic union merge across concurrent tabs and devices. */
export function mergeStarterChatsPref(local: StarterChatsPref, incoming: StarterChatsPref): StarterChatsPref {
  if (!incoming.enabled || !local.enabled) return incoming;
  const used = [...local.used];
  for (const id of incoming.used) if (!used.includes(id)) used.push(id);
  return { v: 1, enabled: true, used, dismissed: local.dismissed || incoming.dismissed };
}

export function starterPrefAddsTo(merged: StarterChatsPref, incoming: StarterChatsPref): boolean {
  if (merged.dismissed && !incoming.dismissed) return true;
  const incomingSet = new Set(incoming.used);
  return merged.used.some((id) => !incomingSet.has(id));
}

export function remainingStarterChats(pref: StarterChatsPref): readonly StarterChatItem[] {
  if (!pref.enabled || pref.dismissed) return [];
  if (pref.used.length === 0) return STARTER_CHATS;
  const usedSet = new Set<string>(pref.used);
  return STARTER_CHATS.filter((item) => !usedSet.has(item.id));
}

export function showsStarterChatsForScope(params: {
  sidekick?: boolean;
  selectionMode?: boolean;
  pickingAgent?: boolean;
  filter: SidebarFilter;
  agentId: string | null | undefined;
}): boolean {
  if (params.sidekick || params.selectionMode || params.pickingAgent) return false;
  const effective = effectiveSidebarFilter(params.filter);
  if (effective.status !== "any") return false;
  if (effective.chats !== "participated" && effective.chats !== "all") return false;
  return !params.agentId || params.agentId === "main";
}
