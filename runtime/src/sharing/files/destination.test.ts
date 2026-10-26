import { describe, expect, it } from "vitest";
import { SHARE_FOLDER, SHARE_INCOMING_FOLDER, memberTag, sendTag, shareTag } from "../paths.js";
import {
  decodeShareFilesDestination,
  decodeShareFilesSourceRef,
  encodeShareFilesDestination,
  encodeShareFilesSourceRef,
  resolveShareFilesLanding,
} from "./destination.js";

const SHARE_ID = "11111111-1111-4111-8111-111111111111";
const SENDER = "22222222-2222-4222-8222-222222222222";
const SEND_ID = "33333333-3333-4333-8333-333333333333";
const SET_ID = "a".repeat(64);
const SHA = "b".repeat(64);
const OWNER_KEY = "owner-key-1";

const share = { localSessionKey: "agent:mai:web:chat-1", ownerKeyId: OWNER_KEY, shareId: SHARE_ID };

const landingDeps = {
  agentIdOf: (sessionKey: string) => sessionKey.split(":")[1] ?? "",
  workspaceIdOf: (agentId: string) => (agentId === "mai" ? "ws-mai" : null),
  mayLand: (agentId: string) => agentId !== "jailed",
};

describe("share-files destination", () => {
  it("a destination round-trips and a handle this module did not write resolves to nothing", () => {
    const handle = encodeShareFilesDestination({
      shareLocalId: SHARE_ID,
      participantId: SENDER,
      sendId: SEND_ID,
      filename: "agreement.md",
      sha256: SHA,
      setId: SET_ID,
    });
    expect(decodeShareFilesDestination(handle)).toMatchObject({ filename: "agreement.md", setId: SET_ID });
    const reordered = `share-files:${JSON.stringify({ shareLocalId: SHARE_ID, v: 1, participantId: SENDER, sendId: SEND_ID, filename: "agreement.md", sha256: SHA, setId: SET_ID })}`;
    expect(decodeShareFilesDestination(reordered)).toBeNull();
    expect(decodeShareFilesDestination(handle.replace("}", ',"path":"../x"}'))).toBeNull();
    expect(decodeShareFilesDestination(handle.replace("agreement.md", "../agreement.md"))).toBeNull();
    expect(decodeShareFilesDestination(`{"v":1}`)).toBeNull();
    expect(
      decodeShareFilesDestination(JSON.stringify({ v: 1, sessionKey: "agent:mai:web:x", setId: SET_ID })),
    ).toBeNull();
  });

  it("a source reference names a 16-hex send tag and nothing else", () => {
    const ref = encodeShareFilesSourceRef("0123456789abcdef");
    expect(decodeShareFilesSourceRef(ref)).toEqual({ sendTag: "0123456789abcdef" });
    expect(decodeShareFilesSourceRef(encodeShareFilesSourceRef("../../etc/passwd"))).toBeNull();
    expect(decodeShareFilesSourceRef('share-files:{"v":1,"sendTag":"0123456789abcdef","path":"x"}')).toBeNull();
    expect(decodeShareFilesSourceRef('{"v":1,"workspaceId":"w","path":"p","actorAgentId":"a"}')).toBeNull();
  });

  it("a set lands in the chat agent's own workspace, never a project's", () => {
    const landing = resolveShareFilesLanding(share, SENDER, SEND_ID, landingDeps);
    expect(landing).toEqual({
      workspaceId: "ws-mai",
      actorAgentId: "mai",
      sessionKey: share.localSessionKey,
      folder: `${SHARE_FOLDER}/${shareTag(OWNER_KEY, SHARE_ID)}/${SHARE_INCOMING_FOLDER}/${memberTag(OWNER_KEY, SHARE_ID, SENDER)}/${sendTag(OWNER_KEY, SHARE_ID, SENDER, SEND_ID)}`,
    });
  });

  it("a jailed agent and a workspace-less agent have no landing", () => {
    expect(
      resolveShareFilesLanding({ ...share, localSessionKey: "agent:jailed:web:x" }, SENDER, SEND_ID, landingDeps),
    ).toBeNull();
    expect(
      resolveShareFilesLanding({ ...share, localSessionKey: "agent:other:web:x" }, SENDER, SEND_ID, landingDeps),
    ).toBeNull();
    expect(resolveShareFilesLanding({ ...share, localSessionKey: null }, SENDER, SEND_ID, landingDeps)).toBeNull();
  });

  it("the landing folder is this side's 16-hex digests, changing with the owner key and either id, never a peer string (finding 4)", () => {
    const folder = (owner: string, sender: string, send: string) =>
      resolveShareFilesLanding({ ...share, ownerKeyId: owner }, sender, send, landingDeps)?.folder ?? "";
    const base = folder(OWNER_KEY, SENDER, SEND_ID);
    const segments = base.split("/");
    expect(segments).toHaveLength(5);
    for (const tag of [segments[1], segments[3], segments[4]]) {
      expect(tag).toMatch(/^[a-f0-9]{16}$/);
    }
    expect(folder("owner-key-2", SENDER, SEND_ID)).not.toBe(base);
    expect(folder(OWNER_KEY, "44444444-4444-4444-8444-444444444444", SEND_ID)).not.toBe(base);
    expect(folder(OWNER_KEY, SENDER, "55555555-5555-4555-8555-555555555555")).not.toBe(base);
    expect(base).not.toContain(SENDER);
    expect(resolveShareFilesLanding(share, "../x", SEND_ID, landingDeps)).toBeNull();
  });
});

describe("removing a seen incoming folder (L9), hostile", () => {
  it("never follows a link out of the workspace, and removes only a folder of the derived shape", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { removeIncomingFolder } = await import("./incoming-cleanup.js");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "share-incoming-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "share-incoming-out-"));
    try {
      const folder = "shared/0123456789abcdef/incoming/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
      fs.mkdirSync(path.join(root, "shared/0123456789abcdef/incoming/aaaaaaaaaaaaaaaa"), { recursive: true });
      fs.writeFileSync(path.join(outside, "keep.md"), "keep");
      fs.symlinkSync(outside, path.join(root, folder));
      expect(await removeIncomingFolder({ workspaceId: "w", incomingPath: `${folder}/keep.md`, root })).toBe(false);
      expect(fs.readFileSync(path.join(outside, "keep.md"), "utf8")).toBe("keep");
      expect(await removeIncomingFolder({ workspaceId: "w", incomingPath: "docs/agreement.md", root })).toBe(false);
      expect(await removeIncomingFolder({ workspaceId: "w", incomingPath: "shared/../../etc/x", root })).toBe(false);
      fs.rmSync(path.join(root, folder));
      fs.mkdirSync(path.join(root, folder));
      fs.writeFileSync(path.join(root, folder, "agreement.md"), "seen");
      expect(await removeIncomingFolder({ workspaceId: "w", incomingPath: `${folder}/agreement.md`, root })).toBe(true);
      expect(fs.existsSync(path.join(root, folder))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
