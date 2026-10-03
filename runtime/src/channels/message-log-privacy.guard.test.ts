import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Message content never reaches logs, at any level: not the text, captions, transcripts, quoted text,
// attachment names or contact details, and not a search query or brief built from them. Verbose logging
// may show ids, types, sizes, timings and routing metadata only (`formatMessageLogSummary` in
// ./logging.ts is the shared way to say that).
//
// This guard reads the source of the whole runtime (src/ and every extension), finds each log call, and
// fails when one interpolates or carries a message-content value. It is a tripwire for the common shape
// (`preview="${preview}"`, `{ body: msg.body }`, `JSON.stringify(update)`, `query="${query}"`), not a
// proof: content that reaches a log through a helper is caught by each channel's own sentinel test
// instead. A log line that needs to say something about content measures it (`len=`, `queryLen=`).

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Channel plugins are the extensions whose manifest declares a channel, plus the phone channel.
function channelExtensionDirs(): string[] {
  const extensionsRoot = path.join(runtimeRoot, "extensions");
  const dirs: string[] = [path.join(extensionsRoot, "voice-call")];
  for (const entry of fs.readdirSync(extensionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    for (const manifest of ["openclaw.plugin.json", "easy.plugin.json"]) {
      const file = path.join(extensionsRoot, entry.name, manifest);
      if (!fs.existsSync(file)) {
        continue;
      }
      const channels = (JSON.parse(fs.readFileSync(file, "utf8")) as { channels?: unknown }).channels;
      if (Array.isArray(channels) && channels.length > 0) {
        dirs.push(path.join(extensionsRoot, entry.name));
      }
    }
  }
  return [...new Set(dirs)];
}

// The whole runtime: content reached the tenant log from outside the channel code more than once (a
// teammate's replies from src/agents/command on ai.host.example.com, the forge_templates search brief from
// src/agents/forge on mai), so the scan has no notion of a "message path".
const RUNTIME_SOURCE = ["src", "extensions"].map((dir) => path.join(runtimeRoot, dir));

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "test") {
        yield* sourceFiles(full);
      }
      continue;
    }
    // Tests and fixtures hold content on purpose; a CLI prints what the operator asked it to show.
    if (entry.name.endsWith(".ts") && !/\.test\.ts$|\.d\.ts$|test-harness|test-helpers|^cli\.ts$/.test(entry.name)) {
      yield full;
    }
  }
}

// The start of a log call: logVerbose(...), logger.debug?.(...), runtime.log?.(...), console.info(...), log(...).
const LOG_CALL =
  /(?:\blogVerbose(?:Message)?|\blogDebug|\bconsole\.(?:log|info|warn|error|debug)|\b(?:[A-Za-z_$][\w$]*\??\.)*(?:log|logger|runtime|[a-zA-Z]*Log|[a-zA-Z]*Logger)(?:\??\.(?:debug|info|warn|error|trace|log))?)\s*(?:\?\.)?\s*\(/g;
const CONTENT_NAME = String.raw`(?:text|body|Body|caption|preview|previewLine|content|rawBody|bodyText|messageText|rawText|combinedBody|transcript|finalText|quotedContent|userMessage|subject|partial|safeTranscript|safePartial|replyPreview|eventText|commandText|query|queryText|searchQuery|rawQuery|brief|prompt|userPrompt|question|searchText)`;
// `${text || "?"}` and `${query ?? ""}` print the value just the same.
const FALLBACK = String.raw`(?:\s*(?:\|\||\?\?)[^}]*)?`;
// An email address is a contact detail, and the email channel logs at most its domain (`logDomain`,
// `redactAddresses` in extensions/email/src/log-address.ts).
const EMAIL_ADDRESS_NAME = String.raw`(?:address|primary|fromAddress|toAddress|senderAddress)`;
const CONTENT_RULES: Array<{ name: string; pattern: RegExp; appliesTo?: (label: string) => boolean }> = [
  {
    name: "interpolates message content",
    pattern: new RegExp(
      String.raw`\$\{\s*(?:[\w$]+(?:\?\.|\.))*${CONTENT_NAME}(?:\.(?:slice|substring|trim|replace)\([^)]*\))*${FALLBACK}\s*\}`,
    ),
  },
  {
    name: "interpolates an email address",
    pattern: new RegExp(String.raw`\$\{\s*(?:[\w$]+(?:\?\.|\.))*${EMAIL_ADDRESS_NAME}${FALLBACK}\s*\}`),
    appliesTo: (label) => label.split(path.sep).join("/").startsWith("extensions/email/"),
  },
  {
    name: "carries message content in a log field",
    pattern: new RegExp(String.raw`[{,]\s*${CONTENT_NAME}\s*:\s*(?![^,}\n]*\.length)[^,}\n]+`),
  },
  {
    name: "serializes a raw message or update",
    pattern: /JSON\.stringify\(\s*(?:ctx\.update|update|msg|message|event|payload|activity|data|body)\s*[,)]/,
  },
];

function callText(source: string, start: number): string {
  let depth = 0;
  for (let i = source.indexOf("(", start); i < source.length && i >= 0; i++) {
    if (source[i] === "(") {
      depth++;
    } else if (source[i] === ")" && --depth === 0) {
      return source.slice(start, i + 1);
    }
  }
  return source.slice(start, start + 400);
}

function findContentLogCalls(sources: Array<{ label: string; source: string }>): string[] {
  const findings: string[] = [];
  for (const { label, source } of sources) {
    for (const match of source.matchAll(LOG_CALL)) {
      const call = callText(source, match.index);
      // The shared summary measures the body it is given and never prints it.
      if (call.includes("formatMessageLogSummary(")) {
        continue;
      }
      const rule = CONTENT_RULES.find(
        (candidate) => (candidate.appliesTo?.(label) ?? true) && candidate.pattern.test(call),
      );
      if (rule) {
        const line = source.slice(0, match.index).split("\n").length;
        findings.push(`${label}:${line} ${rule.name}: ${call.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }
  }
  return findings;
}

describe("message content stays out of the runtime's logs", () => {
  it("covers every channel plugin and the core message path", () => {
    const names = channelExtensionDirs().map((dir) => path.basename(dir));
    for (const expected of ["telegram", "whatsapp", "signal", "slack", "discord", "line", "matrix", "email"]) {
      expect(names).toContain(expected);
    }
    const scanned = new Set(RUNTIME_SOURCE.flatMap((dir) => [...sourceFiles(dir)]).map((file) => path.dirname(file)));
    const reached = (dir: string) => [...scanned].some((scannedDir) => scannedDir.startsWith(dir));
    for (const dir of [
      ...channelExtensionDirs(),
      ...["src/auto-reply", "src/agents/command", "src/agents/forge"].map((d) => path.join(runtimeRoot, d)),
    ]) {
      expect(reached(dir), dir).toBe(true);
    }
  });

  it("finds no log call that carries message content", () => {
    const files = RUNTIME_SOURCE.flatMap((dir) => [...sourceFiles(dir)]);
    expect(files.length).toBeGreaterThan(3000);
    const sources = files.map((file) => ({
      label: path.relative(runtimeRoot, file),
      source: fs.readFileSync(file, "utf8"),
    }));
    expect(findContentLogCalls(sources)).toEqual([]);
  });

  it("trips on the shapes it exists to catch, and passes the safe ones", () => {
    const source = [
      'logVerbose(`slack inbound: from=${from} preview="${preview}"`);',
      "params.logVerbose?.(`echo: ${text.substring(0, 50)}`);",
      'inboundLogger.info({ from, body: enriched.body }, "inbound message");',
      "rawUpdateLogger.debug(`telegram update: ${JSON.stringify(update)}`);",
      'console.log(`[forge-templates] query="${query}" returned=${results.length}`);',
      'logger.info(`search brief=${params.brief ?? ""}`);',
      'logVerbose(formatMessageLogSummary("slack inbound", { body }));',
      "logVerbose(`slack inbound: len=${text.length}`);",
      "console.log(`[forge-templates] queryLen=${query.length} returned=${results.length}`);",
    ].join("\n");
    const lines = findContentLogCalls([{ label: "fixture", source }]).map((finding) => finding.split(" ")[0]);
    expect(lines).toEqual(["fixture:1", "fixture:2", "fixture:3", "fixture:4", "fixture:5", "fixture:6"]);
  });

  it("holds the email channel to the domain of an address", () => {
    const source = [
      'console.log(`[email-channel] auth account=${id} from=${senders.primary || "?"}`);',
      "console.log(`[email-channel] dispatched from=${outcome.message.from.address}`);",
      "console.log(`[email-channel] auth account=${id} fromDomain=${logDomain(senders.primary)}`);",
    ].join("\n");
    const email = path.join("extensions", "email", "src", "fixture.ts");
    const lines = findContentLogCalls([{ label: email, source }]).map((finding) => finding.split(" ")[0]);
    expect(lines).toEqual([`${email}:1`, `${email}:2`]);
    // Elsewhere an address-shaped name is routing metadata (an IP, a chat id) and stays allowed.
    expect(findContentLogCalls([{ label: "src/fixture.ts", source }])).toEqual([]);
  });
});
