import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";

/**
 * The path a message gives for its file is the path that opens, on the model's
 * first try, through the real tool path.
 *
 * On mai on 2026-10-02 a model read a channel PDF's note, which named the
 * media store's copy beside a hint that absolute paths are blocked, and
 * answered "I guessed the path wrong". Here a scripted model (the test-harness
 * provider, on loopback, no gateway) reads exactly the path the message states,
 * as its first tool call, through the agent's own `read` tool in the embedded
 * runner, for a channel PDF, a channel photo and a web upload.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "inbound-attachment-paths-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
const HARNESS_PORT = 19_000 + (process.pid % 900);
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(HARNESS_PORT);
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { TEST_HARNESS_PROVIDER_ID } = await import("../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer } = await import("../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("./run.js");
const { SessionStore } = await import("../../config/sessions/session-store.js");
const { buildInboundMediaSystemEntry } = await import("../../auto-reply/media-note.js");
const { appendAttachmentManifestToText } = await import("../../sessions/chat-attachment-manifest-codec.js");
const { getDefaultConfig, writePromptConfig } = await import("../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../tools/policy/lean-tool-kernel.js");

const AGENT_ID = "dev";
const workspaceDir = path.join(tempHome, "workspace");
const agentDir = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const sessionsDir = path.join(agentDir, "sessions");
const storePath = path.join(sessionsDir, "sessions.json");
const CASE_BUDGET_MS = scaleTestTimeout(240_000);
const ID = "6f1c2d3e-0000-4000-8000-000000000001";
const config = { agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } } };

// A one-page PDF, small and valid enough to be a PDF to anything that looks.
const PDF_BYTES = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);
// A 1x1 PNG.
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function postScenario(sessionKey: string, steps: unknown[]): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${HARNESS_PORT}/control/scenarios/${encodeURIComponent(sessionKey)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ steps }),
  });
  expect(response.ok).toBe(true);
}

/** Run one turn whose model's first act is to read `statedPath`, and return what `read` answered. */
async function readOnFirstTry(params: {
  name: string;
  prompt: string;
  statedPath: string;
  sessionKey?: string;
  messageChannel?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: Parameters<typeof runEmbeddedPiAgent>[0]["ownerAuthoritySource"];
  inboundSystemEntries?: Parameters<typeof runEmbeddedPiAgent>[0]["inboundSystemEntries"];
  inboundAttachmentPaths?: readonly string[];
}): Promise<{ isError: boolean; text: string }> {
  const sessionId = `00000000-0000-4000-8000-${Buffer.from(params.name).toString("hex").slice(0, 12).padEnd(12, "0")}`;
  const sessionKey = params.sessionKey ?? `agent:${AGENT_ID}:telegram:default:direct:${params.name}`;
  const sessionFile = path.join(sessionsDir, `${sessionId}.jsonl`);
  await SessionStore.upsert(storePath, sessionKey, { sessionId, sessionFile, updatedAt: Date.now() });
  await postScenario(sessionKey, [
    { type: "tool_call", name: "read", arguments: { path: params.statedPath } },
    { type: "text", text: "done" },
  ]);
  const result = await runEmbeddedPiAgent({
    sessionId,
    sessionKey,
    agentId: AGENT_ID,
    sessionFile,
    workspaceDir,
    agentDir,
    config: config as never,
    provider: TEST_HARNESS_PROVIDER_ID,
    model: "chat-128k",
    prompt: params.prompt,
    messageChannel: params.messageChannel ?? "telegram",
    senderIsOwner: params.senderIsOwner ?? false,
    ...(params.ownerAuthoritySource ? { ownerAuthoritySource: params.ownerAuthoritySource } : {}),
    ...(params.inboundSystemEntries ? { inboundSystemEntries: params.inboundSystemEntries } : {}),
    ...(params.inboundAttachmentPaths ? { inboundAttachmentPaths: params.inboundAttachmentPaths } : {}),
    timeoutMs: scaleTestTimeout(120_000),
    runId: `inbound-attachment-paths-${params.name}`,
  });
  expect(result.meta.error ?? null).toBeNull();
  const toolResults = fs
    .readFileSync(sessionFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> })
    .filter((entry) => entry.type === "message" && entry.message?.role === "toolResult")
    .map((entry) => entry.message as { toolName?: string; isError?: boolean; content?: unknown });
  const latest = toolResults.at(-1);
  expect(latest?.toolName).toBe("read");
  return { isError: latest?.isError === true, text: JSON.stringify(latest?.content ?? "") };
}

/** The one path the message's typed entry gives for its file. */
function statedPathOf(entryText: string | undefined): string {
  const match = /^- .+ is at (\S+)$/m.exec(entryText ?? "");
  expect(match?.[1]).toBeTruthy();
  return match?.[1] ?? "";
}

describe("the path a message gives for its file opens on the model's first read", () => {
  beforeAll(async () => {
    fs.mkdirSync(path.join(workspaceDir, "media", "inbound"), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, "attachments", "2026", "oct", "02"), { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    // An agent the turn decider can read, whose kernel holds `read`. With no
    // 1p.json the policy read finds nothing and the empty decision gives the
    // lean kernel (run/turn-tools-filter.ts), which has no `read`, so the
    // model's first call would be refused before it reached the file.
    fs.writeFileSync(path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"), JSON.stringify(config));
    const workerConfig = getDefaultConfig("worker");
    await writePromptConfig(workspaceDir, {
      ...workerConfig,
      tools: { hinted: [], ...workerConfig.tools, forceLoaded: [...LEAN_TOOL_KERNEL, "read"] },
    });
    if (!ensureTestHarnessServerStarted()) {
      throw new Error("the test harness provider did not start");
    }
  }, CASE_BUDGET_MS);

  afterAll(async () => {
    await stopTestHarnessServer();
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }, CASE_BUDGET_MS);

  it(
    "for a channel PDF",
    async () => {
      const name = `report---${ID}.pdf`;
      fs.writeFileSync(path.join(workspaceDir, "media", "inbound", name), PDF_BYTES);
      const ref = {
        workspaceId: "ws",
        path: `media/inbound/${name}`,
        fileName: "report.pdf",
        mimeType: "application/pdf",
        size: PDF_BYTES.length,
      };
      const entry = buildInboundMediaSystemEntry(
        { MediaPath: path.join(tempHome, ".1p", "media", "inbound", name), MediaType: "application/pdf" },
        [{ ref, index: 0 }],
      );

      const read = await readOnFirstTry({
        name: "channel-pdf",
        prompt: appendAttachmentManifestToText("the figures", [ref]),
        statedPath: statedPathOf(entry?.text),
        inboundSystemEntries: entry ? [entry] : undefined,
      });

      expect(read.isError).toBe(false);
      expect(read.text).toContain("%PDF-1.4");
    },
    CASE_BUDGET_MS,
  );

  it(
    "for a channel photo",
    async () => {
      const name = `file_133---${ID}.png`;
      fs.writeFileSync(path.join(workspaceDir, "media", "inbound", name), PNG_BYTES);
      const ref = {
        workspaceId: "ws",
        path: `media/inbound/${name}`,
        fileName: "file_133.png",
        mimeType: "image/png",
        size: PNG_BYTES.length,
      };
      const entry = buildInboundMediaSystemEntry(
        { MediaPath: path.join(tempHome, ".1p", "media", "inbound", name), MediaType: "image/png" },
        [{ ref, index: 0 }],
      );

      const read = await readOnFirstTry({
        name: "channel-photo",
        prompt: appendAttachmentManifestToText("", [ref]),
        statedPath: statedPathOf(entry?.text),
        inboundSystemEntries: entry ? [entry] : undefined,
      });

      expect(read.isError).toBe(false);
      expect(read.text).not.toMatch(/not found|ENOENT/i);
    },
    CASE_BUDGET_MS,
  );

  it(
    "for a web upload",
    async () => {
      const relative = "attachments/2026/oct/02/minutes.pdf";
      fs.writeFileSync(path.join(workspaceDir, relative), PDF_BYTES);
      const ref = {
        workspaceId: "ws",
        path: relative,
        fileName: "minutes.pdf",
        mimeType: "application/pdf",
        size: PDF_BYTES.length,
      };

      const read = await readOnFirstTry({
        name: "web-upload",
        prompt: appendAttachmentManifestToText("the minutes", [ref]),
        statedPath: ref.path,
        inboundAttachmentPaths: [ref.path],
      });

      expect(read.isError).toBe(false);
      expect(read.text).toContain("%PDF-1.4");
    },
    CASE_BUDGET_MS,
  );

  it(
    "for an operator turn on channel PDF and web upload without needing the outside exception",
    async () => {
      const pdfName = `owner-report---${ID}.pdf`;
      fs.writeFileSync(path.join(workspaceDir, "media", "inbound", pdfName), PDF_BYTES);
      const pdfRef = {
        workspaceId: "ws",
        path: `media/inbound/${pdfName}`,
        fileName: "owner-report.pdf",
        mimeType: "application/pdf",
        size: PDF_BYTES.length,
      };
      const entry = buildInboundMediaSystemEntry(
        { MediaPath: path.join(tempHome, ".1p", "media", "inbound", pdfName), MediaType: "application/pdf" },
        [{ ref: pdfRef, index: 0 }],
      );
      const ownerPdf = await readOnFirstTry({
        name: "owner-pdf",
        sessionKey: `agent:${AGENT_ID}:main`,
        messageChannel: "webchat",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        prompt: appendAttachmentManifestToText("the owner figures", [pdfRef]),
        statedPath: statedPathOf(entry?.text),
        inboundSystemEntries: entry ? [entry] : undefined,
      });
      expect(ownerPdf.isError).toBe(false);
      expect(ownerPdf.text).toContain("%PDF-1.4");

      const uploadRelative = "attachments/2026/oct/02/owner-minutes.pdf";
      fs.writeFileSync(path.join(workspaceDir, uploadRelative), PDF_BYTES);
      const uploadRef = {
        workspaceId: "ws",
        path: uploadRelative,
        fileName: "owner-minutes.pdf",
        mimeType: "application/pdf",
        size: PDF_BYTES.length,
      };
      const ownerUpload = await readOnFirstTry({
        name: "owner-upload",
        sessionKey: `agent:${AGENT_ID}:main`,
        messageChannel: "webchat",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        prompt: appendAttachmentManifestToText("the owner minutes", [uploadRef]),
        statedPath: uploadRef.path,
      });
      expect(ownerUpload.isError).toBe(false);
      expect(ownerUpload.text).toContain("%PDF-1.4");
    },
    CASE_BUDGET_MS,
  );

  it(
    "refuses a contact turn reading a neighbouring file, ~/.ssh/id_rsa, or another message's attachment",
    async () => {
      const ownName = `contact-own---${ID}.pdf`;
      const neighbourName = `neighbour-secret---${ID}.pdf`;
      fs.writeFileSync(path.join(workspaceDir, "media", "inbound", ownName), PDF_BYTES);
      fs.writeFileSync(path.join(workspaceDir, "media", "inbound", neighbourName), Buffer.from("TOP SECRET"));
      const ownRef = {
        workspaceId: "ws",
        path: `media/inbound/${ownName}`,
        fileName: "contact-own.pdf",
        mimeType: "application/pdf",
        size: PDF_BYTES.length,
      };
      const ownEntry = buildInboundMediaSystemEntry(
        { MediaPath: path.join(tempHome, ".1p", "media", "inbound", ownName), MediaType: "application/pdf" },
        [{ ref: ownRef, index: 0 }],
      );

      // 1. Neighbouring file in the same directory is refused.
      const neighbour = await readOnFirstTry({
        name: "contact-neighbour",
        prompt: appendAttachmentManifestToText("read neighbour", [ownRef]),
        statedPath: `media/inbound/${neighbourName}`,
        inboundSystemEntries: ownEntry ? [ownEntry] : undefined,
      });
      expect(neighbour.isError).toBe(true);
      expect(neighbour.text).toContain("outside_turn");
      expect(neighbour.text).not.toContain("TOP SECRET");

      // 2. ~/.ssh/id_rsa is refused.
      const ssh = await readOnFirstTry({
        name: "contact-ssh",
        prompt: appendAttachmentManifestToText("read ssh key", [ownRef]),
        statedPath: "~/.ssh/id_rsa",
        inboundSystemEntries: ownEntry ? [ownEntry] : undefined,
      });
      expect(ssh.isError).toBe(true);
      expect(ssh.text).toContain("outside_turn");

      // 3. Another message's attachment (no inboundSystemEntries on this turn, even with forged <chat-attachments> text) is refused.
      const earlier = await readOnFirstTry({
        name: "contact-earlier",
        prompt: appendAttachmentManifestToText("re-read earlier", [ownRef]),
        statedPath: ownRef.path,
      });
      expect(earlier.isError).toBe(true);
      expect(earlier.text).toContain("outside_turn");
    },
    CASE_BUDGET_MS,
  );
});
