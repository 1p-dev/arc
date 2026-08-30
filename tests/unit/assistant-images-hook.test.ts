import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workspaceMocks = vi.hoisted(() => ({
  resolve: vi.fn(),
}));

// The session's project workspace resolver (#598). Defaults to null so a
// session with no project keeps the agent-workspace behaviour; one test pins
// it to a project workspace to prove media lands there instead.
const projectWorkspaceMocks = vi.hoisted(() => ({
  resolve: vi.fn<(sessionKey: string) => { workspaceDir: string; workspaceId: string } | null>(),
}));

// The hook resolves the workspace id via SQLite; pin it to a constant instead.
vi.mock("../../easyclaw/src/jobs/model/coordination-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/jobs/model/coordination-context.js")>()),
  resolveWorkspaceIdForLocalPathSync: () => "ws-test",
}));

vi.mock("../../easyclaw/src/agents/registry/agent-workspace.js", () => ({
  resolveAgentWorkspaceDirSync: workspaceMocks.resolve,
}));

vi.mock("../../easyclaw/src/agents/session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/session-project-workspace.js")>()),
  resolveSessionProjectWorkspace: projectWorkspaceMocks.resolve,
}));

import { installAssistantImagesHook } from "../../easyclaw/src/sessions/assistant-images-hooks.js";
import { clearFailures } from "../../easyclaw/src/agents/memory/turn-failures.js";
import { resolveGlobalSingleton } from "../../easyclaw/src/shared/global-singleton.js";

type Handler = (event: any, ctx: any) => any;

const SESSION = "agent:main:aa:test-session";

let handlers: Record<string, Handler>;
let warns: string[];
let stagingDir: string;
let workspaceDir: string;
let destDir: string;
let ctx: any;

const toolResultMsg = (mediaPaths: string[]) => ({
  role: "toolResult",
  toolName: "image_generate",
  isError: false,
  content: [{ type: "text", text: "Generated 1 image" }],
  details: { media: { mediaUrls: mediaPaths } },
});

const assistantMsg = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
});

const stageFile = (name: string): string => {
  const p = path.join(stagingDir, name);
  fs.writeFileSync(p, `jpeg-bytes-${name}`);
  return p;
};

const deadManifest = (file: string) =>
  `<chat-attachments>[{"workspaceId":"ws-test","path":"media/generated/${file}","fileName":"${file}","mimeType":"image/jpeg","size":278581}]</chat-attachments>`;

beforeEach(() => {
  vi.useFakeTimers();
  clearFailures(SESSION);
  // The caches are process-wide slots (one map across both module graphs); empty them between tests.
  resolveGlobalSingleton(Symbol.for("easy.sessions.assistant-image-cache"), () => new Map()).clear();
  resolveGlobalSingleton(Symbol.for("easy.sessions.tool-media-cache"), () => new Map()).clear();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "assistant-images-"));
  stagingDir = path.join(tmp, "staging");
  workspaceDir = path.join(tmp, "workspace");
  destDir = path.join(workspaceDir, "media", "generated");
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.mkdirSync(destDir, { recursive: true });

  workspaceMocks.resolve.mockReset().mockReturnValue(workspaceDir);
  projectWorkspaceMocks.resolve.mockReset().mockReturnValue(null);

  handlers = {};
  warns = [];
  installAssistantImagesHook({
    logger: {
      info: vi.fn(),
      warn: (m: string) => {
        warns.push(m);
      },
    },
    on: (event: string, fn: Handler) => {
      handlers[event] = fn;
    },
  } as any);

  ctx = {
    sessionKey: SESSION,
    agentId: "main",
  };
});

afterEach(() => {
  vi.useRealTimers();
});

const write = (message: any) => handlers.before_message_write({ message }, ctx);

describe("installing twice in one process (a real boot registers more than once)", () => {
  it("never throws, and media stashed through the first installation is delivered by the second", () => {
    const second: Record<string, Handler> = {};
    expect(() =>
      installAssistantImagesHook({
        logger: { info: vi.fn(), warn: vi.fn() },
        on: (event: string, fn: Handler) => {
          second[event] = fn;
        },
      } as any),
    ).not.toThrow();
    const media = stageFile("twice.jpg");
    // Stashed by the FIRST installation's before_message_write ...
    handlers.before_message_write({ message: toolResultMsg([media]) }, ctx);
    // ... delivered by the SECOND's: one cache per process, not per installation.
    const result = second.before_message_write({ message: assistantMsg("Here it is") }, ctx);
    expect(result?.message?.content?.[0]?.text).toContain("<chat-attachments>");
    expect(fs.existsSync(path.join(destDir, "twice.jpg"))).toBe(true);
  });
});

describe("assistant-images before_message_write", () => {
  it("does not add a failure wrapper to skill content containing shell error examples", () => {
    const message = {
      role: "toolResult",
      toolName: "skills_load",
      isError: false,
      content: [{
        type: "text",
        text: "# Skill: windows-help\n\nTroubleshooting: Permission denied means SSH is reachable.",
      }],
      details: "# Skill: windows-help\n\nTroubleshooting: Permission denied means SSH is reachable.",
    };

    expect(write(message)).toBeUndefined();
    expect(message.content[0].text).not.toContain("The tool call below failed");
  });

  it("does not add a save-the-lesson wrapper to an ordinary SSH timeout", () => {
    const message = {
      role: "toolResult",
      toolName: "exec",
      isError: false,
      content: [{
        type: "text",
        text: "Connection timed out during banner exchange\n\n(Command exited with code 255)",
      }],
      details: { status: "completed", exitCode: 255 },
    };

    expect(write(message)).toBeUndefined();
    expect(message.content[0].text).not.toContain("Read the `agent-memory` skill");
  });

  it("moves tool media into the workspace and stamps a verified manifest", () => {
    const staged = stageFile("image-1---aaa.jpg");
    write(toolResultMsg([staged]));

    const res = write(assistantMsg("Here's your image."));
    const text = res.message.content[0].text;
    expect(text).toContain('"path":"media/generated/image-1---aaa.jpg"');
    expect(fs.existsSync(path.join(destDir, "image-1---aaa.jpg"))).toBe(true);
    expect(fs.existsSync(staged)).toBe(false); // moved, not copied
    expect(workspaceMocks.resolve).toHaveBeenCalledWith(
      "main",
      expect.objectContaining({ runtimeWorkspaceDir: undefined }),
    );
  });

  it("writes generated media into the session's project workspace, not the agent workspace (#598)", () => {
    const projectDir = path.join(path.dirname(workspaceDir), "project-workspace");
    const projectDest = path.join(projectDir, "media", "generated");
    fs.mkdirSync(projectDest, { recursive: true });
    projectWorkspaceMocks.resolve.mockReturnValue({
      workspaceDir: projectDir,
      workspaceId: "ws-project",
    });

    const staged = stageFile("proj-image---ccc.jpg");
    write(toolResultMsg([staged]));
    const res = write(assistantMsg("Here's your image."));
    const text = res.message.content[0].text;

    // The file lands in the session's project workspace, and the manifest names it.
    expect(projectWorkspaceMocks.resolve).toHaveBeenCalledWith(SESSION);
    expect(fs.existsSync(path.join(projectDest, "proj-image---ccc.jpg"))).toBe(true);
    expect(text).toContain('"workspaceId":"ws-project"');
    expect(text).toContain('"path":"media/generated/proj-image---ccc.jpg"');
    // ...and never leaks into the agent (main) workspace, which was #598.
    expect(fs.existsSync(path.join(destDir, "proj-image---ccc.jpg"))).toBe(false);
  });

  it("pending media survives an earlier stash's expiry window (stale-timer regression)", () => {
    // The 2026-07-10 mai incident: a timer armed by image N's toolResult fired
    // between image N+1's caching and its assistant message, deleting the whole
    // session entry. Re-stashing must cancel the previous timer.
    const stagedA = stageFile("image-1---aaa.jpg");
    write(toolResultMsg([stagedA]));

    vi.advanceTimersByTime(4 * 60_000); // inside A's TTL
    const stagedB = stageFile("image-2---bbb.jpg");
    write(toolResultMsg([stagedB]));

    vi.advanceTimersByTime(2 * 60_000); // now past A's original expiry
    const res = write(assistantMsg("Both images done."));
    const text = res.message.content[0].text;
    expect(text).toContain("image-1---aaa.jpg");
    expect(text).toContain("image-2---bbb.jpg");
    expect(warns).toEqual([]);
  });

  it("warns when pending media expires undelivered", () => {
    const staged = stageFile("image-1---ccc.jpg");
    write(toolResultMsg([staged]));

    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(warns.some((w) => w.includes("expired undelivered") && w.includes("image-1---ccc.jpg"))).toBe(
      true,
    );
    // Nothing left to deliver: a later assistant message is untouched.
    expect(write(assistantMsg("hello"))).toBeUndefined();
  });

  it("strips a model-parroted manifest whose file does not exist", () => {
    const res = write(assistantMsg(`Here it is.\n${deadManifest("image-1---ghost.jpg")}`));
    const text = res.message.content[0].text;
    expect(text).toBe("Here it is.");
  });

  it("keeps a manifest whose files exist on disk (dual-eval second pass)", () => {
    fs.writeFileSync(path.join(destDir, "real.jpg"), "bytes");
    const msg = assistantMsg(`Done.\n${deadManifest("real.jpg")}`);
    expect(write(msg)).toBeUndefined(); // no mutation — manifest survives
  });

  it("still strips a dead manifest when the pending move fails", () => {
    // Staged path never written to disk: the move throws, nothing is stamped,
    // but the parroted manifest must not reach the UI either.
    write(toolResultMsg([path.join(stagingDir, "image-1---missing.jpg")]));

    const res = write(assistantMsg(`Here you go.\n${deadManifest("image-1---fake.jpg")}`));
    const text = res.message.content[0].text;
    expect(text).toBe("Here you go.");
    expect(text).not.toContain("chat-attachments");
    expect(warns.some((w) => w.includes("Failed to move"))).toBe(true);
  });
});
