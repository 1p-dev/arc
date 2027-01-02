/**
 * `scripts/docs/generate-rpc-methods.py`: regenerating `docs/technical/reference/rpc-methods.md`
 * must keep handler-derived descriptions (including the four `backup.*` admin-checked read
 * handlers rather than letting `gateway/platform-caller.ts` shadow them) and notes-derived
 * descriptions (`apps.rail.get`), and `--check` must fail whenever hand-written text would be
 * dropped or generated text is missing.
 */
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PAGE_REL = join("docs", "technical", "reference", "rpc-methods.md");
const SCRIPT_REL = join("scripts", "docs", "generate-rpc-methods.py");
const NOTES_REL = join("scripts", "docs", "rpc-methods-notes.json");

async function runPython(args: string[]): Promise<{ status: number; out: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("python3", ["-B", ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, out: `${stdout}${stderr}` };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    const status = typeof failed.code === "number" ? failed.code : 1;
    const stdout = typeof failed.stdout === "string" ? failed.stdout : "";
    const stderr = typeof failed.stderr === "string" ? failed.stderr : "";
    return { status, out: `${stdout}${stderr}` };
  }
}

function findRow(page: string, method: string): string | undefined {
  const prefix = `| \`${method}\` |`;
  return page.split("\n").find((line) => line.startsWith(prefix));
}

describe("generate-rpc-methods.py", () => {
  let sandbox = "";
  let sandboxScript = "";
  let sandboxPage = "";

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), "generate-rpc-methods-"));
    mkdirSync(join(sandbox, "scripts", "docs"), { recursive: true });
    mkdirSync(join(sandbox, "docs", "technical", "reference"), { recursive: true });
    sandboxScript = join(sandbox, SCRIPT_REL);
    sandboxPage = join(sandbox, PAGE_REL);
    copyFileSync(join(REPO_ROOT, SCRIPT_REL), sandboxScript);
    copyFileSync(join(REPO_ROOT, NOTES_REL), join(sandbox, NOTES_REL));
    copyFileSync(join(REPO_ROOT, PAGE_REL), sandboxPage);
  });

  afterAll(() => {
    if (sandbox) {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("regenerates backup admin rows from code and apps.rail.get from notes, and passes --check", async () => {
    const generated = await runPython([sandboxScript, REPO_ROOT]);
    expect(generated.status, generated.out).toBe(0);

    const page = readFileSync(sandboxPage, "utf8");
    const expectedBackupRows: ReadonlyArray<readonly [string, string]> = [
      ["backup.audit.list", "backup/gateway-paging.ts"],
      ["backup.import.items", "backup/gateway-paging.ts"],
      ["backup.import.status", "backup/gateway.ts"],
      ["backup.pull.status", "backup/move/gateway.ts"],
    ];
    for (const [method, source] of expectedBackupRows) {
      const row = findRow(page, method);
      expect(row, `missing row for ${method}`).toBeDefined();
      expect(row).toContain(`\`${source}\``);
      expect(row).not.toContain("`gateway/platform-caller.ts`");
      expect(row).toContain("handler enforces `operator.admin` and a signed-in administrator browser session.");
    }

    const railRow = findRow(page, "apps.rail.get");
    expect(railRow, "missing row for apps.rail.get").toBeDefined();
    expect(railRow).toContain("the default ribbon (top: Chats, Inbox; bottom: Dashboard");

    const checked = await runPython([sandboxScript, "--check", REPO_ROOT]);
    expect(checked.status, checked.out).toBe(0);
  });

  it("fails --check when text would be lost or dropped, while ignoring the commit stamp", async () => {
    const baseline = readFileSync(sandboxPage, "utf8");
    const browserRow = findRow(baseline, "browser.request");
    if (!browserRow) {
      throw new Error("missing row for browser.request");
    }
    const editedRow =
      "| `browser.request` | `operator.write` |  | `gateway/server-methods/browser.ts`" +
      " | Hand-written note that regenerating would drop. |";
    const handEdited = baseline.replace(browserRow, editedRow);
    expect(handEdited).not.toBe(baseline);

    writeFileSync(sandboxPage, handEdited, "utf8");
    try {
      const cliCheck = await runPython([sandboxScript, "--check", REPO_ROOT]);
      expect(cliCheck.status, cliCheck.out).toBe(1);
      expect(cliCheck.out).toContain("Hand-written note that regenerating would drop.");
      expect(cliCheck.out).toContain("scripts/docs/rpc-methods-notes.json");
    } finally {
      writeFileSync(sandboxPage, baseline, "utf8");
    }

    const probe = [
      "import contextlib, importlib.util, io, json, re, sys",
      "script, repo, page_path = sys.argv[1], sys.argv[2], sys.argv[3]",
      "spec = importlib.util.spec_from_file_location('gen', script)",
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "data = mod.collect(repo)",
      "page = open(page_path, encoding='utf8', newline='').read()",
      "def run_check(text):",
      "    buf = io.StringIO()",
      "    with contextlib.redirect_stderr(buf):",
      "        rc = mod.check(data, text)",
      "    return {'rc': rc, 'err': buf.getvalue()}",
      "pat = r'^(\\| `backup\\.audit\\.list` \\|[^\\n]*\\|)[^|\\n]*\\|$'",
      "dropped = re.sub(pat, r'\\1  |', page, count=1, flags=re.M)",
      "assert dropped != page",
      "stamp = 'from commit `0123456789abcdef0123456789abcdef01234567`'",
      "stamp_pat = r'(This page is generated by `generate-rpc-methods\\.py`)(?: from commit `(?:[0-9a-f]+|unknown)`)?\\.'",
      "restamped = re.sub(stamp_pat, r'\\1 ' + stamp + '.', page, count=1)",
      "assert restamped != page",
      "print(json.dumps({'dropped': run_check(dropped), 'restamped': run_check(restamped)}))",
    ].join("\n");
    const matrix = await runPython(["-c", probe, sandboxScript, REPO_ROOT, sandboxPage]);
    expect(matrix.status, matrix.out).toBe(0);
    const parsed = JSON.parse(matrix.out) as {
      dropped: { rc: number; err: string };
      restamped: { rc: number; err: string };
    };
    expect(parsed.dropped.rc, parsed.dropped.err).toBe(1);
    expect(parsed.dropped.err).toContain("backup.audit.list");
    expect(parsed.restamped.rc, parsed.restamped.err).toBe(0);
  });
});
