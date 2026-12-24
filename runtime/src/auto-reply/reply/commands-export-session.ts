import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  SessionEntry as PiSessionEntry,
  SessionHeader,
} from "@earendil-works/pi-coding-agent/core/session-manager";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import {
  resolveDefaultSessionStorePath,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
} from "../../config/sessions/paths.js";
import { getSessionEntry } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { SafeOpenError, writeFileWithinRoot } from "../../infra/fs-safe.js";
import { expandHomePrefix } from "../../infra/home-dir.js";
import { redactRunNoticeEntry } from "../../run-notice/redact.js";
import { refuseTranscriptLink } from "../../sessions/transcript-file.js";
import type { ReplyPayload } from "../types.js";
import { resolveCommandsSystemPromptBundle } from "./commands-system-prompt.js";
import type { HandleCommandsParams } from "./commands-types.js";

// Export HTML templates are bundled with this module
const EXPORT_HTML_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "export-html");

interface SessionData {
  header: SessionHeader | null;
  entries: PiSessionEntry[];
  leafId: string | null;
  systemPrompt?: string;
  tools?: Array<{ name: string; description?: string; parameters?: unknown }>;
}

function loadTemplate(fileName: string): string {
  return fs.readFileSync(path.join(EXPORT_HTML_DIR, fileName), "utf-8");
}

function generateHtml(sessionData: SessionData): string {
  const template = loadTemplate("template.html");
  const templateCss = loadTemplate("template.css");
  const templateJs = loadTemplate("template.js");
  const markedJs = loadTemplate(path.join("vendor", "marked.min.js"));
  const hljsJs = loadTemplate(path.join("vendor", "highlight.min.js"));

  // Use pi-mono dark theme colors (matching their theme/dark.json)
  const themeVars = `
    --cyan: #00d7ff;
    --blue: #5f87ff;
    --green: #b5bd68;
    --red: #cc6666;
    --yellow: #ffff00;
    --gray: #808080;
    --dimGray: #666666;
    --darkGray: #505050;
    --accent: #8abeb7;
    --selectedBg: #3a3a4a;
    --userMsgBg: #343541;
    --toolPendingBg: #282832;
    --toolSuccessBg: #283228;
    --toolErrorBg: #3c2828;
    --customMsgBg: #2d2838;
    --text: #e0e0e0;
    --dim: #666666;
    --muted: #808080;
    --border: #5f87ff;
    --borderAccent: #00d7ff;
    --borderMuted: #505050;
    --success: #b5bd68;
    --error: #cc6666;
    --warning: #ffff00;
    --thinkingText: #808080;
    --userMessageBg: #343541;
    --userMessageText: #e0e0e0;
    --customMessageBg: #2d2838;
    --customMessageText: #e0e0e0;
    --customMessageLabel: #9575cd;
    --toolTitle: #e0e0e0;
    --toolOutput: #808080;
    --mdHeading: #f0c674;
    --mdLink: #81a2be;
    --mdLinkUrl: #666666;
    --mdCode: #8abeb7;
    --mdCodeBlock: #b5bd68;
  `;
  const bodyBg = "#1e1e28";
  const containerBg = "#282832";
  const infoBg = "#343541";

  // Base64 encode session data
  const sessionDataBase64 = Buffer.from(JSON.stringify(sessionData)).toString("base64");

  // Build CSS with theme variables
  const css = templateCss
    .replace("/* {{THEME_VARS}} */", themeVars.trim())
    .replace("/* {{BODY_BG_DECL}} */", `--body-bg: ${bodyBg};`)
    .replace("/* {{CONTAINER_BG_DECL}} */", `--container-bg: ${containerBg};`)
    .replace("/* {{INFO_BG_DECL}} */", `--info-bg: ${infoBg};`);

  return template
    .replace("{{CSS}}", css)
    .replace("{{JS}}", templateJs)
    .replace("{{SESSION_DATA}}", sessionDataBase64)
    .replace("{{MARKED_JS}}", markedJs)
    .replace("{{HIGHLIGHT_JS}}", hljsJs);
}

function parseExportArgs(commandBodyNormalized: string): { outputPath?: string } {
  const normalized = commandBodyNormalized.trim();
  if (normalized === "/export-session" || normalized === "/export") {
    return {};
  }
  const args = normalized.replace(/^\/(export-session|export)\s*/, "").trim();
  // First non-flag argument is the output path
  const outputPath = args.split(/\s+/).find((part) => !part.startsWith("-"));
  return { outputPath };
}

const EXPORT_OUTSIDE_WORKSPACE_REPLY =
  "❌ Export path must stay inside the chat workspace. Use a relative path (for example `/export session.html`) or omit the path.";

function relativePathInsideRoot(root: string, candidate: string): string | null {
  const rel = path.relative(root, candidate);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

function resolveWorkspaceExportRelativePath(workspaceRoot: string, requestedPath: string): string | null {
  if (!requestedPath || requestedPath.includes("\0")) {
    return null;
  }
  if (
    requestedPath.startsWith("~") &&
    requestedPath !== "~" &&
    !requestedPath.startsWith("~/") &&
    !requestedPath.startsWith("~\\")
  ) {
    return null;
  }
  const expanded = expandHomePrefix(requestedPath);
  const candidate = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(workspaceRoot, expanded);
  const directRel = relativePathInsideRoot(workspaceRoot, candidate);
  if (directRel) {
    return directRel;
  }
  if (fs.existsSync(workspaceRoot)) {
    try {
      const workspaceReal = fs.realpathSync(workspaceRoot);
      return relativePathInsideRoot(workspaceReal, candidate);
    } catch {
      return null;
    }
  }
  return null;
}

export async function buildExportSessionReply(params: HandleCommandsParams): Promise<ReplyPayload> {
  const args = parseExportArgs(params.command.commandBodyNormalized);
  const workspaceDirRaw = params.workspaceDir?.trim();
  if (!workspaceDirRaw) {
    return { text: "❌ Cannot export session: no workspace directory is configured." };
  }
  const workspaceRoot = path.resolve(workspaceDirRaw);
  const requestedRelativePath =
    args.outputPath !== undefined ? resolveWorkspaceExportRelativePath(workspaceRoot, args.outputPath) : undefined;
  if (args.outputPath !== undefined && !requestedRelativePath) {
    return { text: EXPORT_OUTSIDE_WORKSPACE_REPLY };
  }

  // 1. Resolve session file
  const sessionEntry = params.sessionEntry;
  if (!sessionEntry?.sessionId) {
    return { text: "❌ No active session found." };
  }

  const storePath = resolveDefaultSessionStorePath(params.agentId);
  const entry: SessionEntry | undefined = getSessionEntry(storePath, params.sessionKey);
  if (!entry?.sessionId) {
    return { text: `❌ Session not found: ${params.sessionKey}` };
  }

  let sessionFile: string;
  try {
    sessionFile = resolveSessionFilePath(
      entry.sessionId,
      entry,
      resolveSessionFilePathOptions({ agentId: params.agentId, storePath }),
    );
  } catch (err) {
    return {
      text: `❌ Failed to resolve session file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!fs.existsSync(sessionFile)) {
    return { text: `❌ Session file not found: ${sessionFile}` };
  }

  refuseTranscriptLink(sessionFile);
  // 2. Load session entries
  const sessionManager = SessionManager.open(sessionFile);
  const entries = sessionManager.getEntries().map(redactRunNoticeEntry);
  const header = sessionManager.getHeader();
  const leafId = sessionManager.getLeafId();

  // 3. Build full system prompt
  const { systemPrompt, tools } = await resolveCommandsSystemPromptBundle(params);

  // 4. Prepare session data
  const sessionData: SessionData = {
    header,
    entries,
    leafId,
    systemPrompt,
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
  };

  // 5. Generate HTML
  const html = generateHtml(sessionData);

  // 6. Determine output path
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const defaultFileName = `player-one-session-${entry.sessionId.slice(0, 8)}-${timestamp}.html`;
  const relativePath = requestedRelativePath ?? resolveWorkspaceExportRelativePath(workspaceRoot, defaultFileName);
  if (!relativePath) {
    return { text: EXPORT_OUTSIDE_WORKSPACE_REPLY };
  }

  // Ensure workspace root exists
  if (!fs.existsSync(workspaceRoot)) {
    fs.mkdirSync(workspaceRoot, { recursive: true });
  }

  // 7. Write file
  try {
    await writeFileWithinRoot({
      rootDir: workspaceRoot,
      relativePath,
      data: html,
      encoding: "utf-8",
      mkdir: true,
    });
  } catch (err) {
    if (err instanceof SafeOpenError) {
      return { text: EXPORT_OUTSIDE_WORKSPACE_REPLY };
    }
    throw err;
  }

  const displayPath = relativePath;

  return {
    text: [
      "✅ Session exported!",
      "",
      `📄 File: ${displayPath}`,
      `📊 Entries: ${entries.length}`,
      `🧠 System prompt: ${systemPrompt.length.toLocaleString()} chars`,
      `🔧 Tools: ${tools.length}`,
    ].join("\n"),
  };
}
