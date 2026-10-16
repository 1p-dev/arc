import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import {
  issueLocalRuntimeGatewayCapability,
  LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS,
  revokeLocalRuntimeGatewayCapability,
} from "../../gateway/local-runtime-capability.js";
import { buildAgentRuntimeBaseEnv } from "../../infra/agent-runtime-env.js";
import { prepareAgentExecRuntime } from "../../infra/exec-runtime.js";
import { resolveSessionProjectWorkspace } from "../session-project-workspace.js";
import { CliMirrorInput } from "./registry/tool-schemas.js";

/**
 * cli_mirror — run a CLI command and/or tail a file, mirroring its output into
 * the session live (streamed to the UI via the tool `onUpdate` callback) as it
 * is produced, instead of only returning a single block when the command
 * finishes.
 *
 * Primary use: long-running CLIs whose progress should be visible in the
 * conversation, such as a build, a test run or a coding CLI. An
 * OpenAI-compatible CLI finds the gateway through the OPENAI_BASE_URL and
 * OPENAI_API_KEY the child is given (a short-lived chat-completions capability).
 *
 * The child runs as the current agent's runtime identity. Vault-native
 * installations use a clean allowlisted environment; legacy installations
 * retain their previous environment until their consumers are converted.
 * The UI renders cli_mirror output in the carbon console panel.
 */

type ToolTextResult = {
  content: { type: "text"; text: string }[];
  details?: Record<string, unknown>;
};
type OnUpdate = (partial: ToolTextResult) => void;

const MAX_CHARS = 100_000; // keep the streamed buffer bounded
const EMIT_THROTTLE_MS = 250;

/**
 * Child stdio. stdin is `ignore` (/dev/null), NOT a pipe.
 *
 * Mirrored commands are non-interactive by contract: nothing here ever writes
 * to the child's stdin. Node's default `pipe` would hand the child an stdin
 * that stays open forever, and a CLI that reads stdin to EOF before starting
 * work then blocks until the turn's timeout tears it down. On 2026-08-16 a
 * coding CLI that drains stdin before even validating credentials sat silent
 * for ten minutes on a hello world, and the agent abandoned it as "stuck or
 * unavailable", having produced nothing. With `ignore` the child reads EOF
 * immediately and starts at once (measured: 25,021ms -> 12ms).
 */
export const CLI_MIRROR_STDIO = ["ignore", "pipe", "pipe"] as const;

type CliMirrorContext = {
  agentId?: unknown;
  workspaceDir?: unknown;
  sessionKey?: unknown;
  projectId?: unknown;
};

function optionalContextString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function localGatewayHttpBaseUrl(): string {
  const rawPort = process.env.PLAYER_ONE_GATEWAY_PORT?.trim() || "18789";
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("cli_mirror: the local gateway port is invalid.");
  }
  return `http://127.0.0.1:${port}/v1`;
}

function requiredContextString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`cli_mirror: ${label} is unavailable for this session.`);
  }
  return value.trim();
}

function isWithin(root: string, candidate: string): boolean {
  const relative = nodePath.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${nodePath.sep}`) && relative !== ".." && !nodePath.isAbsolute(relative))
  );
}

/** The workspace a call's cwd and tail paths resolve against, and are confined to. */
type CliMirrorWorkspace = {
  root: string;
  /** Set when the root is the chat's project workspace, so a refusal can name it. */
  projectWorkspaceName?: string;
};

/**
 * The same root every other workspace tool in this chat uses: the session's
 * project workspace when the chat belongs to a project, otherwise the agent's
 * own workspace. workspace_write_file and its siblings pick it this way
 * (workspaces/tools/shared.ts, resolveToolWorkspaceId), and so does exec's
 * default directory (#615).
 *
 * cli_mirror used to resolve against the agent's own workspace alone, so an
 * agent in a project chat could not run a CLI in the project it was working
 * in (2026-10-16 shakedown on mai): a project-relative cwd "did not exist in
 * this workspace", and the project directory's absolute path was refused as
 * outside it. Resolved per call, like the file tools, so a chat moved into a
 * project uses the project from its next call.
 */
function resolveCliMirrorWorkspace(context: CliMirrorContext, sessionKey: string | undefined): CliMirrorWorkspace {
  const project = resolveSessionProjectWorkspace(sessionKey);
  if (project) {
    return { root: nodePath.resolve(project.workspaceDir), projectWorkspaceName: project.workspaceName };
  }
  return { root: nodePath.resolve(requiredContextString(context.workspaceDir, "workspace")) };
}

/** How a refusal names the workspace, by name and never by host path. */
function describeWorkspace(workspace: CliMirrorWorkspace): string {
  return workspace.projectWorkspaceName === undefined
    ? "this workspace"
    : `this chat's project workspace "${workspace.projectWorkspaceName}"`;
}

function resolveWorkspacePath(value: string | undefined, workspace: CliMirrorWorkspace): string {
  const candidate = nodePath.resolve(workspace.root, value || ".");
  if (!isWithin(workspace.root, candidate)) {
    throw new Error(
      workspace.projectWorkspaceName === undefined
        ? "cli_mirror: cwd and tail paths must stay inside the current workspace."
        : `cli_mirror: cwd and tail paths must stay inside the current workspace, which for this chat is its project workspace "${workspace.projectWorkspaceName}".`,
    );
  }
  return candidate;
}

/**
 * Refuse a working directory that is not there, before anything is prepared (#765).
 *
 * Node reports a missing `cwd` as the PROGRAM being missing: spawning
 * `/bin/bash` into a directory that does not exist fails with
 * `spawn /bin/bash ENOENT`, although bash is installed. That is what an agent
 * met on a tenant, and it read as a broken launcher it could do nothing about.
 * Naming the directory is what makes it fixable: create it, or pass one that
 * exists. Nothing is prepared and no capability is issued for a command that
 * cannot start.
 */
function assertWorkingDirectory(cwd: string, workspace: CliMirrorWorkspace): void {
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(cwd).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (isDirectory) {
    return;
  }
  const relative = nodePath.relative(workspace.root, cwd).split(nodePath.sep).join("/");
  if (relative) {
    throw new Error(
      `cli_mirror: the working directory "${relative}" does not exist in ${describeWorkspace(workspace)}, so nothing was run. Create it first, or pass a cwd that exists.`,
    );
  }
  throw new Error(
    workspace.projectWorkspaceName === undefined
      ? "cli_mirror: this agent's workspace directory does not exist on disk, so nothing was run. The workspace needs repairing before a command can start in it."
      : `cli_mirror: ${describeWorkspace(workspace)} does not exist on disk, so nothing was run. The workspace needs repairing before a command can start in it.`,
  );
}

/** Resolve a path that may contain a single `*` segment to the newest match. */
function resolveTailTarget(pattern: string, cwd: string, workspaceRoot: string): string | undefined {
  const abs = nodePath.isAbsolute(pattern) ? pattern : nodePath.join(cwd, pattern);
  if (!isWithin(workspaceRoot, nodePath.resolve(abs))) {
    return undefined;
  }
  if (!abs.includes("*")) {
    if (!fs.existsSync(abs)) {
      return undefined;
    }
    try {
      const resolved = fs.realpathSync(abs);
      return isWithin(fs.realpathSync(workspaceRoot), resolved) ? resolved : undefined;
    } catch {
      return undefined;
    }
  }
  // Expand globs by walking each literal segment and scanning `*` segments.
  let candidates = [nodePath.parse(abs).root || "."];
  for (const seg of abs.split(/[\\/]/).filter(Boolean)) {
    const next: string[] = [];
    for (const base of candidates) {
      if (seg.includes("*")) {
        const re = new RegExp("^" + seg.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
        let entries: string[] = [];
        try {
          entries = fs.readdirSync(base);
        } catch {
          entries = [];
        }
        for (const e of entries) {
          if (re.test(e)) {
            next.push(nodePath.join(base, e));
          }
        }
      } else {
        next.push(nodePath.join(base, seg));
      }
    }
    candidates = next;
  }
  const realWorkspaceRoot = fs.realpathSync(workspaceRoot);
  const existing = candidates.filter((c) => {
    try {
      return fs.existsSync(c) && isWithin(realWorkspaceRoot, fs.realpathSync(c));
    } catch {
      return false;
    }
  });
  if (existing.length === 0) {
    return undefined;
  }
  // Newest by mtime.
  return existing
    .map((c) => ({
      c,
      m: (() => {
        try {
          return fs.statSync(c).mtimeMs;
        } catch {
          return 0;
        }
      })(),
    }))
    .toSorted((a, b) => b.m - a.m)[0].c;
}

/** Poll-tail a file (resolving the glob lazily until it appears). */
function startTail(pattern: string, cwd: string, workspaceRoot: string, append: (s: string) => void): () => void {
  let file: string | undefined;
  let pos = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const poll = () => {
    if (stopped) {
      return;
    }
    if (!file) {
      file = resolveTailTarget(pattern, cwd, workspaceRoot);
      if (file) {
        pos = 0;
      }
    }
    if (file) {
      try {
        const size = fs.statSync(file).size;
        if (size > pos) {
          const fd = fs.openSync(file, "r");
          const len = size - pos;
          const b = Buffer.alloc(len);
          fs.readSync(fd, b, 0, len, pos);
          fs.closeSync(fd);
          pos = size;
          append(b.toString("utf8"));
        } else if (size < pos) {
          pos = size; // file truncated/rotated
        }
      } catch {
        /* file vanished; re-resolve next tick */ file = undefined;
      }
    }
    timer = setTimeout(poll, 300);
  };
  poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export function createCliMirrorTool(context: CliMirrorContext) {
  return {
    name: "cli_mirror",
    label: "CLI Mirror",
    description:
      "Run a workspace CLI command and/or tail a workspace file, mirroring output into this session as it is produced. The workspace is this chat's project workspace when the chat belongs to a project, otherwise this agent's own. The command runs under this agent's isolated runtime identity. Vault-native installations use a clean environment; legacy installations retain their compatibility environment until conversion. Returns captured output and exit code when done.",
    parameters: CliMirrorInput,
    async execute(
      _id: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: OnUpdate,
    ): Promise<ToolTextResult> {
      const command = typeof params.command === "string" ? params.command : "";
      const tailFile = typeof params.tailFile === "string" ? params.tailFile.trim() : "";
      const agentId = requiredContextString(context.agentId, "agent identity");
      const sessionKey = optionalContextString(context.sessionKey);
      const projectId = optionalContextString(context.projectId);
      const workspace = resolveCliMirrorWorkspace(context, sessionKey);
      const workspaceRoot = workspace.root;
      const cwd = resolveWorkspacePath(
        typeof params.cwd === "string" && params.cwd ? params.cwd : undefined,
        workspace,
      );
      const timeoutMs =
        typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? Math.min(params.timeoutMs, 1_800_000) : 600_000;

      if (!command.trim() && !tailFile) {
        return { content: [{ type: "text", text: "cli_mirror: provide `command` and/or `tailFile`." }] };
      }
      if (command.trim()) {
        assertWorkingDirectory(cwd, workspace);
      }

      let buf = "";
      let lastEmit = 0;
      const tail = () => (buf.length > MAX_CHARS ? buf.slice(buf.length - MAX_CHARS) : buf);
      const emit = (force = false) => {
        if (!onUpdate) {
          return;
        }
        const now = Date.now();
        if (!force && now - lastEmit < EMIT_THROTTLE_MS) {
          return;
        }
        lastEmit = now;
        onUpdate({ content: [{ type: "text", text: tail() }], details: { status: "running" } });
      };
      const append = (s: string) => {
        buf += s;
        emit();
      };

      const stopTail = tailFile ? startTail(tailFile, cwd, workspaceRoot, append) : undefined;

      let exitCode = 0;
      if (command.trim()) {
        let gatewayCapabilityId: string | undefined;
        try {
          const runtime = await prepareAgentExecRuntime({
            command,
            workdir: cwd,
            env: buildAgentRuntimeBaseEnv({ sourceEnv: process.env, platform: process.platform }),
            usePty: false,
            shell: { command: "/bin/bash", args: ["-lc"] },
            augmentEnvironment: async ({ env, runtimeIdentity, runtimeUid }) => {
              const issued = issueLocalRuntimeGatewayCapability({
                agentId,
                projectId,
                sessionKey,
                runtimeIdentity,
                runtimeUid,
                ttlMs: Math.min(timeoutMs + 30_000, 15 * 60_000),
                allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
              });
              gatewayCapabilityId = issued.capability.capabilityId;
              const childEnv = { ...env };
              delete childEnv.PLAYER_ONE_GATEWAY_TOKEN;
              delete childEnv.FLOWDOWN_AGENT_GATEWAY_TOKEN;
              return {
                ...childEnv,
                OPENAI_BASE_URL: localGatewayHttpBaseUrl(),
                OPENAI_API_KEY: issued.token,
              };
            },
          });
          exitCode = await new Promise<number>((resolve) => {
            const [program, ...programArgs] = runtime.argv;
            const child = spawn(program, programArgs, {
              cwd,
              env: runtime.env,
              stdio: [...CLI_MIRROR_STDIO],
            });
            const onData = (d: Buffer) => append(d.toString("utf8"));
            child.stdout?.on("data", onData);
            child.stderr?.on("data", onData);
            const killTimer = setTimeout(() => {
              try {
                child.kill("SIGTERM");
              } catch {
                /* ignore */
              }
            }, timeoutMs);
            const onAbort = () => {
              try {
                child.kill("SIGTERM");
              } catch {
                /* ignore */
              }
            };
            signal?.addEventListener("abort", onAbort);
            child.on("error", (err) => {
              // ENOENT names the program even when it is the cwd that is gone (#765).
              const cwdNote =
                (err as NodeJS.ErrnoException).code === "ENOENT" && !fs.existsSync(cwd)
                  ? " (the working directory no longer exists)"
                  : "";
              append(`\n[cli_mirror spawn error] ${String(err)}${cwdNote}\n`);
              clearTimeout(killTimer);
              signal?.removeEventListener("abort", onAbort);
              resolve(1);
            });
            child.on("close", (code) => {
              clearTimeout(killTimer);
              signal?.removeEventListener("abort", onAbort);
              resolve(code ?? 0);
            });
          });
        } finally {
          if (gatewayCapabilityId) {
            revokeLocalRuntimeGatewayCapability(gatewayCapabilityId);
          }
        }
      } else {
        // tail-only: stream until aborted or timeout.
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }

      stopTail?.();
      // Give the tail one last poll-cycle to flush, then final emit.
      await new Promise((r) => setTimeout(r, 320));
      emit(true);

      return {
        content: [{ type: "text", text: tail() || "(no output)" }],
        details: { status: exitCode === 0 ? "completed" : "failed", exitCode },
      };
    },
  };
}
