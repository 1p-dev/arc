import { formatTerminalLink } from "../utils.js";

/** Player One's documentation. It has no per-channel pages, so a relative docs path links its home. */
export const DOCS_ROOT = "https://docs.1p.dev";

export function formatDocsLink(path: string, label?: string, opts?: { fallback?: string; force?: boolean }): string {
  const trimmed = path.trim();
  const url = trimmed.startsWith("http") ? trimmed : DOCS_ROOT;
  return formatTerminalLink(label ?? url, url, {
    fallback: opts?.fallback ?? url,
    force: opts?.force,
  });
}

export function formatDocsRootLink(label?: string): string {
  return formatTerminalLink(label ?? DOCS_ROOT, DOCS_ROOT, {
    fallback: DOCS_ROOT,
  });
}
