import { parseChatRoute } from "@/lib/chat-routes";
import type { AppContext, AppThemeMode } from "./app-frame-protocol";

/**
 * The page context an app is told (`AppContext`): what Arc's own UI already has, read from it and never kept anywhere
 * else. The pure part: `useAppContext` gathers the inputs from the project, route, identity and theme hooks.
 *
 * - The chat is the one the host names (a tab beside it, a window's host chat, a page's own `?chat=`), else the one the
 *   route is on. The agent is that chat's agent, else the one a blank chat on the route is for.
 * - The person is the operator card's, null until Arc has read it (no card id yet).
 * - The locale is the browser's first language, as Arc's own pages read it (`navigator.languages`).
 */

export type AppContextInputs = {
  projectId: string;
  /** Whether the shell's project picker is on All projects (host-set only; false for pinned or pretend apps). */
  allProjects?: boolean;
  /** Display name of `projectId` from the shell's project list, or null when All projects or unknown. */
  projectName?: string | null;
  /** The chat the host names, or null to read the route's. */
  chat: string | null;
  pathname: string;
  identity: { contactId?: string; displayName: string };
  theme: AppThemeMode;
  /** The browser's first language (`navigator.languages[0]`, else `navigator.language`), if it has one. */
  locale: string | undefined;
};

const AGENT_OF_KEY = /^agent:([^:\s]+):/i;

export function agentIdOfSessionKey(sessionKey: string | null): string | null {
  return sessionKey ? (AGENT_OF_KEY.exec(sessionKey.trim())?.[1] ?? null) : null;
}

export function buildAppContext(inputs: AppContextInputs): AppContext {
  const route = parseChatRoute(inputs.pathname);
  const sessionKey = inputs.chat?.trim() || (route.kind === "session" ? route.sessionKey : null);
  const agentId = agentIdOfSessionKey(sessionKey) ?? (route.kind === "newChat" ? route.agentId : null);
  const { contactId, displayName } = inputs.identity;
  const allProjects = inputs.allProjects === true;
  const projectName =
    allProjects ? null : typeof inputs.projectName === "string" && inputs.projectName.trim() ? inputs.projectName.trim() : null;
  return {
    projectId: inputs.projectId,
    allProjects,
    projectName,
    agentId,
    sessionKey,
    person: contactId ? { id: contactId, name: displayName } : null,
    theme: inputs.theme,
    locale: inputs.locale || "en",
  };
}
