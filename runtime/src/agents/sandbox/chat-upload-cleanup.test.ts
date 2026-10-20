import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadA2aInstanceIdentity, resolveA2aIdentityPath } from "../../a2a/identity.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { deleteJailedChatUploads, removeChatFolder } from "./chat-upload-cleanup.js";
import { chatUploadFolderName } from "./chat-uploads.js";

/**
 * A jailed agent's chat, deleted for good, takes its own folders with it
 * (operator ruling of 2026-10-20): its uploads and their transcripts under
 * `media/inbound/<chat>/`, and the sets paired instances sent it under
 * `inbox/<chat>/`. Nothing else, never through a link, and nothing at all when
 * the folder's name cannot be computed.
 *
 * The real jail status (the agent's registration on disk) and the real
 * instance identity the folder names are keyed by.
 */

const JAILED = "visitors";
const OPEN = "helper";
const CHAT = `agent:${JAILED}:telegram:direct:111`;
const OTHER_CHAT = `agent:${JAILED}:telegram:direct:222`;

let root: string;
let stateDir: string;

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

/** When the files a test leaves arrived: well before any deletion it starts. */
const EARLIER = new Date("2026-10-01T00:00:00.000Z");

/** A file in an agent's workspace, `relative` posix, that arrived at `at`. */
function onDisk(agentId: string, relative: string, content = "a stranger's file", at = EARLIER): string {
  const file = path.join(workspaceOf(agentId), ...relative.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.utimesSync(file, at, at);
  return file;
}

const exists = (agentId: string, relative: string) =>
  fs.existsSync(path.join(workspaceOf(agentId), ...relative.split("/")));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-upload-cleanup-")));
  stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(stateDir, "1p.json"));
  fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify(config()));
  invalidateAgentLocalResourcePrincipalCache();
  expect(loadA2aInstanceIdentity().ok).toBe(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("deleting a jailed agent's chat", () => {
  it("removes its uploads, their transcripts and its received sets, and nothing else", async () => {
    const own = chatUploadFolderName(CHAT)!;
    const other = chatUploadFolderName(OTHER_CHAT)!;
    onDisk(JAILED, `media/inbound/${own}/photo.jpg`);
    onDisk(JAILED, `media/inbound/${own}/transcripts/voice-note.md`);
    // The operator's own copies in the chat go with it too: the chat is gone.
    onDisk(JAILED, `media/inbound/${own}/operator/plan.pdf`);
    onDisk(JAILED, `inbox/${own}/1a2b3c4d/ledger.pdf`);
    onDisk(JAILED, `media/inbound/${other}/photo.jpg`);
    onDisk(JAILED, `inbox/${other}/5e6f7a8b/ledger.pdf`);
    // From before the folders were per chat, the operator's web uploads, and the agent's own files.
    onDisk(JAILED, "media/inbound/old---0000.jpg");
    onDisk(JAILED, "inbox/9c0d1e2f/old.pdf");
    onDisk(JAILED, "attachments/2026/oct/20/plan.pdf");
    onDisk(JAILED, "KNOWLEDGE/prices.md");

    await deleteJailedChatUploads({ cfg: config(), agentId: JAILED, sessionKeys: [CHAT], deletedAt: Date.now() });

    expect(exists(JAILED, `media/inbound/${own}`)).toBe(false);
    expect(exists(JAILED, `inbox/${own}`)).toBe(false);
    for (const kept of [
      `media/inbound/${other}/photo.jpg`,
      `inbox/${other}/5e6f7a8b/ledger.pdf`,
      "media/inbound/old---0000.jpg",
      "inbox/9c0d1e2f/old.pdf",
      "attachments/2026/oct/20/plan.pdf",
      "KNOWLEDGE/prices.md",
    ]) {
      expect(exists(JAILED, kept), kept).toBe(true);
    }
  });

  it("removes a link planted in the folder as a link, never what it points at", async () => {
    const own = chatUploadFolderName(CHAT)!;
    const other = chatUploadFolderName(OTHER_CHAT)!;
    const outside = path.join(root, "gateway-home");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "credentials.txt"), "the gateway user's file");
    onDisk(JAILED, `media/inbound/${own}/photo.jpg`);
    onDisk(JAILED, `media/inbound/${other}/photo.jpg`);
    fs.symlinkSync(outside, path.join(workspaceOf(JAILED), "media", "inbound", own, "home"));
    fs.symlinkSync(
      path.join(outside, "credentials.txt"),
      path.join(workspaceOf(JAILED), "media", "inbound", own, "c.txt"),
    );
    fs.mkdirSync(path.join(workspaceOf(JAILED), "inbox", own), { recursive: true });
    fs.symlinkSync(path.join("..", "..", "media", "inbound", other), path.join(workspaceOf(JAILED), "inbox", own, "x"));

    await deleteJailedChatUploads({ cfg: config(), agentId: JAILED, sessionKeys: [CHAT], deletedAt: Date.now() });

    expect(exists(JAILED, `media/inbound/${own}`)).toBe(false);
    expect(exists(JAILED, `inbox/${own}`)).toBe(false);
    expect(fs.readFileSync(path.join(outside, "credentials.txt"), "utf8")).toBe("the gateway user's file");
    expect(exists(JAILED, `media/inbound/${other}/photo.jpg`)).toBe(true);
  });

  it.each([
    ["media/inbound/ is a link", "media/inbound"],
    ["inbox/ is a link", "inbox"],
    ["media/ is a link", "media"],
  ])("deletes nothing when %s", async (_label, linked) => {
    const own = chatUploadFolderName(CHAT)!;
    // The link's target holds a folder by this chat's name; the other root holds the chat's real folder.
    const outside = path.join(root, "gateway-home");
    const target = path.join(outside, ...(linked === "media" ? ["inbound"] : []), own);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "credentials.txt"), "the gateway user's file");
    const linkPath = path.join(workspaceOf(JAILED), ...linked.split("/"));
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(outside, linkPath);
    const otherRoot = linked === "inbox" ? "media/inbound" : "inbox";
    onDisk(JAILED, `${otherRoot}/${own}/photo.jpg`);

    await deleteJailedChatUploads({ cfg: config(), agentId: JAILED, sessionKeys: [CHAT], deletedAt: Date.now() });

    expect(fs.readFileSync(path.join(target, "credentials.txt"), "utf8")).toBe("the gateway user's file");
    expect(exists(JAILED, `${otherRoot}/${own}/photo.jpg`)).toBe(true);
  });

  it("deletes nothing when the chat's folder is itself a link", async () => {
    const own = chatUploadFolderName(CHAT)!;
    const outside = path.join(root, "gateway-home");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "credentials.txt"), "the gateway user's file");
    fs.mkdirSync(path.join(workspaceOf(JAILED), "media", "inbound"), { recursive: true });
    fs.symlinkSync(outside, path.join(workspaceOf(JAILED), "media", "inbound", own));

    expect(await removeChatFolder(workspaceOf(JAILED), own)).toEqual({
      ok: false,
      reason: "linked",
      root: "media/inbound",
    });
    expect(fs.readFileSync(path.join(outside, "credentials.txt"), "utf8")).toBe("the gateway user's file");
  });

  it("deletes nothing when this instance cannot compute the folder's name", async () => {
    const own = chatUploadFolderName(CHAT)!;
    onDisk(JAILED, `media/inbound/${own}/photo.jpg`);
    onDisk(JAILED, `inbox/${own}/1a2b3c4d/ledger.pdf`);
    fs.rmSync(resolveA2aIdentityPath());

    await deleteJailedChatUploads({ cfg: config(), agentId: JAILED, sessionKeys: [CHAT], deletedAt: Date.now() });

    expect(exists(JAILED, `media/inbound/${own}/photo.jpg`)).toBe(true);
    expect(exists(JAILED, `inbox/${own}/1a2b3c4d/ledger.pdf`)).toBe(true);
  });

  it("keeps the operator's copies on an eviction only while they are a real folder", async () => {
    const own = chatUploadFolderName(CHAT)!;
    const other = chatUploadFolderName(OTHER_CHAT)!;
    onDisk(JAILED, `media/inbound/${own}/photo.jpg`);
    onDisk(JAILED, `media/inbound/${own}/operator/plan.pdf`);
    onDisk(JAILED, `media/inbound/${other}/photo.jpg`);
    const outside = path.join(root, "gateway-home");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "credentials.txt"), "the gateway user's file");
    fs.symlinkSync(outside, path.join(workspaceOf(JAILED), "media", "inbound", other, "operator"));

    expect(await removeChatFolder(workspaceOf(JAILED), own, { keepOperatorCopies: true })).toEqual({
      ok: true,
      removed: 1,
    });
    expect(await removeChatFolder(workspaceOf(JAILED), other, { keepOperatorCopies: true })).toEqual({
      ok: true,
      removed: 1,
    });

    expect(fs.readdirSync(path.join(workspaceOf(JAILED), "media", "inbound", own))).toEqual(["operator"]);
    expect(exists(JAILED, `media/inbound/${own}/operator/plan.pdf`)).toBe(true);
    expect(exists(JAILED, `media/inbound/${other}`)).toBe(false);
    expect(fs.readFileSync(path.join(outside, "credentials.txt"), "utf8")).toBe("the gateway user's file");
  });

  it("keeps the folders of a chat brought back under the same key while it was being deleted", async () => {
    const own = chatUploadFolderName(CHAT)!;
    const deletedAt = Date.now() - 60_000;
    onDisk(JAILED, `media/inbound/${own}/photo.jpg`);
    // The visitor wrote again: a new session under the same key placed this after the deletion began.
    onDisk(JAILED, `inbox/${own}/1a2b3c4d/new.pdf`, "the new chat's file", new Date());

    await deleteJailedChatUploads({ cfg: config(), agentId: JAILED, sessionKeys: [CHAT], deletedAt });

    expect(exists(JAILED, `inbox/${own}/1a2b3c4d/new.pdf`)).toBe(true);
    expect(exists(JAILED, `media/inbound/${own}/photo.jpg`)).toBe(true);
  });

  it("deletes nothing when the chat is live again by the time its folders' turn comes", async () => {
    const own = chatUploadFolderName(CHAT)!;
    onDisk(JAILED, `media/inbound/${own}/photo.jpg`);
    let asked = 0;

    await deleteJailedChatUploads({
      cfg: config(),
      agentId: JAILED,
      sessionKeys: [CHAT],
      deletedAt: Date.now(),
      isLiveAgain: () => {
        asked += 1;
        return true;
      },
    });

    expect(asked).toBe(1);
    expect(exists(JAILED, `media/inbound/${own}/photo.jpg`)).toBe(true);
  });

  it("deletes nothing when whether the chat is live again cannot be told", async () => {
    const own = chatUploadFolderName(CHAT)!;
    onDisk(JAILED, `media/inbound/${own}/photo.jpg`);

    await deleteJailedChatUploads({
      cfg: config(),
      agentId: JAILED,
      sessionKeys: [CHAT],
      deletedAt: Date.now(),
      isLiveAgain: () => {
        throw new Error("the session store could not be read");
      },
    });

    expect(exists(JAILED, `media/inbound/${own}/photo.jpg`)).toBe(true);
  });

  it("removes nothing for a name that is not a chat folder's", async () => {
    onDisk(JAILED, "media/inbound/old---0000.jpg");
    onDisk(JAILED, "inbox/9c0d1e2f/old.pdf");

    for (const name of ["", ".", "..", "9c0d1e2f", "../KNOWLEDGE", `${"ab".repeat(16)}/..`]) {
      expect(await removeChatFolder(workspaceOf(JAILED), name)).toEqual({ ok: false, reason: "not-a-chat-folder" });
    }
    expect(exists(JAILED, "media/inbound/old---0000.jpg")).toBe(true);
    expect(exists(JAILED, "inbox/9c0d1e2f/old.pdf")).toBe(true);
  });

  it("leaves an agent that is not jailed exactly as before", async () => {
    const own = chatUploadFolderName(`agent:${OPEN}:telegram:direct:111`)!;
    onDisk(OPEN, `media/inbound/${own}/photo.jpg`);

    await deleteJailedChatUploads({
      cfg: config(),
      agentId: OPEN,
      sessionKeys: [`agent:${OPEN}:telegram:direct:111`],
      deletedAt: Date.now(),
    });

    expect(exists(OPEN, `media/inbound/${own}/photo.jpg`)).toBe(true);
  });
});
