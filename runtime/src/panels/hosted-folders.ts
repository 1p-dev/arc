import { isDirectOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import type { PanelsState } from "./types.js";

/**
 * Where a hosted site's files are, told to the page that shows it. A `url` tab holds the site's address and its
 * workspace, and only the hosting registry knows the folder behind the address; with it the page reloads the tab for
 * the files the site loads, not for every change in the workspace.
 *
 * Only the owner's own page is told. An agent (sandboxed or not), an app, platform software, an API key and a
 * connection without the owner's scope read the tabs without it, and so does everything that reads the stored tabs
 * (the agent's tool, a shared chat), since it is never written there.
 */

/** The folder behind a hosted site's address, relative to its workspace, or undefined for no site of that workspace. */
export type HostedSiteFolder = (address: string, workspaceId: string) => Promise<string | undefined>;
export type ProjectAppWorkspace = (projectId: string) => Promise<string | undefined> | string | undefined;

export async function withHostedFolders(
  state: PanelsState,
  client: GatewayClient | null | undefined,
  folderOf: HostedSiteFolder,
  appWorkspaceOf?: ProjectAppWorkspace,
): Promise<PanelsState> {
  if (!isDirectOwnerOperatorCaller(client)) {
    return state;
  }
  const tabs = await Promise.all(
    state.tabs.map(async (tab) => {
      if (tab.kind === "app" && tab.source.projectId && appWorkspaceOf) {
        const workspaceId = await Promise.resolve(tab.source.projectId)
          .then(appWorkspaceOf)
          .catch(() => undefined);
        return workspaceId ? { ...tab, source: { ...tab.source, workspaceId } } : tab;
      }
      if (tab.kind !== "url" || !tab.source.workspaceId) {
        return tab;
      }
      // The tabs matter more than this hint: a registry that can't be read leaves it out.
      const folder = await folderOf(tab.source.url, tab.source.workspaceId).catch(() => undefined);
      return folder === undefined ? tab : { ...tab, source: { ...tab.source, folder } };
    }),
  );
  return { ...state, tabs };
}
