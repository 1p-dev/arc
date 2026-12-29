import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deleteChats, importChats } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { createAgentAvatarHttpHandler } from "../gateway/player-one-http/routes.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { patchUiPrefs } from "../ui-prefs/store.js";
import { listSidebarChats } from "./store.js";

/** A chat's picture where the rest of the runtime meets it: the list, the avatar route and a chat's deletion. */
const CHAT = "agent:main:aa:chat";
const FILED = "agent:main:aa:filed";
const NAME = "a".repeat(48);
const AT = "2026-11-01T12:00:00.000Z";
let root = "";

const file = () => path.join(root, "chat-pictures", `${NAME}.webp`);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-picture-wiring-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(root, "1p.json"));
  clearConfigCache();
  setPlayerOneDbPathForTests(":memory:");
  importChats(
    [CHAT, FILED].map((sessionKey) => ({
      sessionKey,
      sessionId: "s1",
      agentId: "main",
      messageCount: 2,
      createdAt: AT,
      updatedAt: AT,
    })),
  );
  const wear = getPlayerOneDb().prepare(
    "UPDATE session_index SET avatarKind = ?, avatarValue = ? WHERE sessionKey = ?",
  );
  wear.run("image", NAME, CHAT);
  wear.run("icon", "lucide:flask", FILED);
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"), Buffer.alloc(16)]));
});

afterEach(() => {
  vi.useRealTimers();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  clearConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

it("is on the list's rows, on the page and on a folder's page", () => {
  patchUiPrefs({
    [`chatFolders:${DEFAULT_PROJECT_ID}`]: { folders: [{ id: "work", name: "Work" }], assign: { [FILED]: "work" } },
  });
  const page = listSidebarChats({
    projectId: DEFAULT_PROJECT_ID,
    folder: null,
    prefetchFolders: [{ projectId: DEFAULT_PROJECT_ID, folderId: "work" }],
  });
  expect(page.sessions).toMatchObject([{ sessionKey: CHAT, avatarKind: "image", avatarValue: NAME }]);
  expect(page.folderPages?.[0].sessions).toMatchObject([
    { sessionKey: FILED, avatarKind: "icon", avatarValue: "lucide:flask" },
  ]);
});

it("is served by the avatar route, before the shape of an agent's id", async () => {
  const answer = { status: 0, type: "" };
  const res = {
    writeHead: (status: number, headers: Record<string, string>) =>
      Object.assign(answer, { status, type: headers["Content-Type"] }),
    end: () => undefined,
  } as unknown as ServerResponse;
  const handler = createAgentAvatarHttpHandler({ stateDir: root, logger: { warn: () => {} } });
  await handler({ url: `/__avatars__/chats/${NAME}.webp`, method: "GET", headers: {} } as IncomingMessage, res);
  expect(answer).toEqual({ status: 200, type: "image/webp" });
});

it("loses its image once its chat is deleted for good", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  deleteChats([CHAT]);
  expect(fs.existsSync(file())).toBe(true);
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  await vi.waitFor(() => expect(fs.existsSync(file())).toBe(false));
});
