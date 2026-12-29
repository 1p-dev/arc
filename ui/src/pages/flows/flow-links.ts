// Where the Flows pages live, in one place.
//
//   /manage/flows                                  the list (Library)
//   /manage/flows/runs | providers | configs       the other tabs
//   /manage/flows/flow/<workspaceId>/<flowName>    a flow's own page (Overview)
//     .../runs | definition | projects             its other tabs
//   /manage/flows/<runId>                          one run
//
// `/manage/flows/library?flow=<name>&ws=<id>` is the old link to a flow (the
// Scheduled page and step references still write it); it redirects to the
// flow's page.

import { toWorkspaceRelative } from "./flow-model";

export type FlowPageTab = "overview" | "runs" | "definition" | "projects";

export const FLOW_PAGE_TABS: FlowPageTab[] = ["overview", "runs", "definition", "projects"];

export function flowPageHref(
  flow: { workspaceId: string; name: string },
  tab: FlowPageTab = "overview",
): string {
  const base = `/manage/flows/flow/${encodeURIComponent(flow.workspaceId)}/${encodeURIComponent(flow.name)}`;
  return tab === "overview" ? base : `${base}/${tab}`;
}

export function flowRunHref(runId: string): string {
  return `/manage/flows/${encodeURIComponent(runId)}`;
}

/** The Files page opened at the folder holding the flow's FLOW.md. */
export function flowFolderHref(workspaceId: string, flowPath: string, workspaceRoot?: string): string {
  const rel = toWorkspaceRelative(flowPath, workspaceRoot);
  const i = rel.lastIndexOf("/");
  const dir = i > 0 ? rel.slice(0, i) : "";
  const params = dir ? `?path=${encodeURIComponent(dir)}` : "";
  return `/workspaces/${encodeURIComponent(workspaceId)}${params}`;
}

/**
 * The flow's editing chat: the flow beside the chat in its own tab, with lint
 * and requirements. The session key is fixed per workspace and flow file, so
 * reopening a flow resumes the same conversation rather than starting another.
 * `autoStart` asks the chat to start the flow once the agent is ready (the
 * llm-stepped Run path).
 */
export function flowEditorHref(
  flow: { workspaceId: string; name: string; path: string },
  opts: { autoStart?: boolean; workspaceRoot?: string } = {},
): string {
  const rel = toWorkspaceRelative(flow.path, opts.workspaceRoot);
  const slug = `${flow.workspaceId}::${rel}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  const sessionKey = `agent:main:aa:flow-edit-${slug}`;
  const params = new URLSearchParams({ flowEdit: rel, wsId: flow.workspaceId, flowName: flow.name });
  if (opts.autoStart) params.set("autoStart", "1");
  return `/chat/${sessionKey.replaceAll(":", "/")}?${params}`;
}

/** The old library deep link's target, or null when the query names no flow. */
export function legacyFlowLink(search: URLSearchParams): string | null {
  const name = search.get("flow");
  const workspaceId = search.get("ws");
  if (!name || !workspaceId) return null;
  return flowPageHref({ workspaceId, name });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function flowProviderHref(workspaceId: string, value: string, allProjects: boolean): string {
  const params = new URLSearchParams({ ws: workspaceId, provider: value });
  if (allProjects) params.set("scope", "all");
  return `/manage/flows/providers?${params.toString()}`;
}

/** The provider an event trigger listens to, on the Providers tab: the named
 *  provider when the trigger names one, else the providers that emit its event. */
export function triggerProviderLink(
  trigger: { declaration: Record<string, unknown> },
  workspaceId: string,
  allProjects: boolean,
): { label: string; href: string; title: string } | null {
  const raw = record(trigger.declaration);
  const filter = record(raw.filter);
  const provider = record(raw.provider);
  const source = record(raw.source);
  const explicit = text(raw.providerId) || text(provider.id) || text(raw.providerName)
    || text(provider.name) || text(raw.provider) || text(raw.sourceProvider);
  if (explicit) {
    return { label: explicit, href: flowProviderHref(workspaceId, explicit, allProjects), title: `Open provider ${explicit}` };
  }
  const eventType = text(raw.eventType) || text(filter.eventType) || text(filter.type)
    || text(filter.messageType) || text(source.eventType);
  if (eventType) {
    return { label: eventType, href: flowProviderHref(workspaceId, eventType, allProjects), title: `Find providers that emit ${eventType}` };
  }
  return null;
}
