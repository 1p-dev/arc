import type { MarkdownAssets } from "@/components/markdown/assets-context";
import type { GatewayClient } from "@/gateway/client";

/**
 * Pictures in a card's Markdown field: a workspace file from the card's own workspace through a signed link, as a
 * file's preview draws it; never one from the web or a `data:` one, which shows as a chip, so a quoted email's
 * tracking picture never loads (operator, 2026-11-07).
 */
export function cardMarkdownAssets(
  gateway: Pick<GatewayClient, "httpBaseUrl" | "token" | "signedUrl">,
  filesWorkspaceId: string | undefined,
): MarkdownAssets {
  return {
    baseDir: "",
    remote: false,
    resolveAssetUrl: async (path: string) => {
      const base = gateway.httpBaseUrl;
      if (!filesWorkspaceId || !base || !gateway.token) throw new Error("No workspace for this card's pictures");
      const url = new URL("/__jobs__/workspace-file", base);
      url.searchParams.set("workspaceId", filesWorkspaceId);
      url.searchParams.set("path", path);
      return gateway.signedUrl(url.toString());
    },
  };
}
