import fs from "node:fs";
import path from "node:path";
import type { SearchDocument } from "../types.js";

/**
 * Workspace-file content enrichment. Until 2026-08 workspace_file documents carried only
 * the file's relative path plus workspace name/slug/description, so "full-text search
 * across workspace files" was filename search in practice. This module reads a bounded
 * slice of each file's actual text into the document body.
 *
 * It runs AFTER staleness classification, only over documents that are actually being
 * upserted (new file, changed mtime, or a forced sweep), so a steady-state workspace
 * flush costs no file reads at all. The hash contract that makes that work is described
 * on `SearchDocument.content_hash`.
 *
 * Bump {@link WORKSPACE_CONTENT_VERSION} when the enrichment rules change shape (caps,
 * exclusions, body layout): a stored marker older than this triggers one forced
 * workspaces-scope sweep on boot (see index.ts), which rewrites every workspace_file
 * document under the new rules without touching any other document type.
 */
export const WORKSPACE_CONTENT_VERSION = 1;

/** Sync-cursor source key holding the applied {@link WORKSPACE_CONTENT_VERSION}. */
export const WORKSPACE_CONTENT_VERSION_CURSOR = "meta:workspace-content-version";

/** Bytes of content indexed per ordinary text file. */
export const WORKSPACE_CONTENT_CAP_BYTES = 32 * 1024;

/**
 * Structured machine data (dumps, exports, datasets) dominates raw byte counts -- 159MB of
 * the 216MB measured on the ai.host.example.com tenant was .json -- while carrying little prose a
 * text search needs. A small cap still indexes package.json-sized configs whole.
 */
export const STRUCTURED_CONTENT_CAP_BYTES = 4 * 1024;
const STRUCTURED_EXTENSIONS = new Set(["json", "jsonl", "ndjson", "csv", "tsv"]);

/**
 * Extensions whose content is never indexed (path-only documents, as before). Logs churn
 * on every append -- indexing their text would re-read and re-upsert them constantly --
 * and .env files are secrets-shaped: their values must not surface in search snippets.
 */
const NO_CONTENT_EXTENSIONS = new Set(["log", "env"]);

/**
 * Total content bytes one scope enrichment may read. A workspace at the 5,000-file crawl
 * cap could otherwise hold ~160MB of body text in memory while its scope is applied,
 * which does not fit the container's 768MB budget alongside a running sweep.
 */
export const WORKSPACE_CONTENT_BUDGET_BYTES = 32 * 1024 * 1024;

const YIELD_EVERY_FILES = 25;

function contentCapFor(fileName: string): number {
  const ext = path.extname(fileName).replace(/^\./, "").toLowerCase();
  if (NO_CONTENT_EXTENSIONS.has(ext)) return 0;
  if (STRUCTURED_EXTENSIONS.has(ext)) return STRUCTURED_CONTENT_CAP_BYTES;
  return WORKSPACE_CONTENT_CAP_BYTES;
}

/**
 * Read at most `capBytes` from the head of a file without ever materialising the whole
 * file: a fixed buffer via fd read, so a stray multi-GB file costs one bounded read.
 * Returns null for unreadable files, binary content (NUL byte in the sample), and
 * whitespace-only content.
 */
export function readBoundedFileText(absPath: string, capBytes: number): string | null {
  if (capBytes <= 0) return null;
  let fd: number;
  try {
    fd = fs.openSync(absPath, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.allocUnsafe(capBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, capBytes, 0);
    if (bytesRead <= 0) return null;
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) return null;
    // A cap landing mid-codepoint decodes to a trailing replacement character; drop it
    // rather than indexing the artefact.
    const text = slice.toString("utf8").replace(/�+$/, "").trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export type WorkspaceRootResolver = (workspaceId: string) => string | null;

/**
 * Append bounded file content to workspace_file document bodies, preserving the base
 * (path + workspace metadata) hash on the document per the content_hash contract.
 * Mutates the documents in place. Non-workspace documents and documents whose file
 * cannot be read keep their base body untouched.
 */
export async function enrichWorkspaceDocumentsWithContent(params: {
  documents: SearchDocument[];
  resolveRoot: WorkspaceRootResolver;
  hashBaseDocument: (doc: SearchDocument) => string;
  budgetBytes?: number;
  log?: (message: string) => void;
}): Promise<void> {
  const budget = params.budgetBytes ?? WORKSPACE_CONTENT_BUDGET_BYTES;
  let spent = 0;
  let budgetExhaustedLogged = false;
  let processed = 0;

  for (const doc of params.documents) {
    if (doc.type !== "workspace_file" || !doc.workspace_id || !doc.workspace_path) continue;

    // The base hash must be pinned whether or not content ends up appended, so a
    // path-only replace payload always hash-matches what is stored.
    doc.content_hash = params.hashBaseDocument(doc);

    if (spent >= budget) {
      if (!budgetExhaustedLogged) {
        budgetExhaustedLogged = true;
        params.log?.(
          `[workspace-content] content budget (${Math.round(budget / 1048576)}MB) exhausted for scope ${doc.scope_key ?? "?"}; remaining files index path-only`,
        );
      }
      continue;
    }

    const root = params.resolveRoot(doc.workspace_id);
    if (!root) continue;

    // Replace payloads arrive over HTTP with the API key; never let a crafted relative
    // path read outside the workspace root.
    const abs = path.resolve(root, doc.workspace_path);
    if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) continue;

    const content = readBoundedFileText(abs, contentCapFor(doc.title));
    if (content && content !== doc.title) {
      doc.body = `${doc.body}\n\n${content}`;
      spent += Buffer.byteLength(content, "utf8");
    }

    processed += 1;
    if (processed % YIELD_EVERY_FILES === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}
