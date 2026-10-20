/**
 * The local-resource ports of the instance transfer adapter, through the doors
 * they really use: the workspace access layer, the workspace's own upload
 * commit, the safe opener and the storage admission evaluator. NOTHING HERE IS
 * A DOUBLE except the one seam the evaluator itself offers for a full disk
 * (`statfs`), which is how `infra/storage-admission.test.ts` tests it too.
 *
 * EVERY REFUSAL PINS ITS TOKEN. The component turns a token into what both
 * chats are told, and into whether it tries again, so "it refused" is not the
 * fact under test: which word it refused with is.
 *
 * Chats are made per case under a new key: the shared setup clears the session
 * store after every test and the chat catalogue persists (`{03f}`'s traps).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { withChatFoldersOf } from "../../agents/sandbox/chat-upload-cleanup.js";
import { chatUploadFolderName } from "../../agents/sandbox/chat-uploads.js";
import { resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { registerAgentProtectedPath } from "../../infra/agent-protected-path.js";
import { resetStorageAdmissionForTests, storageOutstandingBytes } from "../../infra/storage-admission.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { ensureA2aLocalChat } from "../conversation/local-chat.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { a2aTransferSetTag, A2A_TRANSFER_INBOX_FOLDER } from "./transfer-destination.js";
import {
  a2aTransferArrivedRefs,
  admitA2aTransferStorage,
  decodeA2aTransferPublishedRef,
  encodeA2aTransferDestination,
  encodeA2aTransferSourceRef,
  findExistingA2aTransferFile,
  openA2aTransferSource,
  publishA2aTransferFile,
} from "./transfer-storage.js";

const DEFAULT_AGENT = "main";
const HOST_AGENT = "transfer-storage-host";
const OTHER_AGENT = "transfer-storage-other";
const JAILED_AGENT = "transfer-storage-jailed";
const SET_ID = "e".repeat(64);
const FOLDER = `${A2A_TRANSFER_INBOX_FOLDER}/${a2aTransferSetTag(SET_ID)}`;

let env: A2aTestEnvironment;
let staging: string;
let caseNumber = 0;
const workspaceOf = new Map<string, { id: string; localPath: string }>();

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function chatOf(agentId: string): Promise<string> {
  caseNumber += 1;
  const sessionKey = `agent:${agentId}:a2a:storage-${caseNumber}`;
  await ensureA2aLocalChat({ sessionKey, agentId });
  return sessionKey;
}

/** A verified partial, as the component would hand one to `publish`: a private file outside any workspace. */
function partial(bytes: string): string {
  caseNumber += 1;
  const file = path.join(staging, `partial-${caseNumber}`);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return file;
}

const hostRoot = () => workspaceOf.get(HOST_AGENT)!.localPath;

beforeAll(async () => {
  env = createA2aTestEnvironment("a2a-transfer-storage-");
  // The identity a gateway makes at first boot: it keys a jailed chat's folder name.
  expect(loadA2aInstanceIdentity().ok).toBe(true);
  env.writeAgentsConfig([
    { id: DEFAULT_AGENT, default: true },
    { id: HOST_AGENT },
    { id: OTHER_AGENT },
    { id: JAILED_AGENT, sandbox: { mode: "all" } },
  ]);
  // Workspaces are PROVISIONED below, which creates directories. Refuse to run
  // unless they fall inside the throwaway home the shared setup installs.
  // Compared as spelled AND as the temp root really is, without `realpath` on
  // the workspaces directory, which a fresh throwaway home does not have.
  const workspaces = path.resolve(resolvePlayerOneWorkspacesDir());
  const tempRoots = [path.resolve(os.tmpdir()), fs.realpathSync.native(os.tmpdir())];
  if (!tempRoots.some((temp) => workspaces.startsWith(`${temp}${path.sep}`))) {
    throw new Error("the workspaces root is not under the temp directory; refusing to provision anything here");
  }
  for (const agentId of [DEFAULT_AGENT, HOST_AGENT, OTHER_AGENT, JAILED_AGENT]) {
    const workspace = await workspaceCreate({
      name: `${agentId} workspace`,
      localPath: path.join(env.directory, "workspaces", agentId),
      agentId,
      projectLinkMode: "owner-managed",
    });
    workspaceOf.set(agentId, { id: workspace.id, localPath: workspace.localPath });
  }
  staging = path.join(env.directory, "staging");
  fs.mkdirSync(staging, { mode: 0o700 });
});

afterEach(() => {
  resetStorageAdmissionForTests();
});

afterAll(() => {
  env.dispose();
});

describe("a file this instance offers", () => {
  function shared(relativePath: string, bytes: string, actorAgentId = HOST_AGENT) {
    const absolute = path.join(hostRoot(), relativePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, bytes);
    return encodeA2aTransferSourceRef({
      workspaceId: workspaceOf.get(HOST_AGENT)!.id,
      path: relativePath,
      actorAgentId,
    });
  }

  it("opens read-only under the sharing agent's own authority, and hands the descriptor over", async () => {
    const source = await openA2aTransferSource(shared("kb/readme.txt", "hello from the host"));
    if ("ok" in source) {
      throw new Error(`refused: ${source.reason}`);
    }
    try {
      expect((await source.handle.readFile()).toString()).toBe("hello from the host");
      await expect(source.handle.write("x")).rejects.toThrow();
    } finally {
      await source.handle.close();
    }
  });

  it("resolves the same reference again after a restart", async () => {
    const ref = shared("kb/after-restart.txt", "still here");
    env.restart();
    const source = await openA2aTransferSource(ref);
    if ("ok" in source) {
      throw new Error(`refused: ${source.reason}`);
    }
    await source.handle.close();
  });

  it("refuses an agent that may not read the workspace it names, however the reference is spelled", async () => {
    // The positive control is the first case: the SAME file opens for its owner.
    const ref = shared("kb/private.txt", "not yours", OTHER_AGENT);
    expect(await openA2aTransferSource(ref)).toEqual({ ok: false, reason: "unauthorized" });
  });

  it("refuses a gateway store the workspace contains, and still offers the file beside it", async () => {
    // A workspace that holds the gateway's own stores (an operator-added home
    // folder, say): the store is protected by the agent file policy wherever it is.
    const store = path.join(hostRoot(), "home", "gateway-state", "devices");
    const protectedRef = shared("home/gateway-state/devices/paired.json", "device tokens");
    const besideRef = shared("home/notes.txt", "plain notes");
    const unregister = registerAgentProtectedPath({ path: store, kind: "tree", label: "device pairing store" });
    try {
      expect(await openA2aTransferSource(protectedRef)).toEqual({ ok: false, reason: "unauthorized" });
      const beside = await openA2aTransferSource(besideRef);
      if (!("handle" in beside)) {
        throw new Error(`expected the file beside the store to open, got ${JSON.stringify(beside)}`);
      }
      await beside.handle.close();
    } finally {
      unregister();
    }
  });

  it("refuses a missing file, a directory, a symlink out of the workspace and a reference it did not write", async () => {
    const workspaceId = workspaceOf.get(HOST_AGENT)!.id;
    const ref = (relativePath: string) =>
      encodeA2aTransferSourceRef({ workspaceId, path: relativePath, actorAgentId: HOST_AGENT });
    expect(await openA2aTransferSource(ref("kb/never-written.txt"))).toEqual({ ok: false, reason: "content_missing" });

    fs.mkdirSync(path.join(hostRoot(), "kb/a-folder"), { recursive: true });
    expect(await openA2aTransferSource(ref("kb/a-folder"))).toEqual({ ok: false, reason: "content_missing" });

    const outside = path.join(env.directory, "outside-secret.txt");
    fs.writeFileSync(outside, "a secret outside every workspace");
    fs.symlinkSync(outside, path.join(hostRoot(), "kb/link-out.txt"));
    expect(await openA2aTransferSource(ref("kb/link-out.txt"))).toEqual({ ok: false, reason: "content_missing" });

    expect(await openA2aTransferSource("not json")).toEqual({ ok: false, reason: "content_missing" });
    expect(await openA2aTransferSource(JSON.stringify({ v: 2, workspaceId, path: "kb/readme.txt" }))).toEqual({
      ok: false,
      reason: "content_missing",
    });
  });
});

describe("a file this instance receives", () => {
  it("publishes into the set's own folder with the relative path kept, and says where as a workspace reference", async () => {
    const destination = encodeA2aTransferDestination({ sessionKey: await chatOf(HOST_AGENT), setId: SET_ID });
    const published = await publishA2aTransferFile({
      tempPath: partial("chapter one"),
      relativePath: "book/chapters/one.md",
      destination,
    });
    if ("ok" in published) {
      throw new Error(`refused: ${published.reason}`);
    }
    expect(decodeA2aTransferPublishedRef(published.publishedRef)).toEqual({
      workspaceId: workspaceOf.get(HOST_AGENT)!.id,
      path: `${FOLDER}/book/chapters/one.md`,
    });
    expect(fs.readFileSync(path.join(hostRoot(), FOLDER, "book/chapters/one.md"), "utf8")).toBe("chapter one");
    // Never an absolute path: a reference is what crosses into a chat entry.
    expect(published.publishedRef).not.toContain(hostRoot());
  });

  it("writes a jailed chat's set only in its workspace's chat-folder turn, never beside an eviction or a deletion", async () => {
    const sessionKey = await chatOf(JAILED_AGENT);
    const destination = encodeA2aTransferDestination({ sessionKey, setId: SET_ID });
    const jailedRoot = workspaceOf.get(JAILED_AGENT)!.localPath;
    const folder = path.join(jailedRoot, A2A_TRANSFER_INBOX_FOLDER, chatUploadFolderName(sessionKey)!);
    let release!: () => void;
    // An eviction or a deleted chat's folders going, under way in the agent's workspace.
    const held = withChatFoldersOf(jailedRoot, async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    const publishing = publishA2aTransferFile({
      tempPath: partial("a set's file"),
      relativePath: "one.md",
      destination,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(fs.existsSync(path.join(folder, a2aTransferSetTag(SET_ID), "one.md"))).toBe(false);
    release();
    await held;
    const published = await publishing;
    if ("ok" in published) {
      throw new Error(`refused: ${published.reason}`);
    }
    expect(fs.readFileSync(path.join(folder, a2aTransferSetTag(SET_ID), "one.md"), "utf8")).toBe("a set's file");
  });

  it("answers a publish repeated across a crash as done, and refuses to replace a DIFFERENT file", async () => {
    const destination = encodeA2aTransferDestination({ sessionKey: await chatOf(HOST_AGENT), setId: SET_ID });
    const again = { relativePath: "twice/notes.txt", destination };
    const first = await publishA2aTransferFile({ ...again, tempPath: partial("the same bytes") });
    const second = await publishA2aTransferFile({ ...again, tempPath: partial("the same bytes") });
    expect("ok" in first).toBe(false);
    expect(second).toEqual(first);

    expect(await publishA2aTransferFile({ ...again, tempPath: partial("other bytes") })).toEqual({
      ok: false,
      reason: "destination_unavailable",
    });
    expect(fs.readFileSync(path.join(hostRoot(), FOLDER, "twice/notes.txt"), "utf8")).toBe("the same bytes");
  });

  it("never writes through a symlinked folder a peer's path walks into", async () => {
    const destination = encodeA2aTransferDestination({ sessionKey: await chatOf(HOST_AGENT), setId: SET_ID });
    const elsewhere = path.join(env.directory, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.join(hostRoot(), FOLDER), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(hostRoot(), FOLDER, "escape"));
    expect(
      await publishA2aTransferFile({ tempPath: partial("planted"), relativePath: "escape/planted.txt", destination }),
    ).toEqual({ ok: false, reason: "destination_unavailable" });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it("never writes the agent's one-way channel to its owner, at any depth", async () => {
    const destination = encodeA2aTransferDestination({ sessionKey: await chatOf(HOST_AGENT), setId: SET_ID });
    expect(
      await publishA2aTransferFile({
        tempPath: partial("pretend escalation"),
        relativePath: "docs/SUGGESTIONS.md",
        destination,
      }),
    ).toEqual({ ok: false, reason: "destination_unavailable" });
    expect(fs.existsSync(path.join(hostRoot(), FOLDER, "docs/SUGGESTIONS.md"))).toBe(false);
  });

  it("has nowhere to land for a handle it did not write, and for a chat whose agent has no workspace", async () => {
    const tempPath = partial("homeless");
    for (const destination of [
      "/an/absolute/path",
      "not json",
      JSON.stringify({ v: 1, sessionKey: "agent:nobody-at-all:main" }),
    ]) {
      expect(await publishA2aTransferFile({ tempPath, relativePath: "a.txt", destination })).toEqual({
        ok: false,
        reason: "destination_unavailable",
      });
    }
    const unhoused = encodeA2aTransferDestination({
      sessionKey: "agent:transfer-storage-unhoused:main",
      setId: SET_ID,
    });
    expect(await admitA2aTransferStorage(10, unhoused)).toEqual({ ok: false, reason: "destination_unavailable" });
  });

  it("spells the same handle for the same chat and set every time, with no path in it", async () => {
    const sessionKey = await chatOf(HOST_AGENT);
    const handle = encodeA2aTransferDestination({ sessionKey, setId: SET_ID });
    expect(encodeA2aTransferDestination({ sessionKey, setId: SET_ID })).toBe(handle);
    expect(handle).not.toContain(path.sep === "/" ? "/home" : "\\");
    expect(handle).not.toContain(hostRoot());
  });
});

describe("a file that is already there", () => {
  it("is found only by hashing it now: the right bytes match, the right name and length alone do not", async () => {
    const destination = encodeA2aTransferDestination({ sessionKey: await chatOf(HOST_AGENT), setId: SET_ID });
    const bytes = "exactly these";
    const published = await publishA2aTransferFile({
      tempPath: partial(bytes),
      relativePath: "found/it.txt",
      destination,
    });
    const ask = { destination, relativePath: "found/it.txt", length: Buffer.byteLength(bytes) };

    expect(await findExistingA2aTransferFile({ ...ask, sha256: sha256(bytes) })).toEqual(published);
    // Same name, same length, another digest: what a peer would claim to skip a fetch.
    expect(await findExistingA2aTransferFile({ ...ask, sha256: sha256("exactly those") })).toBeNull();
    expect(await findExistingA2aTransferFile({ ...ask, length: 3, sha256: sha256(bytes) })).toBeNull();
    expect(
      await findExistingA2aTransferFile({ ...ask, relativePath: "found/absent.txt", sha256: sha256(bytes) }),
    ).toBeNull();
  });
});

describe("space for a set", () => {
  const roomy = async () => ({ totalBytes: 1e12, freeBytes: 5e11 });
  const full = async () => ({ totalBytes: 1e12, freeBytes: 1e6 });

  it("reserves the whole set's publication space, holds it, and gives all of it back", async () => {
    const destination = encodeA2aTransferDestination({ sessionKey: await chatOf(HOST_AGENT), setId: SET_ID });
    const before = [...deviceKeys()].map(storageOutstandingBytes);
    const reservation = await admitA2aTransferStorage(4_000_000, destination, { statfs: roomy });
    if ("ok" in reservation) {
      throw new Error(`refused: ${reservation.reason}`);
    }
    expect(heldSince(before)).toBe(4_000_000);
    reservation.release();
    reservation.release();
    expect(heldSince(before)).toBe(0);
  });

  it("refuses a set a full disk cannot take, before any byte, holding nothing", async () => {
    const destination = encodeA2aTransferDestination({ sessionKey: await chatOf(HOST_AGENT), setId: SET_ID });
    const before = [...deviceKeys()].map(storageOutstandingBytes);
    expect(await admitA2aTransferStorage(4_000_000, destination, { statfs: full })).toEqual({
      ok: false,
      reason: "storage_refused",
    });
    expect(heldSince(before)).toBe(0);
  });

  it("notices a disk that filled up under a running transfer, without reserving again", async () => {
    const destination = encodeA2aTransferDestination({ sessionKey: await chatOf(HOST_AGENT), setId: SET_ID });
    let free = 5e11;
    let measurements = 0;
    const before = [...deviceKeys()].map(storageOutstandingBytes);
    const reservation = await admitA2aTransferStorage(4_000_000, destination, {
      statfs: async () => {
        measurements += 1;
        return { totalBytes: 1e12, freeBytes: free };
      },
    });
    if ("ok" in reservation) {
      throw new Error(`refused: ${reservation.reason}`);
    }
    const admittedWith = measurements;
    free = 1e6;
    // Every ask measures: how often it is asked is the component's to bound, never this port's.
    expect(await reservation.revalidate({ partialBytes: 1, publishBytes: 4_000_000 })).toEqual({
      ok: false,
      reason: "storage_refused",
    });
    expect(measurements).toBeGreaterThan(admittedWith);
    // A recheck never reserves: what is held is still exactly the one admission.
    expect(heldSince(before)).toBe(4_000_000);
    reservation.release();
    expect(heldSince(before)).toBe(0);
  });
});

describe("the files of a set that really landed", () => {
  // A PURE FUNCTION OVER THE CONTRACT TYPE, and honestly so: producing a failed
  // entry that carries a reference for real needs a peer's manifest with planted
  // keys, which the component now refuses to store at all.
  it("reads a reference only from an entry whose own state is `arrived`", () => {
    const landed = JSON.stringify({ workspaceId: "ws-host", path: `${FOLDER}/notes/readme.txt` });
    const planted = JSON.stringify({ workspaceId: "ws-host", path: "AGENTS.md" });
    expect(
      a2aTransferArrivedRefs({
        files: [
          { index: 0, state: "arrived", bytesDone: 5, publishedRef: landed, outcome: "received" },
          { index: 1, state: "failed", bytesDone: 0, reason: "content_missing", publishedRef: planted },
          { index: 2, state: "pending", bytesDone: 0, publishedRef: planted },
          { index: 3, state: "arrived", bytesDone: 5, publishedRef: "not a reference" },
          { index: 4, state: "arrived", bytesDone: 5 },
        ],
      }),
    ).toEqual([{ workspaceId: "ws-host", path: `${FOLDER}/notes/readme.txt` }]);
  });
});

/** The device the host workspace lives on, as the evaluator keys it, found by asking it rather than guessing. */
function deviceKeys(): Set<string> {
  return new Set([String(fs.statSync(hostRoot()).dev)]);
}

function heldSince(before: number[]): number {
  return [...deviceKeys()].map(storageOutstandingBytes).reduce((sum, held, index) => sum + held - before[index], 0);
}
