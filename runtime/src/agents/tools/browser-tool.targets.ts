/**
 * Which browser a call runs in is the call's to say, never the tool's to guess.
 *
 * An unnamed call used to be routed by rule: to the person's own browser when
 * the chat was open in its side panel, else to a node-hosted browser or a
 * managed profile. It landed in the wrong browser three times (2026-09-20,
 * 2026-09-21, 2026-11-16) and the note on the result stopped none of them, so
 * every call that touches a page or a tab names its browser, and one that names
 * none is refused before anything runs (operator ruling 2026-11-17,
 * 1p-dev/arc#101). The refusal is how an agent learns the names it may use.
 */

import { isSidekickBrowserSurfaceNode } from "../../infra/sidekick-contract.js";
import { describeSidekickAccessFromCaps } from "../../infra/sidekick-node-prompt.js";
import { resolveShownDeviceName } from "../../shared/device-name.js";
import type { NodeListNode } from "./nodes-utils.js";

/**
 * The actions that name their browser: every one that reads or changes a page
 * or a tab, and the two that start or stop a browser. The rest read an
 * inventory (`status`, `profiles`, `sessions`), manage profiles by the name
 * they already require, or follow a login handoff that `start_login` named.
 */
export const BROWSER_ACTIONS_THAT_NAME_THEIR_BROWSER: ReadonlySet<string> = new Set([
  "start",
  "stop",
  "tabs",
  "open",
  "focus",
  "close",
  "claim",
  "snapshot",
  "screenshot",
  "navigate",
  "console",
  "pdf",
  "upload",
  "dialog",
  "act",
  "observe",
  "start_login",
]);

/** The actions only a managed profile on this instance serves. */
export const BROWSER_ACTIONS_ON_MANAGED_PROFILES_ONLY: ReadonlySet<string> = new Set(["observe", "start_login"]);

/** A call names its browser by `node`, by `profile`, or as a sandboxed agent's own (`target: "sandbox"`). */
export function callNamesItsBrowser(call: { node?: string; profile?: string; target?: string }): boolean {
  return Boolean(call.node?.trim()) || Boolean(call.profile?.trim()) || call.target === "sandbox";
}

export type BrowserTargetChoices = {
  /** The connected browser-capable nodes this turn may reach. */
  nodes: readonly NodeListNode[];
  /** Whether this turn may reach node browsers at all, so an empty list says something. */
  nodesConsidered: boolean;
  /** The managed profiles this turn may name. */
  profiles: ReadonlyArray<{ name: string; attachesToRunningBrowser: boolean }>;
  projectDefaultProfile?: string;
  /** A sandboxed agent's own browser is reachable. */
  sandbox: boolean;
};

/** What to pass as `node`: the name the standing line and the resolver both use. */
export function browserNodeName(node: NodeListNode): string {
  return resolveShownDeviceName(node) ?? node.remoteIp ?? node.nodeId;
}

function describeNode(node: NodeListNode): string {
  const name = JSON.stringify(browserNodeName(node));
  if (!isSidekickBrowserSurfaceNode(node)) {
    return `- node: ${name} (a node-hosted browser, connected)`;
  }
  const access = describeSidekickAccessFromCaps(node.caps);
  return `- node: ${name} (the person's own browser, connected${access ? `, ${access}` : ""})`;
}

function describeProfile(profile: { name: string; attachesToRunningBrowser: boolean }, isDefault: boolean): string {
  const what = profile.attachesToRunningBrowser
    ? "attaches to a browser already open on this instance's machine"
    : "a managed browser on this instance";
  return `- profile: ${JSON.stringify(profile.name)} (${what}${isDefault ? ", this Project's default" : ""})`;
}

/** The refusal an unnamed call gets: what it must do, then every browser it could name, by the name each takes. */
export function describeUnnamedBrowserCall(action: string, choices: BrowserTargetChoices): string {
  const projectDefault = choices.projectDefaultProfile?.toLowerCase();
  const isDefault = (name: string) => name.toLowerCase() === projectDefault;
  const defaultFirst = choices.profiles.toSorted(
    (a, b) => Number(isDefault(b.name)) - Number(isDefault(a.name)) || a.name.localeCompare(b.name),
  );
  return [
    `${action} runs only in a browser the call names, and this call names none. Name one of these:`,
    ...choices.nodes.map(describeNode),
    ...defaultFirst.map((profile) => describeProfile(profile, isDefault(profile.name))),
    ...(choices.sandbox ? ['- target: "sandbox" (this agent\'s own sandbox browser)'] : []),
    ...(choices.nodesConsidered ? ["A paired browser is listed only while it is connected."] : []),
  ].join("\n");
}
