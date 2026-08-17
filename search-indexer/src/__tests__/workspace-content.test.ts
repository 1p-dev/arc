import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashDocument } from "../tracking.js";
import type { SearchDocument } from "../types.js";
import {
  enrichWorkspaceDocumentsWithContent,
  readBoundedFileText,
  STRUCTURED_CONTENT_CAP_BYTES,
  WORKSPACE_CONTENT_CAP_BYTES,
} from "../sources/workspace-content.js";

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-content-"));
  tempDirs.add(dir);
  return dir;
}

function workspaceDoc(root: string, relativePath: string): SearchDocument {
  return {
    id: `workspace_file:ws-1:${relativePath}`,
    type: "workspace_file",
    source_id: `ws-1:${relativePath}`,
    title: path.basename(relativePath),
    body: `${relativePath}\nMy Workspace\nmy-workspace`,
    scope_key: "workspace_files:ws-1",
    workspace_id: "ws-1",
    workspace_path: relativePath,
  };
}

async function enrich(root: string, docs: SearchDocument[], budgetBytes?: number): Promise<void> {
  await enrichWorkspaceDocumentsWithContent({
    documents: docs,
    resolveRoot: (id) => (id === "ws-1" ? root : null),
    hashBaseDocument: hashDocument,
    budgetBytes,
  });
}

describe("readBoundedFileText", () => {
  it("reads at most the cap from the head of a large file", () => {
    const dir = makeDir();
    const file = path.join(dir, "big.md");
    fs.writeFileSync(file, `needle-at-start ${"x".repeat(200_000)}`);
    const text = readBoundedFileText(file, WORKSPACE_CONTENT_CAP_BYTES);
    expect(text).not.toBeNull();
    expect(text!.startsWith("needle-at-start")).toBe(true);
    expect(Buffer.byteLength(text!, "utf8")).toBeLessThanOrEqual(WORKSPACE_CONTENT_CAP_BYTES);
  });

  it("rejects binary content and empty files", () => {
    const dir = makeDir();
    const binary = path.join(dir, "binary.txt");
    fs.writeFileSync(binary, Buffer.from([0x68, 0x69, 0x00, 0x21]));
    expect(readBoundedFileText(binary, 1024)).toBeNull();

    const empty = path.join(dir, "empty.md");
    fs.writeFileSync(empty, "   \n\t\n");
    expect(readBoundedFileText(empty, 1024)).toBeNull();

    expect(readBoundedFileText(path.join(dir, "missing.md"), 1024)).toBeNull();
  });

  it("drops a truncation artefact from a cap landing mid-codepoint", () => {
    const dir = makeDir();
    const file = path.join(dir, "utf8.md");
    // "é" is two bytes; a 3-byte cap splits the second one.
    fs.writeFileSync(file, "aéé");
    const text = readBoundedFileText(file, 3);
    expect(text).toBe("aé");
  });
});

describe("enrichWorkspaceDocumentsWithContent", () => {
  it("appends bounded content and pins the base hash", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "notes.md"), "the cobalt harbour holds 9827 boats");
    const doc = workspaceDoc(dir, "notes.md");
    const baseHash = hashDocument(doc);

    await enrich(dir, [doc]);

    expect(doc.body).toContain("the cobalt harbour holds 9827 boats");
    expect(doc.body.startsWith("notes.md\nMy Workspace")).toBe(true);
    // The stored hash must match what a later path-only payload for the same file
    // hashes to, or every flush re-upserts (and re-reads) the whole scope.
    expect(doc.content_hash).toBe(baseHash);
  });

  it("caps structured data files far lower than prose", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "dump.json"), `{"filler":"${"j".repeat(50_000)}"}`);
    fs.writeFileSync(path.join(dir, "prose.md"), "m".repeat(50_000));
    const jsonDoc = workspaceDoc(dir, "dump.json");
    const proseDoc = workspaceDoc(dir, "prose.md");

    await enrich(dir, [jsonDoc, proseDoc]);

    const jsonContent = jsonDoc.body.length - workspaceDoc(dir, "dump.json").body.length;
    const proseContent = proseDoc.body.length - workspaceDoc(dir, "prose.md").body.length;
    expect(jsonContent).toBeLessThanOrEqual(STRUCTURED_CONTENT_CAP_BYTES + 2);
    expect(proseContent).toBeGreaterThan(STRUCTURED_CONTENT_CAP_BYTES);
    expect(proseContent).toBeLessThanOrEqual(WORKSPACE_CONTENT_CAP_BYTES + 2);
  });

  it("keeps logs and env files path-only", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "app.log"), "secret log line");
    fs.writeFileSync(path.join(dir, "prod.env"), "TOKEN=hunter2");
    const logDoc = workspaceDoc(dir, "app.log");
    const envDoc = workspaceDoc(dir, "prod.env");
    const logBase = logDoc.body;
    const envBase = envDoc.body;

    await enrich(dir, [logDoc, envDoc]);

    expect(logDoc.body).toBe(logBase);
    expect(envDoc.body).toBe(envBase);
    // Hash is still pinned so replace payloads classify identically.
    expect(logDoc.content_hash).toBeDefined();
  });

  it("skips content identical to the title and paths escaping the root", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "notes.md"), "notes.md");
    const sameAsTitle = workspaceDoc(dir, "notes.md");
    const sameBase = sameAsTitle.body;

    const sibling = makeDir();
    fs.writeFileSync(path.join(sibling, "outside.md"), "escaped content");
    const escape = path.relative(dir, path.join(sibling, "outside.md"));
    const outside = workspaceDoc(dir, escape);

    await enrich(dir, [sameAsTitle, outside]);

    expect(sameAsTitle.body).toBe(sameBase);
    expect(outside.body).not.toContain("escaped content");
  });

  it("stops reading content once the scope budget is spent", async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, "a.md"), "a".repeat(2_000));
    fs.writeFileSync(path.join(dir, "b.md"), "b".repeat(2_000));
    const docA = workspaceDoc(dir, "a.md");
    const docB = workspaceDoc(dir, "b.md");
    const baseB = docB.body;

    await enrich(dir, [docA, docB], 1_000);

    expect(docA.body).toContain("aaa");
    expect(docB.body).toBe(baseB);
    expect(docB.content_hash).toBeDefined();
  });
});
