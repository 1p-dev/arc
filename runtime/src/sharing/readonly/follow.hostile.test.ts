/**
 * A read-only copy that follows its chat, offers its files, and opens only for
 * people signed in to this instance (Frank, 2026-11-15), through the real arm,
 * the real route and a real `1p.db`:
 *
 * - Live is taken again with the same rules and a fresh mask each time; Live
 *   to Copy freezes it, Copy to Live takes it at once; only a Live page
 *   carries its one script, allowed by hash, which asks the same address with
 *   the version it holds: a 304 while it is current, never counted as a view.
 * - A Copy takes in no newer message unasked: who can open it and its expiry
 *   leave it as it is, a change that shows readers less applies at once to
 *   the snapshot it has, and one that shows them more waits for Update copy,
 *   named; a Live copy shows any change at once (`retake-rule.ts`).
 * - "Include files" previews each picked file on the server, inert: Markdown
 *   rendered with raw HTML off, text as text, a verified PDF (even an
 *   all-ASCII one) in the browser's own viewer from `/v/`, the one unsandboxed
 *   answer (Frank, 2026-11-16), and anything else a download. A file's address is its own, the same at
 *   every snapshot, and one that left the copy is the one 404.
 * - A copy for people signed in here needs its own cookie, set only by a
 *   one-time code; an anyone-link never reads a cookie at all.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { resetA2aPeerRateLimitsForTests } from "../../a2a/http/peer-rate-limit.js";
import { db } from "../../a2a/store/rows.js";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { admitShareDocument } from "../documents.js";
import { createSharesHandlers, type shareAuthorityForConnection } from "../rpc.js";
import { SHARES_RPC_METHODS, type ShareAuthority } from "../types.js";
import { createReadonlyShare, refreshLiveReadonlyCopy, rotateReadonlyShare, updateReadonlyShare } from "./arm.js";
import { readonlyRefId } from "./file-id.js";
import { readonlySigninPath } from "./reader.js";
import { readonlyHttpHandler, resetReadonlyPageCacheForTests, resetReadonlyReadLimitForTests } from "./route.js";
import { resetReadonlySigninForTests } from "./signin.js";
import { getReadonlyCopy, updateReadonlyCopy } from "./store.js";
import type { TakeReadonlyDeps } from "./take.js";

const ORIGIN = "https://p1.example";
const CHAT = "agent:general:dashboard:followed-chat";
const LATER_SECRET = "sk-live-later-stored-0123456789ABC"; // secret-scan-ok: a made-up value the mask must catch
const PERSON: ShareAuthority = { kind: "operator", connection: { personDriven: true } };
// A 1x1 PNG.
const PNG =
  /* secret-scan-ok: a 1x1 PNG */ "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
// A PDF written as plain ASCII, as a generator can: by its bytes alone it reads as text.
const ASCII_PDF = "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n";
/** What a masked secret becomes in a PDF: one `*` a byte, so the file keeps its length. */
const STARS = "*".repeat(LATER_SECRET.length);

/** A PDF of these objects with the cross-reference table their byte offsets need, under a header of `header` bytes. */
function pdfOf(header: Buffer, objects: Buffer[]): Buffer {
  const parts: Buffer[] = [header];
  const offsets: number[] = [];
  let length = header.length;
  for (const [index, body] of objects.entries()) {
    offsets.push(length);
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    parts.push(chunk);
    length += chunk.length;
  }
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  const table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  return Buffer.concat([...parts, Buffer.from(table)]);
}

/** Whether every offset the PDF's cross-reference table names still starts its object: the file still opens. */
function offsetsHold(pdf: Buffer): boolean {
  const text = pdf.toString("latin1");
  const start = Number(/startxref\n(\d+)/.exec(text)?.[1] ?? -1);
  const rows = text.slice(start).split("\n").slice(3);
  const offsets = rows.filter((row) => row.endsWith(" n ")).map((row) => Number(row.slice(0, 10)));
  return (
    text.startsWith("xref", start) &&
    offsets.length > 0 &&
    offsets.every((offset, index) => text.startsWith(`${index + 1} 0 obj`, offset))
  );
}

// Binary from its second line on, as most PDFs are, with a stored secret written plainly in a page.
const BINARY_PDF_HEADER = Buffer.concat([Buffer.from("%PDF-1.7\n%"), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x0a])]);
// Bytes no text decoder takes, as an image or a compressed stream holds.
const BINARY_STREAM = Buffer.from(Array.from({ length: 256 }, (_, n) => (n * 37 + 11) % 256));

function keyedPdf(header: Buffer, padding: number): Buffer {
  const page = `% ${"note ".repeat(padding)}\nBT (key ${LATER_SECRET}) Tj ET`;
  return pdfOf(header, [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R >>"),
    Buffer.from(`<< /Length ${page.length} >>\nstream\n${page}\nendstream`),
    Buffer.concat([
      Buffer.from(`<< /Length ${BINARY_STREAM.length} >>\nstream\n`),
      BINARY_STREAM,
      Buffer.from("\nendstream"),
    ]),
  ]);
}

let env: A2aTestEnvironment;
let server: Server;
let base: string;
let workspace: string;
let messages: unknown[];
let secrets: string[];
/** The chat's file tabs, as the panel would answer them. */
let tabs: Array<{ workspaceId: string; path: string }>;

const deps: TakeReadonlyDeps = {
  readMessages: async () => messages,
  secretValues: async () => secrets,
  agentMessages: () => "show",
  operatorName: () => "Frank",
  agentName: () => "Mai",
  chatTitle: () => "Spring shoot",
  workspaceRoot: async () => workspace,
  access: async () => undefined,
  panelFiles: () => tabs,
  admitFiles: async (picks) => [...picks],
};

function say(role: "user" | "assistant", text: string) {
  messages.push(role === "user" ? { role, content: text } : { role, content: [{ type: "text", text }] });
}

beforeEach(async () => {
  env = createA2aTestEnvironment("sharing-readonly-follow-");
  vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", ORIGIN);
  resetA2aPeerRateLimitsForTests();
  resetReadonlyReadLimitForTests();
  resetReadonlyPageCacheForTests();
  resetReadonlySigninForTests();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-follow-ws-"));
  fs.mkdirSync(path.join(workspace, "docs"));
  fs.writeFileSync(path.join(workspace, "docs", "plan.md"), "# Shoot plan\n\n<script>alert(1)</script>\n\n- crew at 7");
  fs.writeFileSync(path.join(workspace, "docs", "notes.txt"), "<b>not bold</b>");
  // A PDF's header and the binary bytes every real one carries after it.
  fs.writeFileSync(
    path.join(workspace, "docs", "contract.pdf"),
    Buffer.concat([Buffer.from("%PDF-1.4\n%"), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x00, 0x0a])]),
  );
  fs.writeFileSync(path.join(workspace, "docs", "plain.pdf"), ASCII_PDF);
  fs.writeFileSync(path.join(workspace, "docs", "keyed.pdf"), `%PDF-1.4\nBT (key ${LATER_SECRET}) Tj ET\n%%EOF\n`);
  fs.writeFileSync(path.join(workspace, "docs", "header.txt"), "%PDF-1.4 is how a PDF starts, this is a note");
  // Named as PDFs, and none is one: an HTML page, and binary bytes that do not start like a PDF.
  fs.writeFileSync(path.join(workspace, "docs", "page.pdf"), "<html><script>alert(4)</script></html>");
  fs.writeFileSync(path.join(workspace, "docs", "blob.pdf"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x25, 0x50]));
  messages = [];
  secrets = [];
  tabs = [{ workspaceId: "ws-1", path: "docs/plan.md" }];
  say("user", "Plan the shoot");
  say("assistant", "Here is the first plan.");
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void readonlyHttpHandler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(418);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
  env.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

let clock = Date.now();
function tick(): number {
  clock += 1_000;
  return clock;
}

async function made(overrides: Partial<Parameters<typeof createReadonlyShare>[1]> = {}, using = deps) {
  const result = await createReadonlyShare(PERSON, { sessionKey: CHAT, ...overrides }, tick(), using);
  if (!result.ok || !result.link) {
    throw new Error(`no copy: ${JSON.stringify(result)}`);
  }
  const pagePath = new URL(result.link).pathname;
  const segment = pagePath.split("/").at(-1) ?? "";
  return { id: result.view.shareId, path: pagePath, token: segment }; // secret-scan-ok: read from the link the test made
}

/**
 * A copy stored as open only to people signed in here. Nothing makes one any
 * more (Frank, 16 Nov: the choice is gone before release), so the row is
 * written directly; the route's gate still holds for it.
 */
async function signedInOnly() {
  const copy = await made();
  await updateReadonlyCopy(copy.id, { access: "signed_in" }, tick());
  return copy;
}

function get(urlPath: string, headers: Record<string, string> = {}) {
  return fetch(`${base}${urlPath}`, { headers, redirect: "manual" });
}

async function page(urlPath: string, headers: Record<string, string> = {}) {
  return await (await get(urlPath, headers)).text();
}

/** A file's preview path on the page, by the name it shows. */
function previewOf(body: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = new RegExp(`href="(/__a2a__/read/[^"/]+/p/[A-Za-z0-9_-]+)"[^>]*>${escaped} `).exec(body);
  if (!found?.[1]) {
    throw new Error(`no preview of ${name}`);
  }
  return found[1];
}

/** The same file's bytes, beside its preview. */
function bytesOf(preview: string): string {
  return preview.replace(/\/p\/([^/]+)$/, "/f/$1");
}

/** The same file for the browser's PDF viewer. */
function viewOf(preview: string): string {
  return preview.replace(/\/p\/([^/]+)$/, "/v/$1");
}

/** The one unsandboxed answer: a verified PDF, inline, framed by this origin alone. */
function expectPdfView(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/pdf");
  expect(res.headers.get("content-disposition")).toMatch(/^inline/);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'self'");
  expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  expect(res.headers.get("cache-control")).toBe("no-store");
}

/** Every other file's bytes: the sandboxed download, as before PDFs were shown. */
function expectSandboxedDownload(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/octet-stream");
  expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
  expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
}

describe("Live", () => {
  it("is taken again with the chat as it is, and says so", async () => {
    const copy = await made({ live: true });
    const first = await page(copy.path);
    expect(first).toContain("Live: updates as the chat continues");
    say("assistant", "A second plan, after another turn.");
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    expect(await page(copy.path)).toContain("A second plan, after another turn.");
  });

  it("never shows an agent's progress notes, at the first take or in an update, and a reply of notes alone is dropped", async () => {
    say("assistant", "[*] Looking at the Example Org docs folder\nHere is the first plan.");
    const copy = await made({ live: true });
    const first = await page(copy.path);
    expect(first).toContain("Here is the first plan.");
    expect(first).not.toContain("Looking at the Example Org docs folder");
    say("assistant", "[*] Checking the budget");
    say("assistant", "[*] Writing it up\nThe budget is done.");
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    const next = await page(copy.path);
    expect(next).toContain("The budget is done.");
    expect(next).not.toContain("Checking the budget");
    expect(next).not.toContain("Writing it up");
    expect(next).not.toContain("[*]");
  });

  it("carries its one script, allowed by its hash, and only a Live page follows or reloads without script", async () => {
    const copy = await made({ live: true });
    const live = await get(copy.path);
    const body = await live.text();
    const scripts = [...body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
    expect(scripts).toHaveLength(1);
    const hash = `'sha256-${createHash("sha256")
      .update(scripts[0] ?? "")
      .digest("base64")}'`;
    const csp = live.headers.get("content-security-policy") ?? "";
    expect(csp).toContain(`script-src ${hash}`);
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(body).toContain('<noscript><meta http-equiv="refresh" content="20"></noscript>');
    expect(body).toContain('<main class="page" data-live="thread"');
    // The script stands outside <main>, so content swapped in can never carry it.
    expect(body.indexOf("<script>")).toBeGreaterThan(body.indexOf("</main>"));

    // A Copy has the same script, for its file panel, and nothing that follows the chat.
    await updateReadonlyShare(PERSON, { shareId: copy.id, live: false }, tick(), deps);
    const frozen = await get(copy.path);
    const frozenBody = await frozen.text();
    expect([...frozenBody.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])).toEqual(scripts);
    expect(frozenBody).not.toContain("refresh");
    expect(frozenBody).toContain('<main class="page">');
    expect(frozen.headers.get("content-security-policy")).toBe(csp);
  });

  it("answers a page asking with the version it holds by a 304 until the copy is taken again, never as a view", async () => {
    const copy = await made({ live: true });
    const opened = await get(copy.path);
    const etag = opened.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/);
    expect(await opened.text()).toContain(`data-version="${etag.slice(1, -1)}"`);
    const views = getReadonlyCopy(copy.id)?.views;

    const unchanged = await get(copy.path, { "If-None-Match": etag });
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe("");
    expect(unchanged.headers.get("cache-control")).toBe("no-store");

    say("assistant", "Said after the reader opened it.");
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    const newer = await get(copy.path, { "If-None-Match": etag });
    expect(newer.status).toBe(200);
    expect(newer.headers.get("etag")).not.toBe(etag);
    expect(await newer.text()).toContain("Said after the reader opened it.");
    // Following is not reading it again: only the first open counted.
    expect(getReadonlyCopy(copy.id)?.views).toBe(views);
  });

  it("answers a page following an ended copy, or one under an old link, with the one 404", async () => {
    const copy = await made({ live: true });
    const etag = (await get(copy.path)).headers.get("etag") ?? "";
    await rotateReadonlyShare(PERSON, { shareId: copy.id }, tick());
    expect((await get(copy.path, { "If-None-Match": etag })).status).toBe(404);
  });

  it("Live to Copy freezes it at that moment, and a turn ending later changes nothing", async () => {
    const copy = await made({ live: true });
    say("assistant", "Said before the freeze.");
    expect(await updateReadonlyShare(PERSON, { shareId: copy.id, live: false }, tick(), deps)).toMatchObject({
      ok: true,
    });
    say("assistant", "Said after the freeze.");
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    const body = await page(copy.path);
    expect(body).toContain("Said before the freeze.");
    expect(body).not.toContain("Said after the freeze.");
    expect(body).not.toContain('http-equiv="refresh"');
    expect(body).not.toContain("Live: updates as the chat continues");
  });

  it("Copy to Live takes it again at once", async () => {
    const copy = await made();
    expect(await page(copy.path)).not.toContain('http-equiv="refresh"');
    say("assistant", "Said while it was a copy.");
    expect(await updateReadonlyShare(PERSON, { shareId: copy.id, live: true }, tick(), deps)).toMatchObject({
      ok: true,
    });
    expect(await page(copy.path)).toContain("Said while it was a copy.");
  });

  it("masks at every refresh: a secret stored after one is masked from the next on", async () => {
    say("assistant", `The new key is ${LATER_SECRET}.`);
    const copy = await made({ live: true });
    expect(await page(copy.path)).toContain(LATER_SECRET);
    secrets = [LATER_SECRET]; // secret-scan-ok: the made-up value above, now stored
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    const body = await page(copy.path);
    expect(body).not.toContain(LATER_SECRET);
    expect(body).toContain("The new key is [masked].");
  });

  it("a refresh that started first never puts back what an update made during it removed", async () => {
    const copy = await made({ live: true });
    expect(await page(copy.path)).toContain("by Frank");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: TakeReadonlyDeps = {
      ...deps,
      readMessages: async () => {
        await gate;
        return messages;
      },
    };
    const refreshing = refreshLiveReadonlyCopy(copy.id, tick(), slow);
    const updating = updateReadonlyShare(PERSON, { shareId: copy.id, operatorLabel: "operator" }, tick(), deps);
    release();
    await Promise.all([refreshing, updating]);
    const body = await page(copy.path);
    expect(body).toContain("by Operator");
    expect(body).not.toContain("Frank");
  });

  it("shows a change to what readers see at once, with nothing waiting for Update copy", async () => {
    const copy = await made({ live: true });
    say("assistant", "Said after it went Live.");
    const changed = await updateReadonlyShare(PERSON, { shareId: copy.id, operatorLabel: "operator" }, tick(), deps);
    expect(changed).toMatchObject({ ok: true, view: { readonlyCopy: { waitingFor: [] } } });
    const body = await page(copy.path);
    expect(body).toContain("by Operator");
    expect(body).toContain("Said after it went Live.");
  });

  it("is never taken again by the refresher once it is not Live", async () => {
    const copy = await made();
    say("assistant", "A turn the copy must not follow.");
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    expect(await page(copy.path)).not.toContain("A turn the copy must not follow.");
  });
});

describe("A Copy takes in no newer message unasked", () => {
  const PLAN = { workspaceId: "ws-1", path: "docs/plan.md" };

  /** A copy of a chat with a tool step in it, then a turn the copy must not take in. */
  async function frozen(overrides: Partial<Parameters<typeof createReadonlyShare>[1]> = {}) {
    messages.push(
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "exec", arguments: { cmd: "ls -la" } }] },
      { role: "toolResult", toolCallId: "c1", toolName: "exec", content: [{ type: "text", text: "tool output" }] },
    );
    const copy = await made(overrides);
    const takenAt = getReadonlyCopy(copy.id)?.snapshotAt;
    say("user", "Asked after it was copied");
    say("assistant", "Said after it was copied.");
    return { ...copy, takenAt };
  }

  async function change(copy: { id: string }, patch: Omit<Parameters<typeof updateReadonlyShare>[1], "shareId">) {
    const result = await updateReadonlyShare(PERSON, { shareId: copy.id, ...patch }, tick(), deps);
    if (!result.ok) {
      throw new Error(JSON.stringify(result));
    }
    return result.view.readonlyCopy;
  }

  /** Still the copy that was taken: the same moment, the same two messages, none of the later ones. */
  async function asTaken(copy: { id: string; path: string; takenAt: number | null | undefined }) {
    expect(getReadonlyCopy(copy.id)).toMatchObject({ snapshotAt: copy.takenAt, snapshotMessages: 2 });
    const body = await page(copy.path);
    expect(body).not.toContain("Said after it was copied.");
    return body;
  }

  it("through a change of its expiry (roll 61: 6 messages became 8)", async () => {
    const copy = await frozen();
    expect(await change(copy, { expiresInDays: 7 })).toMatchObject({ messages: 2, waitingFor: [] });
    expect(await asTaken(copy)).toContain("A snapshot shared by Frank on");
  });

  it('never shows a tool step, by name or in detail (Frank, 2026-11-16: "all this stuff can go")', async () => {
    const copy = await frozen();
    const body = await asTaken(copy);
    expect(body).toContain("Here is the first plan.");
    expect(body).not.toContain("exec");
    expect(body).not.toContain("ls -la");
    expect(body).not.toContain("tool output");
    expect(body).not.toContain('class="step');
  });

  describe("showing readers less applies at once, to the copy they have", () => {
    it("Show me as Operator on", async () => {
      const copy = await frozen();
      expect(await page(copy.path)).toContain("by Frank");
      expect(await change(copy, { operatorLabel: "operator" })).toMatchObject({ messages: 2, waitingFor: [] });
      const body = await asTaken(copy);
      expect(body).toContain("by Operator");
      expect(body).not.toContain("Frank");
    });

    it("masks again with the stored secrets as they are now, as every update does, the files too", async () => {
      say("assistant", `The new key is ${LATER_SECRET}.`);
      tabs = [{ workspaceId: "ws-1", path: "docs/keyed.pdf" }, PLAN];
      const copy = await frozen();
      const keyed = previewOf(await page(copy.path), "keyed.pdf");
      expect(await (await get(bytesOf(keyed))).text()).toContain(LATER_SECRET);
      secrets = [LATER_SECRET]; // secret-scan-ok: the made-up value above, now stored
      await change(copy, { operatorLabel: "operator" });
      const body = await asTaken(copy);
      expect(body).toContain("The new key is [masked].");
      expect(body).not.toContain(LATER_SECRET);
      const raw = await (await get(bytesOf(keyed))).text();
      expect(raw).toContain(`BT (key ${STARS}) Tj ET`);
      expect(raw).not.toContain(LATER_SECRET);
    });
  });

  describe("showing readers more waits for Update copy, and the copy says what waits", () => {
    it("Show me as Operator off", async () => {
      const copy = await frozen({ operatorLabel: "operator" });
      expect(await change(copy, { operatorLabel: "name" })).toMatchObject({
        messages: 2,
        waitingFor: ["operator_name"],
      });
      const body = await asTaken(copy);
      expect(body).toContain("by Operator");
      expect(body).not.toContain("Frank");
    });

    it("Update copy shows what waits, with the chat as it is now", async () => {
      const copy = await frozen({ operatorLabel: "operator" });
      expect(await change(copy, { operatorLabel: "name" })).toMatchObject({ waitingFor: ["operator_name"] });
      expect(await change(copy, {})).toMatchObject({ messages: 4, waitingFor: [] });
      const body = await page(copy.path);
      expect(body).not.toContain("tool output");
      expect(body).toContain("by Frank");
      expect(body).toContain("Said after it was copied.");
      expect(previewOf(body, "plan.md")).toMatch(/\/p\//);
    });

    it("on a copy made before what it was taken with was kept", async () => {
      const copy = await frozen({ operatorLabel: "operator" });
      await runPlayerOneDbWrite(() =>
        db().prepare("UPDATE share_readonly_copies SET taken_json = NULL WHERE local_id = ?").run(copy.id),
      );
      expect(await change(copy, { operatorLabel: "name" })).toMatchObject({ waitingFor: ["operator_name"] });
      expect(getReadonlyCopy(copy.id)?.taken).toMatchObject({ operatorLabel: "operator" });
    });
  });
});

describe("The chat's shared files", () => {
  it("are offered with no choosing: the chat's file tabs, each previewed on the server and inert", async () => {
    const copy = await made();
    const body = await page(copy.path);
    const preview = await get(previewOf(body, "plan.md"));
    expect(preview.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
    const html = await preview.text();
    expect(html).toContain("<h1>Shoot plan</h1>");
    expect(html).toContain("&lt;script&gt;");
    // The page's own script, once, after the content; the file's "<script>" is text.
    expect(html.match(/<script/gi)).toHaveLength(1);
    expect(html.indexOf("<script>")).toBeGreaterThan(html.indexOf("</main>"));
  });

  it('shows text as text, and a PDF in the browser\'s own viewer, with its download as before (Frank, 2026-11-16: "just add a simple pdf viewer")', async () => {
    tabs = [
      { workspaceId: "ws-1", path: "docs/notes.txt" },
      { workspaceId: "ws-1", path: "docs/contract.pdf" },
    ];
    const copy = await made();
    const body = await page(copy.path);
    expect(await page(previewOf(body, "notes.txt"))).toContain("<pre><code>&lt;b&gt;not bold&lt;/b&gt;</code></pre>");
    const pdf = previewOf(body, "contract.pdf");
    const preview = await get(pdf);
    // The preview frames this origin alone, and is framed by nobody.
    const csp = preview.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/object-src|child-src/);
    const shown = await preview.text();
    expect(shown).toContain(`<iframe src="${viewOf(pdf)}" title="contract.pdf"></iframe>`);
    expect(shown).toContain(
      `<a class="file" href="${viewOf(pdf)}" target="_blank" rel="noopener noreferrer">Open in a new tab</a>`,
    );
    expect(shown).toContain(`href="${bytesOf(pdf)}" download="contract.pdf">Download contract.pdf`);
    const view = await get(viewOf(pdf));
    expectPdfView(view);
    const viewed = Buffer.from(await view.arrayBuffer());
    // The download keeps its sandbox, and is the very bytes the viewer shows.
    const raw = await get(bytesOf(pdf));
    expectSandboxedDownload(raw);
    expect(Buffer.from(await raw.arrayBuffer()).equals(viewed)).toBe(true);
    expect((await fetch(`${base}${viewOf(pdf)}`, { method: "HEAD" })).headers.get("content-type")).toBe(
      "application/pdf",
    );
  });

  it("shows an all-ASCII PDF in the viewer too, by its first bytes and its name, never as its source text", async () => {
    tabs = [
      { workspaceId: "ws-1", path: "docs/plain.pdf" },
      { workspaceId: "ws-1", path: "docs/header.txt" },
    ];
    const copy = await made();
    const body = await page(copy.path);
    const pdf = previewOf(body, "plain.pdf");
    const shown = await page(pdf);
    expect(shown).toContain(`<iframe src="${viewOf(pdf)}"`);
    expect(shown).not.toContain("/Catalog");
    const view = await get(viewOf(pdf));
    expectPdfView(view);
    expect(await view.text()).toBe(ASCII_PDF);
    expectSandboxedDownload(await get(bytesOf(pdf)));
    // The bytes rule stands: a note that starts like a PDF under another name is text, and no PDF to view.
    const note = previewOf(body, "header.txt");
    expect(await page(note)).toContain("<pre><code>%PDF-1.4 is how a PDF starts");
    expect((await get(viewOf(note))).status).toBe(404);
  });

  it("still masks an all-ASCII PDF, by its bytes and to the same length: the viewer and the download serve the same masked bytes", async () => {
    secrets = [LATER_SECRET]; // secret-scan-ok: the made-up value above, stored
    tabs = [{ workspaceId: "ws-1", path: "docs/keyed.pdf" }];
    const copy = await made();
    const pdf = previewOf(await page(copy.path), "keyed.pdf");
    expect(await page(pdf)).toContain("<iframe src=");
    const raw = await (await get(bytesOf(pdf))).text();
    expect(raw).toBe(`%PDF-1.4\nBT (key ${STARS}) Tj ET\n%%EOF\n`);
    expect(await (await get(viewOf(pdf))).text()).toBe(raw);
  });

  it.each([
    // Read as text by its first 8 KB, binary after: masking it as text turned the later bytes into U+FFFD.
    ["text for its first 8 KB, then binary", Buffer.from("%PDF-1.4\n"), 2_000],
    // Binary from its second line: it was never masked at all.
    ["binary from its second line", BINARY_PDF_HEADER, 4],
  ])(
    "masks a stored secret in a PDF %s by its bytes alone, and the PDF still opens",
    async (_label, header, padding) => {
      const source = keyedPdf(header, padding);
      fs.writeFileSync(path.join(workspace, "docs", "mixed.pdf"), source);
      secrets = [LATER_SECRET]; // secret-scan-ok: the made-up value above, stored
      tabs = [{ workspaceId: "ws-1", path: "docs/mixed.pdf" }];
      const copy = await made();
      const pdf = previewOf(await page(copy.path), "mixed.pdf");
      const raw = Buffer.from(await (await get(bytesOf(pdf))).arrayBuffer());
      // The same file but for the secret: every other byte, the binary stream's included, where it was.
      const expected = Buffer.from(source.toString("latin1").replace(LATER_SECRET, STARS), "latin1");
      expect(raw.equals(expected)).toBe(true);
      expect(raw.includes(Buffer.from(LATER_SECRET))).toBe(false);
      expect(raw.includes(BINARY_STREAM)).toBe(true);
      expect(offsetsHold(source)).toBe(true);
      expect(offsetsHold(raw)).toBe(true);
      expectPdfView(await get(viewOf(pdf)));
    },
  );

  it("serves a %PDF- and HTML polyglot only as a PDF, never as a page", async () => {
    fs.writeFileSync(
      path.join(workspace, "docs", "poly.pdf"),
      "%PDF-1.4\n<html><body><script>alert(5)</script></body></html>\n%%EOF\n",
    );
    tabs = [{ workspaceId: "ws-1", path: "docs/poly.pdf" }];
    const copy = await made();
    const pdf = previewOf(await page(copy.path), "poly.pdf");
    const view = await get(viewOf(pdf));
    expectPdfView(view);
    expect(await view.text()).toContain("<script>alert(5)</script>");
    expectSandboxedDownload(await get(bytesOf(pdf)));
    // Its preview frames the PDF and never draws its source.
    const shown = await page(pdf);
    expect(shown).toContain(`<iframe src="${viewOf(pdf)}"`);
    expect(shown).not.toContain("alert(5)");
  });

  it("serves nothing unsandboxed but a verified PDF: a file named .pdf with other bytes, text and an image are the one 404 on /v/, and keep their sandbox", async () => {
    tabs = [
      { workspaceId: "ws-1", path: "docs/page.pdf" },
      { workspaceId: "ws-1", path: "docs/blob.pdf" },
      { workspaceId: "ws-1", path: "docs/notes.txt" },
    ];
    say("user", "And a picture.");
    messages.push({
      role: "user",
      content: [{ type: "image", data: PNG, mimeType: "image/png", fileName: "dot.png" }],
    });
    const copy = await made();
    const body = await page(copy.path);
    for (const name of ["page.pdf", "blob.pdf", "notes.txt"]) {
      const preview = previewOf(body, name);
      const shown = await page(preview);
      expect(shown, name).not.toContain("<iframe");
      expect(shown, name).not.toContain("Open in a new tab");
      const view = await get(viewOf(preview));
      expect(view.status, name).toBe(404);
      expect(await view.text(), name).toContain("This share has ended, or the link is wrong.");
    }
    // An HTML page named .pdf is text by its bytes: shown as text, its download sandboxed.
    expect(await page(previewOf(body, "page.pdf"))).toContain("&lt;script&gt;alert(4)&lt;/script&gt;");
    expectSandboxedDownload(await get(bytesOf(previewOf(body, "blob.pdf"))));
    const image = /src="(\/__a2a__\/read\/[^"/]+\/f\/[A-Za-z0-9_-]+)"/.exec(body)?.[1] ?? "";
    expect((await get(image)).headers.get("content-type")).toBe("image/png");
    expect((await get(image.replace("/f/", "/v/"))).status).toBe(404);
  });

  it("a PDF the operator does not share is the one 404 on /v/ as well", async () => {
    tabs = [{ workspaceId: "ws-1", path: "docs/contract.pdf" }];
    const copy = await made();
    const pdf = previewOf(await page(copy.path), "contract.pdf");
    expectPdfView(await get(viewOf(pdf)));
    await updateReadonlyShare(PERSON, { shareId: copy.id, excluded: [pdf.split("/").at(-1) ?? ""] }, tick(), deps);
    expect((await get(viewOf(pdf))).status).toBe(404);
    expect((await get(bytesOf(pdf))).status).toBe(404);
  });

  it("only offers what the files share's admission lets through, tabs and linked files alike", async () => {
    say("assistant", "And [a note](workspace://ws-1/docs/notes.txt).");
    const admitted: Array<{ picks: unknown; caller: unknown }> = [];
    const strict: TakeReadonlyDeps = {
      ...deps,
      admitFiles: async (picks, caller) => {
        admitted.push({ picks, caller });
        return [];
      },
    };
    const result = await createReadonlyShare(PERSON, { sessionKey: CHAT }, tick(), strict);
    if (!result.ok || !result.link) {
      throw new Error("no copy");
    }
    expect(admitted).toEqual([
      {
        picks: [
          { workspaceId: "ws-1", path: "docs/plan.md" },
          { workspaceId: "ws-1", path: "docs/notes.txt" },
        ],
        caller: { agentId: "general", sessionKey: CHAT },
      },
    ]);
    const pagePath = new URL(result.link).pathname;
    expect((await get(`${pagePath}/p/0`)).status).toBe(404);
    // A link to a file the copy does not offer is its text alone, never a link and never the path.
    const body = await page(pagePath);
    expect(body).toContain("And a note.");
    expect(body).not.toContain("workspace://");
    expect(body).not.toMatch(/<a [^>]*data-file=/);
  });

  it("follows the file in Live: its contents change with the next refresh", async () => {
    const copy = await made({ live: true });
    const preview = previewOf(await page(copy.path), "plan.md");
    fs.writeFileSync(path.join(workspace, "docs", "plan.md"), "# Plan, version two");
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    expect(await page(preview)).toContain("<h1>Plan, version two</h1>");
  });

  it("keeps a file's address its own: a refresh that adds a file before it leaves the link on it (roll 61)", async () => {
    const following = deps;
    const copy = await made({ live: true }, following);
    const plan = previewOf(await page(copy.path), "plan.md");
    // A turn brings an image in, and another tab opens before the plan: both come before it in the snapshot.
    messages.push({ role: "assistant", content: [{ type: "image", data: PNG, mimeType: "image/png" }] });
    tabs = [
      { workspaceId: "ws-1", path: "docs/notes.txt" },
      { workspaceId: "ws-1", path: "docs/plan.md" },
    ];
    await refreshLiveReadonlyCopy(copy.id, tick(), following);
    const body = await page(copy.path);
    expect(previewOf(body, "plan.md")).toBe(plan);
    expect(await page(plan)).toContain("<h1>Shoot plan</h1>");
    expect(previewOf(body, "notes.txt")).not.toBe(plan);
    // A place is no address: the image's old place opens nothing.
    expect((await get(`${copy.path}/p/0`)).status).toBe(404);
    // The plan's tab closes: its links are the one 404 every miss gets.
    tabs = [{ workspaceId: "ws-1", path: "docs/notes.txt" }];
    await refreshLiveReadonlyCopy(copy.id, tick(), following);
    const gone = await get(plan);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toBe(await page(`/__a2a__/read/${"Z".repeat(43)}`));
    expect((await get(bytesOf(plan))).status).toBe(404);
  });
});

describe("A file the agent links, and a file the operator does not share", () => {
  /** A file's id on the page, from its preview path. */
  const idOf = (preview: string) => preview.split("/").at(-1) ?? "";

  it("offers a file the agent links in a reply, and the link opens it in the page's panel or its preview", async () => {
    tabs = [];
    say("assistant", "The notes are in [notes.txt](workspace://ws-1/docs/notes.txt).");
    const copy = await made();
    const body = await page(copy.path);
    const notes = previewOf(body, "notes.txt");
    expect(body).toContain(`<a class="file-ref" href="${notes}" data-file="${idOf(notes)}">notes.txt</a>`);
    expect(body).not.toContain("workspace://");
    expect(await page(notes)).toContain("<pre><code>&lt;b&gt;not bold&lt;/b&gt;</code></pre>");
  });

  it("is hidden and refused at once when the operator stops sharing it, and back at once when shared again (a Copy)", async () => {
    tabs = [
      { workspaceId: "ws-1", path: "docs/plan.md" },
      { workspaceId: "ws-1", path: "docs/notes.txt" },
    ];
    say("assistant", "See [the plan](workspace://ws-1/docs/plan.md).");
    const copy = await made();
    const takenAt = getReadonlyCopy(copy.id)?.snapshotAt;
    const plan = previewOf(await page(copy.path), "plan.md");
    const id = idOf(plan);
    const off = await updateReadonlyShare(PERSON, { shareId: copy.id, excluded: [id] }, tick(), deps);
    expect(off).toMatchObject({ ok: true });
    expect(off.ok && off.view.readonlyCopy?.files).toEqual([
      { id, name: "plan.md", excluded: true },
      { id: expect.any(String), name: "notes.txt", excluded: false },
    ]);
    const hidden = await page(copy.path);
    expect(hidden).not.toContain(`data-file="${id}"`);
    expect(hidden).toContain("See the plan.");
    expect(previewOf(hidden, "notes.txt")).toMatch(/\/p\//);
    expect((await get(plan)).status).toBe(404);
    expect((await get(bytesOf(plan))).status).toBe(404);
    // Not taken again: the same snapshot, with no newer message.
    expect(getReadonlyCopy(copy.id)?.snapshotAt).toBe(takenAt);

    const on = await updateReadonlyShare(PERSON, { shareId: copy.id, excluded: [] }, tick(), deps);
    expect(on.ok && on.view.readonlyCopy?.files[0]).toEqual({ id, name: "plan.md", excluded: false });
    expect(previewOf(await page(copy.path), "plan.md")).toBe(plan);
    expect(await page(plan)).toContain("<h1>Shoot plan</h1>");
    expect(getReadonlyCopy(copy.id)?.snapshotAt).toBe(takenAt);
  });

  it("shares a file the agent shares later in Live, and keeps one the operator stopped hidden through every refresh", async () => {
    const copy = await made({ live: true });
    const plan = previewOf(await page(copy.path), "plan.md");
    await updateReadonlyShare(PERSON, { shareId: copy.id, excluded: [idOf(plan)] }, tick(), deps);
    tabs = [...tabs, { workspaceId: "ws-1", path: "docs/notes.txt" }];
    say("assistant", "Another turn.");
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    const body = await page(copy.path);
    expect(previewOf(body, "notes.txt")).toMatch(/\/p\//);
    expect(body).not.toContain(`data-file="${idOf(plan)}"`);
    expect((await get(plan)).status).toBe(404);
  });

  it("keeps a file unshared while it is away, when the dialog changes another", async () => {
    tabs = [
      { workspaceId: "ws-1", path: "docs/plan.md" },
      { workspaceId: "ws-1", path: "docs/notes.txt" },
    ];
    const copy = await made({ live: true });
    const before = await page(copy.path);
    const plan = idOf(previewOf(before, "plan.md"));
    const notes = idOf(previewOf(before, "notes.txt"));
    await updateReadonlyShare(PERSON, { shareId: copy.id, excluded: [plan] }, tick(), deps);
    // The plan's tab closes; the dialog, which lists only what is offered now, stops sharing the notes.
    tabs = [{ workspaceId: "ws-1", path: "docs/notes.txt" }];
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    await updateReadonlyShare(PERSON, { shareId: copy.id, excluded: [notes] }, tick(), deps);
    expect(getReadonlyCopy(copy.id)?.excluded.toSorted()).toEqual([notes, plan].toSorted());
    // The plan's tab opens again: it is still not shared.
    tabs = [
      { workspaceId: "ws-1", path: "docs/plan.md" },
      { workspaceId: "ws-1", path: "docs/notes.txt" },
    ];
    await refreshLiveReadonlyCopy(copy.id, tick(), deps);
    expect(await page(copy.path)).not.toMatch(new RegExp(`data-file="(${plan}|${notes})"`));
  });

  it("offers only a file the reply links as a link, never one written in code, and never draws a path", async () => {
    tabs = [];
    say(
      "assistant",
      "In code: `workspace://ws-1/docs/notes.txt`.\n\n```\n[x](workspace://ws-1/docs/plan.md)\n```\n\n![](workspace://ws-1/docs/header.txt)",
    );
    const copy = await made();
    expect(getReadonlyCopy(copy.id)?.offered.map((file) => file.name)).toEqual(["header.txt"]);
    const body = await page(copy.path);
    expect(body).toMatch(/<a class="file-ref" href="[^"]+" data-file="[^"]+">Image<\/a>/);
    expect(body).not.toContain("workspace://ws-1/docs/header.txt");
  });

  it("keeps only file addresses in the list, each once", async () => {
    const copy = await made();
    const updated = await updateReadonlyShare(
      PERSON,
      { shareId: copy.id, excluded: ["../etc/passwd", "ok-id", "ok-id", "%2e%2e", ""] },
      tick(),
      deps,
    );
    expect(updated).toMatchObject({ ok: true });
    expect(getReadonlyCopy(copy.id)?.excluded).toEqual(["ok-id"]);
  });

  it("keeps a saved exclusion on a slug-linked file across Live and Update copy retakes", async () => {
    const canonicalDeps: TakeReadonlyDeps = {
      ...deps,
      admitFiles: undefined,
      admitDocument: (params) =>
        admitShareDocument(params, {
          resolveWorkspace: async (workspaceId) => {
            if (workspaceId !== "ws-1" && workspaceId !== "shoot-slug") {
              throw new Error("workspace_not_found_or_inaccessible");
            }
            return {
              id: "ws-1",
              localPath: workspace,
              protection: { protectedPaths: [], protectedExact: [], immutablePaths: [] },
            };
          },
          assertReadable: async () => undefined,
        }),
    };

    // Live copy: file originally admitted and excluded under its workspace slug id.
    tabs = [];
    say(
      "assistant",
      "See [the plan](workspace://shoot-slug/docs/plan.md) and [notes](workspace://ws-1/docs/notes.txt).",
    );
    const liveCopy = await made({ live: true }, deps);
    const liveSlugId = readonlyRefId(liveCopy.id, { workspaceId: "shoot-slug", path: "docs/plan.md" });
    const liveCanonicalId = readonlyRefId(liveCopy.id, { workspaceId: "ws-1", path: "docs/plan.md" });
    expect(liveSlugId).not.toBe(liveCanonicalId);
    await updateReadonlyShare(PERSON, { shareId: liveCopy.id, excluded: [liveSlugId] }, tick(), deps);

    await refreshLiveReadonlyCopy(liveCopy.id, tick(), canonicalDeps);
    expect(getReadonlyCopy(liveCopy.id)?.excluded).toEqual([liveCanonicalId]);
    const liveBody = await page(liveCopy.path);
    expect(liveBody).not.toContain(`data-file="${liveCanonicalId}"`);
    expect(previewOf(liveBody, "notes.txt")).toMatch(/\/p\//);
    expect((await get(`${liveCopy.path}/p/${liveCanonicalId}`)).status).toBe(404);
    expect((await get(`${liveCopy.path}/f/${liveCanonicalId}`)).status).toBe(404);

    // Sharing it again removes the carried exclusion, and a later Live refresh keeps it shared.
    await updateReadonlyShare(PERSON, { shareId: liveCopy.id, excluded: [] }, tick(), canonicalDeps);
    await refreshLiveReadonlyCopy(liveCopy.id, tick(), canonicalDeps);
    expect(getReadonlyCopy(liveCopy.id)?.excluded).toEqual([]);
    expect(previewOf(await page(liveCopy.path), "plan.md")).toBe(`${liveCopy.path}/p/${liveCanonicalId}`);

    // Non-Live Copy: excluded under slug id, then "Update copy" retakes with canonical id.
    const staticCopy = await made({ live: false }, deps);
    const staticSlugId = readonlyRefId(staticCopy.id, { workspaceId: "shoot-slug", path: "docs/plan.md" });
    const staticCanonicalId = readonlyRefId(staticCopy.id, { workspaceId: "ws-1", path: "docs/plan.md" });
    await updateReadonlyShare(PERSON, { shareId: staticCopy.id, excluded: [staticSlugId] }, tick(), deps);

    const retaken = await updateReadonlyShare(PERSON, { shareId: staticCopy.id }, tick(), canonicalDeps);
    expect(retaken).toMatchObject({ ok: true });
    expect(retaken.ok && retaken.view.readonlyCopy?.files).toContainEqual({
      id: staticCanonicalId,
      name: "plan.md",
      excluded: true,
    });
    expect(getReadonlyCopy(staticCopy.id)?.excluded).toEqual([staticCanonicalId]);
    const staticBody = await page(staticCopy.path);
    expect(staticBody).not.toContain(`data-file="${staticCanonicalId}"`);
    expect((await get(`${staticCopy.path}/p/${staticCanonicalId}`)).status).toBe(404);
    expect((await get(`${staticCopy.path}/f/${staticCanonicalId}`)).status).toBe(404);
  });
});

describe("A copy stored as open only to people signed in here", () => {
  it("sends a reader with no session to the instance's own sign-in page, and answers a file with the usual 404", async () => {
    const copy = await signedInOnly();
    const res = await get(copy.path);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/read/${copy.token}`);
    expect((await get(`${copy.path}/f/0`)).status).toBe(404);
    expect((await get(`${copy.path}/v/0`)).status).toBe(404);
    expect((await get(`/__a2a__/read/${"Z".repeat(43)}`)).status).toBe(404);
  });

  it("lets a signed-in reader in by a one-time code, to this copy's path alone, and shows only what is shared", async () => {
    const copy = await signedInOnly();
    const other = await signedInOnly();
    const signin = readonlySigninPath(copy.token, Date.now());
    expect(signin).toMatch(/\/signin\?code=/);
    const landed = await get(signin ?? "");
    expect(landed.status).toBe(302);
    expect(landed.headers.get("location")).toBe(copy.path);
    const cookie = landed.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`Path=${copy.path}`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Secure");
    const session = cookie.split(";")[0] ?? "";
    const body = await page(copy.path, { cookie: session });
    expect(body).toContain("Here is the first plan.");
    expect(body).toContain("A snapshot shared by");
    // The same cookie opens no other copy, and a spent code opens nothing.
    expect((await get(other.path, { cookie: session })).status).toBe(302);
    expect((await get(signin ?? "")).headers.get("set-cookie")).toBeNull();
  });

  it("New link ends every signed-in reader's way in", async () => {
    const copy = await signedInOnly();
    const landed = await get(readonlySigninPath(copy.token, Date.now()) ?? "");
    const session = (landed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect((await get(copy.path, { cookie: session })).status).toBe(200);
    const moved = await rotateReadonlyShare(PERSON, { shareId: copy.id });
    const newPath = moved.ok && moved.link ? new URL(moved.link).pathname : "";
    expect((await get(newPath, { cookie: session })).status).toBe(302);
  });

  it("never opens to anyone with the link: no change sets who can open it, and a change keeps the gate", async () => {
    const copy = await signedInOnly();
    // Asking for who can open it is refused at the boundary, for a new copy as for this one.
    const answers: Array<{ ok: boolean; error?: unknown }> = [];
    const handlers = createSharesHandlers();
    for (const [method, params] of [
      [SHARES_RPC_METHODS.update, { shareId: copy.id, readonly: { access: "anyone" } }],
      [SHARES_RPC_METHODS.create, { sessionKey: CHAT, kind: "readonly", access: "signed_in" }],
    ] as const) {
      await handlers[method]?.({
        params,
        respond: (ok: boolean, _payload: unknown, error?: unknown) => answers.push({ ok, error }),
        client: null,
      } as never);
    }
    expect(answers).toMatchObject([
      { ok: false, error: { code: "INVALID_REQUEST" } },
      { ok: false, error: { code: "INVALID_REQUEST" } },
    ]);
    for (const patch of [{ includeToolDetails: true }, { live: true }, {}]) {
      expect(await updateReadonlyShare(PERSON, { shareId: copy.id, ...patch }, tick(), deps)).toMatchObject({
        ok: true,
      });
    }
    expect(getReadonlyCopy(copy.id)?.access).toBe("signed_in");
    expect((await get(copy.path)).status).toBe(302);
    // And a new copy is open to anyone with the link, as every copy made now is.
    expect(getReadonlyCopy((await made()).id)?.access).toBe("anyone");
  });

  it("an anyone-link never reads a cookie, and has no signin path", async () => {
    const copy = await made();
    expect(readonlySigninPath(copy.token, Date.now())).toBeNull();
    expect((await get(`${copy.path}/signin?code=${"A".repeat(43)}`)).status).toBe(404);
    const headers = new Proxy({ host: "127.0.0.1" } as Record<string, string>, {
      get(target, key) {
        if (key === "cookie") {
          throw new Error("an anyone-link read a cookie");
        }
        return target[key as string];
      },
    });
    const written: { status?: number } = {};
    const req = {
      url: copy.path,
      method: "GET",
      headers,
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;
    const res = {
      writeHead(status: number) {
        written.status = status;
        return this;
      },
      end() {},
    } as unknown as ServerResponse;
    await expect(readonlyHttpHandler(req, res)).resolves.toBe(true);
    expect(written.status).toBe(200);
  });

  it("the one-time code is a person's own page's alone", async () => {
    const copy = await signedInOnly();
    const handlers = createSharesHandlers();
    const answers: unknown[] = [];
    const client = { connect: { client: { id: "cli", mode: "cli" } } } as unknown as Parameters<
      typeof shareAuthorityForConnection
    >[0];
    await handlers[SHARES_RPC_METHODS.readonlySignin]?.({
      params: { token: copy.token },
      respond: (_ok: boolean, payload: unknown) => answers.push(payload),
      client,
    } as never);
    expect(answers[0]).toMatchObject({ ok: false, code: "human_confirmation_required" });
  });
});
