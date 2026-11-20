import { createContext } from "react";

/**
 * Where a Markdown text being edited sits, so its relative pictures (`img/chart.png`) draw from the workspace, as
 * they do in a file's read view: the folder, and the signed link for a workspace path (FilePreviewPane's). `remote:
 * false` keeps every picture from the web, and every `data:` picture, from loading: they show as a chip naming them.
 * A card's field sets it (chat/UiCardEntry.tsx), since a quoted email can carry a tracking picture that would load
 * the moment the card drew (operator, 2026-11-07); a file's editor and preview load them as before.
 *
 * Its own module, apart from the editor's plugins, so the chat page can provide it without loading the editor.
 *
 * `allowsWorkspace` says which workspaces' `workspace://` pictures the text may show: any when it is left out (a
 * file's own text), or the ones it accepts. A card's field accepts its own workspace only and team notes none, so a
 * picture from anywhere else shows as a chip. An editor with no provider knows no workspace and shows none.
 */
export type MarkdownAssets = {
  baseDir: string;
  resolveAssetUrl: (path: string) => Promise<string>;
  remote?: boolean;
  allowsWorkspace?: (workspaceId: string) => boolean;
};
export const MarkdownAssetsContext = createContext<MarkdownAssets | null>(null);
