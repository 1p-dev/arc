import { useEffect, useState } from "react";
import { useSignedWorkspaceFile } from "@/components/assistant-ui/thread/workspace-file-url";
import type { MarkdownAssets } from "@/components/markdown/assets-context";
import { classifyMarkdownLink } from "@/components/workspace/resolveMarkdownLink";

interface MarkdownImageOptions {
  assets?: MarkdownAssets | null;
  /** Browser URL permitted by the surface when the source does not name a workspace file. */
  directSrc?: string | null;
}

interface MarkdownImageUrl {
  src?: string;
  loading: boolean;
  failed: boolean;
}

/** Resolve a Markdown image without changing the destination stored in the Markdown. */
export function useMarkdownImageUrl(
  source: string | undefined,
  { assets, directSrc = source }: MarkdownImageOptions = {},
): MarkdownImageUrl {
  const workspace = useSignedWorkspaceFile(source);
  const link = !workspace.target && source && assets ? classifyMarkdownLink(assets.baseDir, source) : null;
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
