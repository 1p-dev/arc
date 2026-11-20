import { useEffect, useState } from "react";
import type { MarkdownAssets } from "@/components/markdown/assets-context";
import { classifyMarkdownLink } from "@/components/workspace/resolveMarkdownLink";
import { useSignedWorkspaceFile } from "@/lib/workspace-file-url";
import { parseWorkspaceHref, WORKSPACE_LINK_PREFIX } from "@/lib/workspace-link";

/**
 * A picture address a browser may load as written: one on the web, or an inline `data:image/` one, which fetches
 * nothing and navigates nowhere. The file tab's URL transform and the editor's picture rule both read it here.
 */
export const isLoadablePictureUrl = (url: string): boolean => /^(https?:|data:image\/)/i.test(url);

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

interface MarkdownImageOptions {
  /**
   * Where the text sits. `undefined` is a surface that knows no limit (the chat, a file's read view): every
   * workspace's picture shows. `null` is an editor with no provider, which knows no workspace: none does. Otherwise
   * `allowsWorkspace` decides, and a picture it refuses comes back `failed` (a chip in the editor).
   */
  assets?: MarkdownAssets | null;
  /** Browser URL permitted by the surface when the source does not name a workspace file; the source itself when it is loadable or has no scheme. */
  directSrc?: string | null;
}

interface MarkdownImageUrl {
  src?: string;
  loading: boolean;
  failed: boolean;
}

function showsWorkspace(assets: MarkdownImageOptions["assets"], workspaceId: string): boolean {
  if (assets === null) return false;
  return assets?.allowsWorkspace?.(workspaceId) ?? true;
}

/** Resolve a Markdown image without changing the destination stored in the Markdown. */
export function useMarkdownImageUrl(
  source: string | undefined,
  { assets, directSrc = source && (isLoadablePictureUrl(source) || !HAS_SCHEME.test(source)) ? source : undefined }: MarkdownImageOptions = {},
): MarkdownImageUrl {
  const named = source?.toLowerCase().startsWith(WORKSPACE_LINK_PREFIX) ? parseWorkspaceHref(source) : null;
  const refused = named !== null && !showsWorkspace(assets, named.workspaceId);
  const workspace = useSignedWorkspaceFile(refused ? undefined : source);
  const link = !workspace.target && !refused && source && assets ? classifyMarkdownLink(assets.baseDir, source) : null;
  const path = link?.kind === "workspace" ? link.path : undefined;
  const resolveAssetUrl = assets?.resolveAssetUrl;
  const [asset, setAsset] = useState<{
    path: string;
    resolve: MarkdownAssets["resolveAssetUrl"];
    src?: string;
  }>();

  useEffect(() => {
    if (!path || !resolveAssetUrl) return;
    let cancelled = false;
    resolveAssetUrl(path).then(
      (src) => {
        if (!cancelled) setAsset({ path, resolve: resolveAssetUrl, src });
      },
      () => {
        if (!cancelled) setAsset({ path, resolve: resolveAssetUrl });
      },
    );
    return () => { cancelled = true; };
  }, [path, resolveAssetUrl]);

  if (refused) return { loading: false, failed: true };
  if (workspace.target) {
    return {
      src: workspace.signedUrl,
      loading: !workspace.signedUrl && !workspace.failed,
      failed: workspace.failed,
    };
  }
  if (path) {
    const current = asset?.path === path && asset.resolve === resolveAssetUrl ? asset : undefined;
    return { src: current?.src, loading: !current, failed: !!current && !current.src };
  }
  return { src: directSrc || undefined, loading: false, failed: false };
}
