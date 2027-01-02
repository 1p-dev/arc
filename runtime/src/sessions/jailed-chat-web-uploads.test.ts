import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { withChatFoldersOf } from "../agents/sandbox/chat-upload-cleanup.js";
import { chatUploadFolderName, isAnotherChatsUpload } from "../agents/sandbox/chat-uploads.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import {
  appendAttachmentManifestToText,
  type ChatAttachmentManifestRef,
  extractAttachmentManifestFromText,
} from "./chat-attachment-manifest-codec.js";
import { placeJailedChatWebUploads } from "./jailed-chat-web-uploads.js";

/**
 * The operator's web uploads in a chat with a jailed agent go to that chat's
 * own folder (A4 review, round 2): a jailed run sees nothing under
 * `attachments/`, where the browser puts them, so they are copied into
 * `media/inbound/<chat>/operator/` when the message is accepted and the manifest names
 * the copy. Real workspace rows and the real jail status, read off a
 * registration on disk.
 */

const JAILED = "visitors";
const OPEN = "helper";
const OPERATOR_CHAT = `agent:${JAILED}:main`;
const VISITOR_CHAT = `agent:${JAILED}:telegram:direct:222`;
const PLAN = "the operator's draft price list";

let root: string;
const workspaceOf = (agentId: string) => path.join(root, "workspaces", agentId);

function config(): PlayerOneConfig {
  return {
    agents: {
      list: [
        { id: JAILED, workspace: workspaceOf(JAILED), sandbox: { mode: "all", scope: "agent", workspaceAccess: "rw" } },
        { id: OPEN, workspace: workspaceOf(OPEN) },
      ],
    },
  } as PlayerOneConfig;
}

function registerWorkspace(id: string, localPath: string, agentId: string | null): void {
  fs.mkdirSync(localPath, { recursive: true });
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?)`,
    )
    .run(id, id, id, localPath, "2026-10-20T00:00:00.000Z", "2026-10-20T00:00:00.000Z");
  if (agentId) {
    getOrchestrationDb().prepare("UPDATE workspaces SET agentId = ?, kind = 'agent' WHERE id = ?").run(agentId, id);
  }
}

/** A file the browser uploaded into a workspace, as the web chat does. */
function uploaded(agentId: string, relative: string, content = PLAN): ChatAttachmentManifestRef {
  const file = path.join(workspaceOf(agentId), ...relative.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return {
    workspaceId: `ws-${agentId}`,
    path: relative,
    fileName: path.posix.basename(relative),
    mimeType: "application/pdf",
    size: Buffer.byteLength(content),
  };
}

const sent = (refs: ChatAttachmentManifestRef[]) => appendAttachmentManifestToText("Here is the plan", refs);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jailed-web-uploads-")));
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(stateDir, "1p.json"));
  fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify(config()));
  invalidateAgentLocalResourcePrincipalCache();
  expect(loadA2aInstanceIdentity().ok).toBe(true);
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  registerWorkspace(`ws-${JAILED}`, workspaceOf(JAILED), JAILED);
  registerWorkspace(`ws-${OPEN}`, workspaceOf(OPEN), OPEN);
  registerWorkspace("ws-shared", path.join(root, "workspaces", "shared"), null);
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  vi.unstubAllEnvs();
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a web upload in a chat with a jailed agent", () => {
  it("is copied into the chat's own folder, and the manifest names the copy", async () => {
    const ref = uploaded(JAILED, "attachments/2026/oct/20/plan.pdf");

    const placed = extractAttachmentManifestFromText(
      await placeJailedChatWebUploads({ cfg: config(), sessionKey: OPERATOR_CHAT, message: sent([ref]) }),
    );

    const own = chatUploadFolderName(OPERATOR_CHAT)!;
    expect(placed.text).toBe("Here is the plan");
    // Under the chat's operator subfolder: never evicted, never counted (cleanup review).
    expect(placed.attachments).toEqual([{ ...ref, path: `media/inbound/${own}/operator/plan.pdf` }]);
    expect(
      fs.readFileSync(path.join(workspaceOf(JAILED), "media", "inbound", own, "operator", "plan.pdf"), "utf8"),
    ).toBe(PLAN);
    // The browser's own copy stays, so a bubble drawn before the message came back still loads.
    expect(fs.existsSync(path.join(workspaceOf(JAILED), "attachments", "2026", "oct", "20", "plan.pdf"))).toBe(true);
    // Readable in this chat, hidden from every other.
    expect(isAnotherChatsUpload(placed.attachments[0].path, own)).toBe(false);
    expect(isAnotherChatsUpload(placed.attachments[0].path, chatUploadFolderName(VISITOR_CHAT))).toBe(true);
  });

  it("is copied only in its workspace's chat-folder turn, never beside an eviction or a deletion", async () => {
    const message = sent([uploaded(JAILED, "attachments/2026/oct/20/plan.pdf")]);
    const copy = path.join(workspaceOf(JAILED), "media", "inbound", chatUploadFolderName(OPERATOR_CHAT)!);
    let release!: () => void;
    // An eviction or a deleted chat's folders going, under way in the agent's workspace.
    const held = withChatFoldersOf(workspaceOf(JAILED), async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    const placing = placeJailedChatWebUploads({ cfg: config(), sessionKey: OPERATOR_CHAT, message });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(fs.existsSync(copy)).toBe(false);
    release();
    await held;
    expect(extractAttachmentManifestFromText(await placing).attachments[0].path).toMatch(/^media\/inbound\//);
    expect(fs.existsSync(copy)).toBe(true);
  });

  it("is placed once, however often the send is retried", async () => {
    const message = sent([uploaded(JAILED, "attachments/2026/oct/20/plan.pdf")]);

    const first = await placeJailedChatWebUploads({ cfg: config(), sessionKey: OPERATOR_CHAT, message });
    const again = await placeJailedChatWebUploads({ cfg: config(), sessionKey: OPERATOR_CHAT, message });

    expect(again).toBe(first);
    expect(
      fs.readdirSync(
        path.join(workspaceOf(JAILED), "media", "inbound", chatUploadFolderName(OPERATOR_CHAT)!, "operator"),
      ),
    ).toEqual(["plan.pdf"]);
  });

  it("reaches the chat's folder under its own name, however many different files of that name went before", async () => {
    const own = chatUploadFolderName(OPERATOR_CHAT)!;
    for (let index = 0; index < 60; index += 1) {
      const folder = index.toString(16).padStart(8, "0");
      const ref = uploaded(JAILED, `attachments/2026/dec/24/${folder}/image.png`, `picture ${index}`);
      const send = () => placeJailedChatWebUploads({ cfg: config(), sessionKey: OPERATOR_CHAT, message: sent([ref]) });

      const placed = await send();

      const copy = `media/inbound/${own}/operator/${folder}/image.png`;
      expect(extractAttachmentManifestFromText(placed).attachments).toEqual([{ ...ref, path: copy }]);
      expect(fs.readFileSync(path.join(workspaceOf(JAILED), copy), "utf8")).toBe(`picture ${index}`);
      // A retried send finds the same copy.
      expect(await send()).toBe(placed);
      expect(fs.readdirSync(path.dirname(path.join(workspaceOf(JAILED), copy)))).toEqual(["image.png"]);
    }
  });

  it.each([
    [
      "a file in another workspace",
      () => ({ ...uploaded(JAILED, "attachments/2026/oct/20/a.pdf"), workspaceId: "ws-shared" }),
    ],
    ["a file outside attachments/", () => uploaded(JAILED, "KNOWLEDGE/brochure.pdf")],
    [
      "a traversal out of attachments/",
      () => ({ ...uploaded(JAILED, "KNOWLEDGE/brochure.pdf"), path: "attachments/../KNOWLEDGE/brochure.pdf" }),
    ],
    [
      "a path out of the workspace",
      () => ({ ...uploaded(JAILED, "attachments/2026/oct/20/b.pdf"), path: "attachments/../../outside.pdf" }),
    ],
    [
      "an absolute path that spells attachments/",
      () => ({ ...uploaded(JAILED, "attachments/2026/oct/20/d.pdf"), path: "/attachments/2026/oct/20/d.pdf" }),
    ],
    ["a name that only begins like attachments/", () => uploaded(JAILED, "attachments-old/2026/oct/20/e.pdf")],
    [
      "a file that is not there",
      () => ({ ...uploaded(JAILED, "attachments/2026/oct/20/c.pdf"), path: "attachments/2026/oct/20/gone.pdf" }),
    ],
    [
      "a file reached through a directory link out of attachments/",
      () => {
        const ref = uploaded(JAILED, "KNOWLEDGE/private/brochure.pdf");
        fs.mkdirSync(path.join(workspaceOf(JAILED), "attachments"), { recursive: true });
        fs.symlinkSync("../KNOWLEDGE/private", path.join(workspaceOf(JAILED), "attachments", "linked"));
        return { ...ref, path: "attachments/linked/brochure.pdf" };
      },
    ],
  ])("leaves the message as it was for %s", async (_label, makeRef) => {
    const message = sent([makeRef()]);

    expect(await placeJailedChatWebUploads({ cfg: config(), sessionKey: OPERATOR_CHAT, message })).toBe(message);
    expect(fs.existsSync(path.join(workspaceOf(JAILED), "media"))).toBe(false);
  });

  it("is not placed when attachments/ itself is a link, wherever it points", async () => {
    const outside = path.join(root, "gateway-home");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "credentials.txt"), "the gateway user's file");
    fs.symlinkSync(outside, path.join(workspaceOf(JAILED), "attachments"));
    const message = sent([
      {
        workspaceId: `ws-${JAILED}`,
        path: "attachments/credentials.txt",
        fileName: "credentials.txt",
        mimeType: "text/plain",
        size: 23,
      },
    ]);

    expect(await placeJailedChatWebUploads({ cfg: config(), sessionKey: OPERATOR_CHAT, message })).toBe(message);
    expect(fs.existsSync(path.join(workspaceOf(JAILED), "media"))).toBe(false);
  });

  it("is not placed when the chat's folder lies behind a link, even onto the same file", async () => {
    const ref = uploaded(JAILED, "attachments/2026/oct/20/plan.pdf");
    // The link's target already holds this very file under this chat's
    // folder: the copy is skipped as a retry would skip it, and the manifest
    // would name a file that lives wherever the link points.
    const knowledge = path.join(workspaceOf(JAILED), "KNOWLEDGE");
    fs.mkdirSync(path.join(knowledge, chatUploadFolderName(OPERATOR_CHAT)!), { recursive: true });
    fs.writeFileSync(path.join(knowledge, chatUploadFolderName(OPERATOR_CHAT)!, "plan.pdf"), PLAN);
    fs.mkdirSync(path.join(workspaceOf(JAILED), "media"), { recursive: true });
    fs.symlinkSync("../KNOWLEDGE", path.join(workspaceOf(JAILED), "media", "inbound"));
    const message = sent([ref]);

    expect(await placeJailedChatWebUploads({ cfg: config(), sessionKey: OPERATOR_CHAT, message })).toBe(message);
  });

  it("leaves an agent that is not jailed exactly as before", async () => {
    const message = sent([uploaded(OPEN, "attachments/2026/oct/20/plan.pdf")]);

    expect(await placeJailedChatWebUploads({ cfg: config(), sessionKey: `agent:${OPEN}:main`, message })).toBe(message);
    expect(fs.existsSync(path.join(workspaceOf(OPEN), "media"))).toBe(false);
  });

  it("places every distinct web upload attached to a single message", async () => {
    const total = 25;
    const refs = Array.from({ length: total }, (_, index) =>
      uploaded(JAILED, `attachments/2026/oct/20/file-${String(index + 1).padStart(2, "0")}.pdf`, `bytes-${index}`),
    );

    const placed = extractAttachmentManifestFromText(
      await placeJailedChatWebUploads({ cfg: config(), sessionKey: OPERATOR_CHAT, message: sent(refs) }),
    );
    const own = chatUploadFolderName(OPERATOR_CHAT)!;
    const operatorDir = path.join(workspaceOf(JAILED), "media", "inbound", own, "operator");

    expect(fs.readdirSync(operatorDir)).toHaveLength(total);
    expect(placed.attachments.every((ref) => ref.path.startsWith(`media/inbound/${own}/operator/`))).toBe(true);
  });

  it("deduplicates repeated references to the same web upload within one message", async () => {
    const first = uploaded(JAILED, "attachments/2026/oct/20/plan.pdf", PLAN);
    const second = uploaded(JAILED, "attachments/2026/oct/20/second.pdf", "second file");
    const duplicates = Array.from({ length: 5 }, (_, index) =>
      index % 2 === 0 ? first : { ...first, path: "attachments/2026/oct/20/./plan.pdf" },
    );
    const lstatSpy = vi.spyOn(fsPromises, "lstat");

    const placed = extractAttachmentManifestFromText(
      await placeJailedChatWebUploads({
        cfg: config(),
        sessionKey: OPERATOR_CHAT,
        message: sent([...duplicates, second]),
      }),
    );
    const own = chatUploadFolderName(OPERATOR_CHAT)!;
    const attachmentsDir = path.join(workspaceOf(JAILED), "attachments");
    const attachmentsDirChecks = lstatSpy.mock.calls.filter(([target]) => String(target) === attachmentsDir);

    // `hasNoLinkOnTheWay` stats the `attachments` root once per distinct placement (plan.pdf + second.pdf).
    expect(attachmentsDirChecks).toHaveLength(2);
    expect(
      placed.attachments
        .slice(0, duplicates.length)
        .every((ref) => ref.path === `media/inbound/${own}/operator/plan.pdf`),
    ).toBe(true);
    expect(placed.attachments.at(-1)?.path).toBe(`media/inbound/${own}/operator/second.pdf`);
  });
});
