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

// The hook resolves the workspace id via SQLite; pin it instead. Mutable, so a
// test can take the id away and exercise the branch where the hook gives up.
const workspaceIdMocks = vi.hoisted(() => ({
  resolve: vi.fn<(dir: string) => string | null>(),
}));

vi.mock("../../runtime/src/jobs/model/coordination-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/model/coordination-context.js")>()),
  resolveWorkspaceIdForLocalPathSync: workspaceIdMocks.resolve,
}));

vi.mock("../../runtime/src/agents/registry/agent-workspace.js", () => ({
  resolveAgentWorkspaceDirSync: workspaceMocks.resolve,
}));

vi.mock("../../runtime/src/agents/session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/session-project-workspace.js")>()),
  resolveSessionProjectWorkspace: projectWorkspaceMocks.resolve,
}));

import { installAssistantImagesHook } from "../../runtime/src/sessions/assistant-images-hooks.js";
import {
  clearFailures,
  recordToolFailure,
  TOOL_FAILURE_INLINE_HINT,
  TOOL_SUCCESS_AFTER_FAILURE_HINT,
} from "../../runtime/src/agents/memory/turn-failures.js";
import { TOOL_RESULT_NOTE_FIELD } from "../../runtime/src/sessions/tool-result-note.js";
import { resolveGlobalSingleton } from "../../runtime/src/shared/global-singleton.js";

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
  resolveGlobalSingleton(Symbol.for("player-one.sessions.assistant-image-cache"), () => new Map()).clear();
  resolveGlobalSingleton(Symbol.for("player-one.sessions.tool-media-cache"), () => new Map()).clear();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "assistant-images-"));
  stagingDir = path.join(tmp, "staging");
  workspaceDir = path.join(tmp, "workspace");
  destDir = path.join(workspaceDir, "media", "generated");
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.mkdirSync(destDir, { recursive: true });

  workspaceMocks.resolve.mockReset().mockReturnValue(workspaceDir);
  workspaceIdMocks.resolve.mockReset().mockReturnValue("ws-test");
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

  it("does not add a failure wrapper to a completed exit-0 exec whose output contains shell error words", () => {
    const message = {
      role: "toolResult",
      toolName: "exec",
      isError: false,
      content: [{
        type: "text",
        text: "src/example.ts:12: // handles permission denied cleanly",
      }],
      details: { status: "completed", exitCode: 0 },
    };

    expect(write(message)).toBeUndefined();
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

  // The positive half of the two cases above. The save-the-lesson prompts are
  // unconditional: they fire on every non-exploratory failure and once on the
  // first success after one, for every session, with nothing that can switch
  // them off per session. A 2026-09-06 change added such a switch and the
  // operator ruled it out -- suppressing memory is not a platform concern -- so
  // these two hold the restored behaviour rather than leaving it pinned only by
  // the cases that say when it does NOT fire.
  it("notes the save-the-lesson hint beside a genuine tool failure, its own text untouched", () => {
    const message = {
      role: "toolResult",
      toolName: "exec",
      isError: true,
      content: [{ type: "text", text: "EACCES: permission denied, open '/srv/locked.conf'" }],
      details: { status: "error", exitCode: 13 },
    };

    const res = write(message);
    expect(res.message[TOOL_RESULT_NOTE_FIELD]).toBe(TOOL_FAILURE_INLINE_HINT);
    expect(res.message.content).toEqual(message.content);
  });

  it("notes the success hint beside the first success after a failure, then stays quiet", () => {
    // Armed through the ledger, which is the store the hint actually reads.
    // The hook's own `recordToolCallOutcome` call feeds the loop tracker, a
    // different store, so a failed result written through this hook does not by
    // itself arm the success hint.
    recordToolFailure(SESSION, "exec", new Error("EACCES: permission denied, open '/srv/locked.conf'"));

    const ok = () => ({
      role: "toolResult",
      toolName: "exec",
      isError: false,
      content: [{ type: "text", text: "wrote /tmp/out.txt" }],
      details: { status: "completed", exitCode: 0 },
    });

    // Beside the result, never in it: the tool's own bytes stay whole for every reader that parses them.
    const first = write(ok());
    expect(first.message[TOOL_RESULT_NOTE_FIELD]).toBe(TOOL_SUCCESS_AFTER_FAILURE_HINT);
    expect(first.message.content).toEqual(ok().content);

    // Once per failure cluster: the second success carries nothing.
    const second = write(ok());
    expect(second).toBeUndefined();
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

  // ── Shakedown F6 ──────────────────────────────────────────────────────────
  // The finding was "image_generate surfaced no chat-attachments manifest to a
  // delegated media probe", with two candidates left unseparated: the manifest
  // was absent, or it was never reachable. These two pin the writer's side of
  // it, which nothing covered: every case above drives a dashboard session key.

  it("stamps the manifest for a delegated a2a helper the same as for a chat", () => {
    // A teammate-started helper inherits its parent chat's project, so the
    // project workspace resolves and the manifest IS written -- the probe's
    // chat was never the thing missing one. What it could not do is READ it:
    // the manifest is stamped onto the assistant message on its way to disk,
    // after the model produced that message, and a one-turn helper has no later
    // turn to see it in. That is why image_generate now names the file's type
    // and size on the line it returns.
    const projectDir = path.join(path.dirname(workspaceDir), "a2a-project-workspace");
    fs.mkdirSync(path.join(projectDir, "media", "generated"), { recursive: true });
    projectWorkspaceMocks.resolve.mockReturnValue({ workspaceDir: projectDir, workspaceId: "ws-testing" });
    const helper = "agent:researcher:subagent:a2a-634d0864-2a27-438d-975a-2cdf0e2d36ae";
    ctx = { sessionKey: helper, agentId: "researcher" };

    const staged = stageFile("helper-image---ddd.jpg");
    write(toolResultMsg([staged]));
    const res = write(assistantMsg("Generated the lighthouse."));

    expect(projectWorkspaceMocks.resolve).toHaveBeenCalledWith(helper);
    const text = res.message.content[0].text;
    expect(text).toContain('"workspaceId":"ws-testing"');
    expect(text).toContain('"path":"media/generated/helper-image---ddd.jpg"');
    expect(fs.existsSync(path.join(projectDir, "media", "generated", "helper-image---ddd.jpg"))).toBe(true);
  });

  it("leaves the file at its staging path and says so when no workspace id resolves", () => {
    // The other candidate, and the branch image_generate's own result text
    // hedges against: with no workspace id there is no move and no manifest, so
    // the staging path the tool printed is still where the file is.
    workspaceIdMocks.resolve.mockReturnValue(null);
    const staged = stageFile("homeless---eee.jpg");
    write(toolResultMsg([staged]));
    const res = write(assistantMsg("Generated it."));

    expect(res).toBeUndefined();
    expect(fs.existsSync(staged)).toBe(true);
    expect(fs.existsSync(path.join(destDir, "homeless---eee.jpg"))).toBe(false);
    expect(warns.some((w) => w.includes("No workspace id found"))).toBe(true);
  });

  // ── v0.3.190 shakedown, Media lane N1/N3 ──────────────────────────────────

  it("leaves a file the tool already staged where it is, so the returned path survives the turn", () => {
    // image_generate now writes straight into media/generated/ and hands that
    // path back. The hook must recognise the file is home and not move it: the
    // move used to fire on the assistant message CARRYING the caller's next tool
    // call, which is why a path read in the same turn was always ENOENT.
    const alreadyHome = path.join(destDir, "staged-in-place---fff.jpg");
    fs.writeFileSync(alreadyHome, "jpeg-bytes-staged");

    write(toolResultMsg([alreadyHome]));
    const res = write(assistantMsg("Here it is."));

    expect(fs.existsSync(alreadyHome)).toBe(true);
    expect(res.message.content[0].text).toContain('"path":"media/generated/staged-in-place---fff.jpg"');
    // Nothing was relocated, so nothing is warned about.
    expect(warns.some((w) => w.includes("relocating tool media"))).toBe(false);
  });

  it("warns when a staged file is gone before delivery, instead of failing silently (N3)", () => {
    // The shakedown could not find this class of failure in the pod log at all.
    // A relocation that works is ordinary and stays at debug; a file that has
    // vanished between the tool naming it and the reply being written is the
    // case a caller sees as ENOENT, so it says so.
    const staged = path.join(stagingDir, "vanished---ggg.jpg");
    write(toolResultMsg([staged]));
    const res = write(assistantMsg("Here it is."));

    const warned = warns.find((w) => w.includes("Failed to move"));
    expect(warned).toBeDefined();
    expect(warned).toContain(staged);
    // The consequence, not just the errno: this is the line the shakedown
    // needed in the pod log and did not have.
    expect(warned).toContain("ENOENT");
    expect(warned).toContain("not in the manifest");
    // And it is not smuggled into the manifest as if it existed.
    expect(res).toBeUndefined();
  });

  it("pending media survives an earlier stash's expiry window (stale-timer regression)", () => {
    // A timer armed by image N's toolResult can fire between image N+1's caching
    // and its assistant message, deleting the whole session entry. Re-stashing must cancel the previous timer.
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
