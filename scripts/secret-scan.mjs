#!/usr/bin/env node
// Smart secret / PII scanner. No external dependencies.
//
// Scans STAGED added lines (git diff --cached) for likely secrets, access keys,
// private keys, credentialed URLs and email addresses, and blocks the commit if
// it finds any. Because it only looks at the lines you are adding, the existing
// codebase never triggers it, so there is no baseline file to maintain.
//
// --range does the same for the lines ADDED by each commit in a range: how to
// audit a span of history by hand, and what CI runs on every pull request
// (.github/workflows/guard-checks.yml, with --hide-values).
// Each commit is read on its own, so a secret added in one commit and removed in
// the next is still found: it is in the history either way. A merge commit is
// read as its remerge diff, so only the lines its conflict resolution (or any
// change beyond the automatic merge) adds are scanned; a clean merge adds none.
// Renames are disabled (--no-renames), and diffs read empty-tree attributes with
// textconv disabled.
//
// Whitelisting (four layers, see .secret-scan.json):
//   1. allowFiles      glob paths that are never scanned
//   2. allowedEmails / allowedEmailDomains
//   3. allowPatterns / allowStrings / allowFingerprints
//   4. inline pragma   add `secret-scan-ok` (any finding) or `pii-ok` (emails
//                      only) to the offending line
//
// Usage:
//   node scripts/secret-scan.mjs                     scan staged changes (hook default)
//   node scripts/secret-scan.mjs --range <a>..<b>    scan the lines each commit in a range adds
//   node scripts/secret-scan.mjs --all               audit every tracked file
//   add --config <path> to read the allowlist from that file, not .secret-scan.json
//   add --hide-values to report only commit, file:line, rule and fingerprint
//   (no masked fragment), for logs that anyone can read
//   node scripts/secret-scan.mjs --help

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const argv = process.argv.slice(2);
const args = new Set(argv);
if (args.has("--help") || args.has("-h")) {
  console.log(
    "secret-scan: block commits that contain secrets, keys or emails.\n" +
      "  --all             audit every tracked file instead of staged changes\n" +
      "  --range <a>..<b>  scan the lines each commit in a git range adds (CI)\n" +
      "  --config <path>   read the allowlist from <path> instead of .secret-scan.json\n" +
      "  --hide-values        report file, rule and fingerprint only, no masked fragment\n" +
      "  --no-inline-pragmas  ignore inline secret-scan-ok and pii-ok pragmas\n" +
      "  bypass: SECRET_SCAN_DISABLE=1 git commit ...  (or git commit --no-verify)",
  );
  process.exit(0);
}
// `--range <spec>` or `--range=<spec>`. A range that git cannot read is an
// error, never an empty scan: CI must not pass a push it did not look at.
const rangeAt = argv.findIndex((arg) => arg === "--range" || arg.startsWith("--range="));
const range =
  rangeAt === -1 ? null : argv[rangeAt].startsWith("--range=") ? argv[rangeAt].slice(8) : (argv[rangeAt + 1] ?? "");
if (range !== null && (!range || range.startsWith("-"))) {
  console.error("secret-scan: --range needs a git range, e.g. --range origin/main..HEAD");
  process.exit(2);
}

function git(a) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...a], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

// `--config <path>` or `--config=<path>`: CI reads the allowlist from the pull
// request's base, so a pull request cannot allow its own findings. A named
// file that is missing is an error, never a silent fall back to defaults.
const configAt = argv.findIndex((arg) => arg === "--config" || arg.startsWith("--config="));
const configArg =
  configAt === -1 ? null : argv[configAt].startsWith("--config=") ? argv[configAt].slice(9) : (argv[configAt + 1] ?? "");
if (configArg !== null && (!configArg || configArg.startsWith("-"))) {
  console.error("secret-scan: --config needs a path to a JSON allowlist file");
  process.exit(2);
}

// Public CI logs are readable by anyone: there even a masked fragment of a found
// value is withheld, and the finding is named by file, rule and fingerprint.
const hideValues = args.has("--hide-values");
const noInlinePragmas = args.has("--no-inline-pragmas");

const ROOT = git(["rev-parse", "--show-toplevel"]).trim();

// ---------------------------------------------------------------------------
// config / allowlist
// ---------------------------------------------------------------------------
const DEFAULTS = {
  allowFiles: [],
  allowedEmails: [],
  allowedEmailDomains: ["example.com", "example.org", "example.net", "example.test"],
  allowPatterns: [],
  allowStrings: [],
  allowFingerprints: [],
  entropyThreshold: 3.0,
  minSecretLength: 12,
  scanEmails: true,
};

let config = { ...DEFAULTS };
const CONFIG_PATH = configArg !== null ? path.resolve(configArg) : path.join(ROOT, ".secret-scan.json");
if (configArg !== null && !existsSync(CONFIG_PATH)) {
  console.error(`secret-scan: config file not found: ${CONFIG_PATH}`);
  process.exit(2);
}
if (existsSync(CONFIG_PATH)) {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
    config = { ...DEFAULTS, ...parsed };
  } catch (err) {
    console.error(`secret-scan: could not parse ${path.basename(CONFIG_PATH)} (${err.message})`);
    process.exit(2);
  }
}

const allowedEmails = new Set(config.allowedEmails.map((e) => e.toLowerCase()));
const allowedDomains = config.allowedEmailDomains.map((d) => d.toLowerCase());
const allowStrings = new Set(config.allowStrings);
const allowFingerprints = new Set(config.allowFingerprints);
const allowPatterns = config.allowPatterns.map((p) => new RegExp(p));

function globToRe(g) {
  const re = g
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, " DSS ")
    .replace(/\*\*/g, " DS ")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/ DSS /g, "(?:.*/)?")
    .replace(/ DS /g, ".*");
  return new RegExp("^" + re + "$");
}
const DEFAULT_SKIP = [
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/*.lock",
  "**/*.min.js",
  "**/*.map",
  "**/*.snap",
  ".secret-scan.json",
];
const skipGlobs = [...DEFAULT_SKIP, ...config.allowFiles].map(globToRe);
const fileIsAllowed = (rel) => skipGlobs.some((re) => re.test(rel));

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function shannonEntropy(s) {
  if (!s) return 0;
  const freq = Object.create(null);
  for (const ch of s) freq[ch] = (freq[ch] || 0) + 1;
  let e = 0;
  for (const k in freq) {
    const p = freq[k] / s.length;
    e -= p * Math.log2(p);
  }
  return e;
}

function mask(s) {
  if (s.length <= 8) return s[0] + "*".repeat(Math.max(1, s.length - 1));
  return s.slice(0, 4) + "…" + "****" + s.slice(-2);
}
function maskEmail(e) {
  const [local, domain] = e.split("@");
  return (local[0] || "") + "***@" + domain;
}
function fingerprint(rel, ruleId, secret) {
  return createHash("sha1").update(`${rel}:${ruleId}:${secret}`).digest("hex").slice(0, 12);
}

const PLACEHOLDERS = new Set([
  "changeme", "change_me", "password", "passwd", "secret", "token", "apikey",
  "api_key", "example", "example_key", "your_key", "yourkey", "your-api-key",
  "xxx", "xxxx", "redacted", "placeholder", "none", "null", "undefined",
  "true", "false", "test", "dummy", "sample", "foobar", "123456",
]);
function looksLikePlaceholder(v) {
  const lv = v.toLowerCase();
  if (PLACEHOLDERS.has(lv)) return true;
  if (/^\$\{?[a-z0-9_.]+\}?$/i.test(v)) return true; // $VAR / ${VAR}
  if (/^process\.env\./.test(v)) return true;
  if (/^<.*>$/.test(v)) return true; // <your-key>
  if (/^\{\{.*\}\}$/.test(v)) return true; // {{var}}
  if (/^[xX*.\-_]+$/.test(v)) return true; // xxxx / **** / ----
  if (/(your|example|placeholder|redacted|dummy|sample|changeme|xxxx)/i.test(v)) return true;
  if (/^[./@~]/.test(v) && shannonEntropy(v) < 3.5) return true; // ./path, @scope
  return false;
}

// Unquoted values in TypeScript/JS are often type annotations or identifier
// references (`credential: AuthProfileCredential):`, `token: MANAGEMENT_KEY,`),
// whereas real unquoted secrets in .env/config files do not end in code
// delimiters or match bare SCREAMING_CASE / PascalCase identifiers.
function looksLikeBareCodeToken(v) {
  // Only identifier-shaped values, never ones carrying digits or base64/hex
  // characters: a real unquoted key in an object literal or shell export
  // also ends in a delimiter, so the delimiter alone proves nothing.
  const core = v.replace(/[),;}:?([{]+$/, "");
  if (!/^[A-Za-z_$][A-Za-z_$.<>|()[\]]*$/.test(core)) {
    return false;
  }
  if (core !== v) {
    return true; // identifier or type followed by a code delimiter
  }
  if (/^[A-Z]+(?:_[A-Z]+)+$/.test(v)) {
    return true; // SCREAMING_CASE
  }
  if (/^(?:[A-Z]+(?=[A-Z][a-z])|[A-Z][a-z]+)+(?:[A-Z]{2,})?(?:\[\])?$/.test(v)) {
    return true; // PascalCase
  }
  return false;
}

const CODE_OR_BUNDLE_EXT_RE = /\.(?:[cm]?js|ts|json)$/i;
const LONG_LINE_TRIM_THRESHOLD = 500;

function shouldTrimUnquotedCodeCandidate(ctx) {
  if (!ctx) return false;
  return ctx.text.length > LONG_LINE_TRIM_THRESHOLD || CODE_OR_BUNDLE_EXT_RE.test(ctx.rel);
}

// In minified JS/JSON, unquoted expressions have no spaces after commas,
// braces, or parens (`password:!0,range:!0`, `tokens=a.b(c),d=e`). Only run
// this in JS/TS/JSON files or on long lines (>500 chars), leaving `.env`,
// `.yaml`, `.ini`, `.sh` and other config values whole, and even in code only
// cut where real JS syntax follows so passwords with `,`, `;`, `(`, `}`, `!`
// stay intact and are caught.
function trimUnquotedSecretCandidate(raw) {
  if (
    /^![01](?:[,;}\])]|$)/.test(raw) ||
    /^\{[A-Za-z_$][\w$.]*:/.test(raw) ||
    /^function\(/.test(raw) ||
    /^\([A-Za-z_$,]*\)=>/.test(raw)
  ) {
    return { forCodeCheck: "", value: "" };
  }
  // Stop before minified JS expression continuations:
  // - `,` or `;` followed by an identifier and a real code token (`:`, `=`, `(`, `?`, `&&`, `||`)
  // - `}` followed by another closing delimiter, ternary `:`, or destructuring `=` (`}}`, `})`, `},`, `};`, `}:`, `}=`)
  const codeSep = raw.search(/[,;](?=[A-Za-z_$][\w$.]*(?:[:=(?]|&&|\|\|))|\}(?=[}),;:=])/);
  const sliced = codeSep === -1 ? raw : raw.slice(0, codeSep);
  const forCodeCheck = codeSep === -1 ? raw : raw.slice(0, codeSep + 1);
  // Dotted method calls (`a.lineTokens.getResult(...)`) or zero-arg calls (`getAccessToken()`):
  // keep the callee plus `(` for `looksLikeBareCodeToken`, never touching passwords like `Summer(9xQ...)`.
  const callMatch = /^(?:[A-Za-z_$][\w$]*\.[A-Za-z_$.]+(?=\()|[A-Za-z_$]+(?=\(\)))/.exec(sliced);
  if (callMatch) {
    return { forCodeCheck: `${callMatch[0]}(`, value: callMatch[0] };
  }
  return { forCodeCheck, value: sliced };
}

const NON_TLD = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "css", "scss", "less",
  "js", "ts", "tsx", "jsx", "mjs", "cjs", "json", "md", "html", "xml", "yml",
  "yaml", "lock", "map", "go", "py", "rs", "sh", "txt", "csv", "sql",
]);
function emailAllowed(email) {
  const lower = email.toLowerCase();
  if (allowedEmails.has(lower)) return true;
  const domain = lower.split("@")[1] || "";
  const tld = domain.split(".").pop();
  if (NON_TLD.has(tld)) return true; // e.g. logo@2x.png
  return allowedDomains.some((d) => domain === d || domain.endsWith("." + d));
}

// ---------------------------------------------------------------------------
// rules
// ---------------------------------------------------------------------------
// Each rule: { id, label, re (global), group?, validate?(value, match) }
const RULES = [
  { id: "aws-access-key", label: "AWS access key id", re: /\bA(?:KIA|SIA)[0-9A-Z]{16}\b/g },
  // Heuristic: long-term Bedrock API keys start ABSK per third-party write-ups.
  { id: "aws-bedrock-api-key", label: "Amazon Bedrock API key", re: /\bABSK[A-Za-z0-9+/]{32,}={0,2}/g },
  { id: "gcp-api-key", label: "Google API key", re: /\bAIza[0-9A-Za-z_\-]{35}\b/g },
  { id: "github-token", label: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{36,}\b/g },
  { id: "github-pat", label: "GitHub fine-grained PAT", re: /\bgithub_pat_[0-9A-Za-z_]{22,}\b/g },
  { id: "slack-token", label: "Slack token", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { id: "slack-webhook", label: "Slack webhook", re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9\/]+/g },
  { id: "stripe-key", label: "Stripe key", re: /\b(?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{16,}\b/g },
  { id: "anthropic-key", label: "Anthropic API key", re: /\bsk-ant-[0-9A-Za-z_\-]{20,}\b/g },
  { id: "openai-key", label: "OpenAI API key", re: /(?<![A-Za-z0-9_-])sk-(?!ant-)(?:proj-)?[0-9A-Za-z_-]{20,}\b/g },
  { id: "npm-token", label: "npm token", re: /\bnpm_[0-9A-Za-z]{36}\b/g },
  { id: "sendgrid-key", label: "SendGrid key", re: /\bSG\.[0-9A-Za-z_\-]{22}\.[0-9A-Za-z_\-]{43}\b/g },
  { id: "private-key", label: "private key block", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g },
  {
    id: "jwt",
    label: "JSON web token",
    re: /\beyJ[0-9A-Za-z_\-]{8,}\.eyJ[0-9A-Za-z_\-]{8,}\.[0-9A-Za-z_\-]{8,}\b/g,
  },
  {
    id: "credentialed-url",
    label: "URL with embedded credentials",
    re: /\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|ftp|ssh|smtp):\/\/[^\s:@/]+:([^\s@/]+)@/gi,
    group: 1,
    validate: (v) => v.length >= 3 && !looksLikePlaceholder(v),
  },
  {
    id: "generic-secret",
    label: "hardcoded secret assignment",
    windowed: true,
    re: /([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|private[_-]?key|credential)s?)\s*[:=]\s*(["'`]?)([^"'`\s]{6,})["'`]?/gi,
    group: 3,
    extractValue: (raw, m, ctx) =>
      m[2] || !shouldTrimUnquotedCodeCandidate(ctx) ? raw : trimUnquotedSecretCandidate(raw).value,
    validate: (v, m, ctx) => {
      const tokenForCodeCheck =
        m[2] || !shouldTrimUnquotedCodeCandidate(ctx) ? v : trimUnquotedSecretCandidate(m[3]).forCodeCheck;
      return (
        v.length >= config.minSecretLength &&
        !looksLikePlaceholder(v) &&
        (Boolean(m[2]) || !looksLikeBareCodeToken(tokenForCodeCheck)) &&
        (shannonEntropy(v) >= config.entropyThreshold || v.length >= 25)
      );
    },
  },
];

const WINDOW_SIZE = 4096;
const WINDOW_OVERLAP = 256;

function lineWindows(text) {
  if (text.length <= WINDOW_SIZE) {
    return [{ offset: 0, slice: text }];
  }
  const windows = [];
  const step = WINDOW_SIZE - WINDOW_OVERLAP;
  for (let offset = 0; offset < text.length; offset += step) {
    windows.push({ offset, slice: text.slice(offset, offset + WINDOW_SIZE) });
    if (offset + WINDOW_SIZE >= text.length) break;
  }
  return windows;
}

function scanLine(rel, lineNo, text, opts = {}) {
  if (!text) return [];
  const wholeLine = [{ offset: 0, slice: text }];
  const windows = lineWindows(text);
  const windowed = windows.length > 1;
  const out = [];
  const byRuleAndStart = windowed ? new Map() : null;

  const ctx = { rel, text };
  for (const rule of RULES) {
    // Anchored high-signal rules (keys, tokens, JWTs, private keys, credentialed URLs)
    // run linearly across the whole line so long tokens (e.g. 900-char JWTs) crossing a
    // window edge are never missed. Only unanchored rules (`generic-secret`) are windowed.
    const slices = rule.windowed ? windows : wholeLine;
    for (const win of slices) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(win.slice)) !== null) {
        const rawValue = rule.group ? m[rule.group] : m[0];
        const value = rule.extractValue ? rule.extractValue(rawValue, m, ctx) : rawValue;
        if (!value) {
          if (m[0].length === 0) rule.re.lastIndex += 1;
          continue;
        }
        if (rule.validate && !rule.validate(value, m, ctx)) continue;
        const start = win.offset + m.index;
        const end = start + m[0].length;
        const finding = { rel, lineNo, ruleId: rule.id, label: rule.label, value, isEmail: false, start, end };
        if (rule.windowed && byRuleAndStart) {
          const key = `${rule.id}:${start}`;
          const prevIndex = byRuleAndStart.get(key);
          if (prevIndex !== undefined) {
            if (end > out[prevIndex].end) {
              out[prevIndex] = finding;
            }
            continue;
          }
          byRuleAndStart.set(key, out.length);
        }
        out.push(finding);
      }
    }
  }
  if (opts.scanEmails ?? config.scanEmails) {
    const reEmail = /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g;
    const emailByStart = windowed ? new Map() : null;
    for (const win of windows) {
      reEmail.lastIndex = 0;
      let m;
      while ((m = reEmail.exec(win.slice)) !== null) {
        const email = m[0];
        if (emailAllowed(email)) continue;
        const start = win.offset + m.index;
        const end = start + m[0].length;
        // Skip an "email" that overlaps a real secret (e.g. user:pass@host in a URL).
        if (out.some((f) => !f.isEmail && start < f.end && f.start < end)) continue;
        const finding = {
          rel,
          lineNo,
          ruleId: "email",
          label: "email address (PII)",
          value: email,
          isEmail: true,
          start,
          end,
        };
        if (emailByStart) {
          const prevIndex = emailByStart.get(start);
          if (prevIndex !== undefined) {
            if (end > out[prevIndex].end) {
              out[prevIndex] = finding;
            }
            continue;
          }
          emailByStart.set(start, out.length);
        }
        out.push(finding);
      }
    }
  }
  // line-level + finding-level whitelisting
  const secretPragma = !noInlinePragmas && /secret-scan-ok/i.test(text);
  const piiPragma = !noInlinePragmas && /pii-ok/i.test(text);
  return out.filter((f) => {
    if (secretPragma) return false;
    if (piiPragma && f.isEmail) return false;
    if (allowStrings.has(f.value)) return false;
    if (allowPatterns.some((re) => re.test(f.value))) return false;
    f.fp = fingerprint(f.rel, f.ruleId, f.value);
    if (allowFingerprints.has(f.fp)) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// sources: staged diff (default) or every tracked file (--all)
// ---------------------------------------------------------------------------
const KNOWN_BINARY_EXTS = new Set(".png .jpg .jpeg .gif .webp .ico .bmp .avif .icns .tif .tiff .heic .heif .mp3 .wav .ogg .opus .flac .m4a .aac .mp4 .webm .mov .mkv .woff .woff2 .ttf .otf .eot .pdf .zip .gz .tgz .tar .bz2 .xz .zst .7z .wasm .sqlite .db .docx .xlsx .pptx".split(" "));

function unquoteGitPath(raw) {
  const s = raw.replace(/\t$/, "");
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const esc = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  return Buffer.concat([...s.slice(1, -1).matchAll(/\\([0-7]{3}|.)|([^\\]+)/g)].map((m) =>
    m[2] ? Buffer.from(m[2], "utf8") : Buffer.from([m[1].length === 3 ? parseInt(m[1], 8) : (esc[m[1]] ?? m[1].charCodeAt(0))]),
  )).toString("utf8");
}

function parseBinaryTarget(raw) {
  if (!raw.startsWith("Binary files ") || !raw.endsWith(" differ")) return null;
  const inner = raw.slice(13, -7);
  if (inner.endsWith(" and /dev/null")) return null;
  const mid = (inner.length - 5) / 2;
  const dst = inner.startsWith("/dev/null and ") ? inner.slice(14)
    : Number.isInteger(mid) && inner.slice(mid, mid + 5) === " and " ? inner.slice(mid + 5)
    : / and ("b\/.*?"|b\/.+)$/.exec(inner)?.[1];
  const p = dst ? unquoteGitPath(dst) : null;
  return !p || p === "/dev/null" ? null : p.replace(/^b\//, "");
}

function scanStaged() {
  return scanDiff(git([`--attr-source=${EMPTY_TREE}`, "diff", "--cached", "--no-renames", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--diff-filter=ACMR"]));
}

/**
 * The added lines of every non-merge commit in `spec`, one commit at a time.
 * Each commit's header is a NUL-marked line, so a diff line can never be read
 * as one, and every finding carries the commit that added it.
 */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function scanRange(spec) {
  let log, msgLog;
  try {
    if (git(["rev-list", "--min-parents=3", spec]).trim()) {
      console.error(`secret-scan: commit with more than two parents in ${spec}`);
      process.exit(1);
    }
    log = git([
      // The empty tree as the attribute source: the range's own .gitattributes
      // cannot mark a text file `-diff` or `binary` and so hide its lines.
      `--attr-source=${EMPTY_TREE}`,
      "log",
      "-p",
      "--no-renames",
      "--diff-merges=remerge",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--diff-filter=ACMR",
      "--format=%x00%H",
      spec,
      "--",
    ]);
    msgLog = git(["log", "--format=%x00%H%x1f%B", spec]);
  } catch (err) {
    console.error(`secret-scan: git cannot read the range ${spec}: ${err.message.split("\n")[0]}`);
    process.exit(2);
  }
  const findings = [];
  const commits = log.split("\0").filter(Boolean);
  for (const chunk of commits) {
    const newline = chunk.indexOf("\n");
    const sha = (newline === -1 ? chunk : chunk.slice(0, newline)).trim();
    for (const finding of scanDiff(newline === -1 ? "" : chunk.slice(newline + 1))) {
      findings.push({ ...finding, commit: sha.slice(0, 12) });
    }
  }
  // `--diff-filter` also drops a commit that only deletes files: nothing it adds can hold a secret.
  for (const rec of msgLog.split("\0").filter(Boolean)) {
    const sep = rec.indexOf("\x1f");
    if (sep === -1) continue;
    const sha = rec.slice(0, sep).trim();
    rec.slice(sep + 1).split("\n").forEach((line, i) => {
      for (const finding of scanLine("<commit-message>", i + 1, line, { scanEmails: false })) {
        findings.push({ ...finding, commit: sha.slice(0, 12) });
      }
    });
  }
  console.log(`secret-scan: ${commits.length} commit(s) with added or changed files in ${spec}`);
  return findings;
}

function scanDiff(diff) {
  const findings = [];
  let rel = null;
  let newLine = 0;
  // Lines still owed by the current hunk, from its `@@ -a,b +c,d @@` header.
  // Inside a hunk every line is content, so an added line that itself reads
  // `++ /dev/null` (shown as `+++ /dev/null`) is scanned, never taken for a
  // file header.
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (raw.startsWith("+")) {
        newLeft--;
        if (rel && !fileIsAllowed(rel)) findings.push(...scanLine(rel, newLine, raw.slice(1)));
        newLine++;
      } else if (raw.startsWith("-")) {
        oldLeft--;
      } else if (raw.startsWith(" ")) {
        oldLeft--;
        newLeft--;
        newLine++;
      }
      continue;
    }
    if (raw.startsWith("diff --git ")) {
      rel = null;
      continue;
    }
    const binRel = parseBinaryTarget(raw);
    if (binRel && !fileIsAllowed(binRel) && !KNOWN_BINARY_EXTS.has(path.extname(binRel).toLowerCase())) {
      findings.push({
        rel: binRel, lineNo: 1, ruleId: "binary-file", label: "binary change in non-binary file",
        value: binRel, isEmail: false, fp: fingerprint(binRel, "binary-file", binRel),
      });
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const p = unquoteGitPath(raw.slice(4));
      rel = p === "/dev/null" ? null : p.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk) {
      oldLeft = hunk[1] === undefined ? 1 : parseInt(hunk[1], 10);
      newLine = parseInt(hunk[2], 10);
      newLeft = hunk[3] === undefined ? 1 : parseInt(hunk[3], 10);
    }
  }
  return findings;
}

function scanAll() {
  const files = git(["ls-files"]).split("\n").filter(Boolean);
  const findings = [];
  for (const rel of files) {
    if (fileIsAllowed(rel)) continue;
    let content;
    try {
      content = readFileSync(path.join(ROOT, rel));
    } catch {
      continue;
    }
    if (content.includes(0)) continue; // binary (NUL byte)
    const lines = content.toString("utf8").split("\n");
    for (let i = 0; i < lines.length; i++) findings.push(...scanLine(rel, i + 1, lines[i]));
  }
  return findings;
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------
const findings = args.has("--all") ? scanAll() : range !== null ? scanRange(range) : scanStaged();

if (findings.length === 0) {
  process.exit(0);
}

console.error(range !== null ? `\nX  secret-scan found these in ${range}\n` : "\nX  secret-scan blocked this commit\n");
for (const f of findings) {
  console.error(`  ${f.commit ? `${f.commit} ` : ""}${f.rel}:${f.lineNo}  [${f.label}]`);
  if (hideValues) {
    console.error(`      rule=${f.ruleId}   fingerprint=${f.fp}`);
  } else {
    const shown = f.isEmail ? maskEmail(f.value) : mask(f.value);
    console.error(`      ${shown}   fingerprint=${f.fp}`);
  }
}
console.error(`\n${findings.length} finding(s). To allow a real false positive, pick one:`);
console.error("  - add `secret-scan-ok` (or `pii-ok` for emails) to the line");
console.error("  - add the fingerprint to allowFingerprints in .secret-scan.json");
console.error("  - add the file glob / email / domain to .secret-scan.json");
console.error("\nEmergency bypass (avoid): SECRET_SCAN_DISABLE=1 git commit ...  or  git commit --no-verify\n");
process.exit(1);
