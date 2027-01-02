import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { createExecTool } from "./bash-tools.exec.js";
import { createHostWorkspaceEditTool, createHostWorkspaceWriteTool } from "./pi-tools.read.js";
import { addedRedactionMarkers, execRedactionMarkerNotice } from "./redaction-marker-notice.js";

// Not about the exec memory guard: admit exec calls even on a loaded test host.
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

const MARKER = "[REDACTED:key]";
const WARNING = `brings in ${MARKER}, which wasn't there before`;

let workspace: string;
let target: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "redaction-marker-"));
  target = path.join(workspace, "List.tsx");
});

afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => block.text ?? "").join("\n");

const write = async (content: string, options?: { workspaceOnly?: boolean }) =>
  textOf(await createHostWorkspaceWriteTool(workspace, options).execute("w", { path: target, content }));

const edit = async (oldText: string, newText: string) =>
  textOf(await createHostWorkspaceEditTool(workspace).execute("e", { path: target, oldText, newText }));

describe("a mask copied into a file", () => {
  it("is saved by write, with a warning that names it", async () => {
    const masked = `<li key=${MARKER} className="row">\n`;

    expect(await write(masked)).toContain(WARNING);
    await expect(fs.readFile(target, "utf8")).resolves.toBe(masked);
  });

  it("is saved by edit, with a warning that names it", async () => {
    await fs.writeFile(target, "<li>\n");

    expect(await edit("<li>", `<li key=${MARKER}>`)).toContain(WARNING);
    await expect(fs.readFile(target, "utf8")).resolves.toBe(`<li key=${MARKER}>\n`);
  });

  it("gives no warning when the file or the replaced text already had it", async () => {
    await fs.writeFile(target, `The mask reads ${MARKER}.\n`);

    expect(await write(`The mask is ${MARKER}.\n`)).not.toContain("Warning:");
    expect(await write(`The mask is still ${MARKER}.\n`, { workspaceOnly: true })).not.toContain("Warning:");
    expect(await edit(`still ${MARKER}`, `now ${MARKER}`)).not.toContain("Warning:");
  });

  it("warns when one more of a marker comes in", async () => {
    await fs.writeFile(target, `The mask reads ${MARKER}.\n`);

    expect(await write(`The mask reads ${MARKER}.\n<li key=${MARKER}>\n`)).toContain(WARNING);
  });

  it("gives no warning for ordinary text, a pattern in code or the marker's name in prose", async () => {
    expect(await write("const marker = `[REDACTED:${name}]`; // [REDACTED:...] or [REDACTED]\n")).not.toContain(
      "Warning:",
    );
  });

  it("counts a marker moved between two edits as the same one", () => {
    expect(addedRedactionMarkers([MARKER, "a"], ["b", MARKER])).toEqual([]);
    expect(addedRedactionMarkers([MARKER], ["[REDACTED:token]"])).toEqual(["[REDACTED:token]"]);
  });
});

describe("a command that writes a redaction marker through exec", () => {
  it.each([
    "cat <<'EOF' > out.ts\nconst token = \"[REDACTED:access_token]\";\nEOF",
    "echo 'API_KEY=[REDACTED:access_token]' >> .env",
    "printf '%s\\n' '[REDACTED:access_token]' | tee config.yml",
    "sed -i 's/OLD/[REDACTED:access_token]/' config.yml",
    "perl -pi -e 's/OLD/[REDACTED:access_token]/' config.yml",
    'python3 -c \'from pathlib import Path; Path("a.ts").write_text("[REDACTED:access_token]")\'',
    "python3 - <<'PY'\nwith open('a.ts', 'w') as f:\n  f.write('[REDACTED:access_token]')\nPY",
    'node -e \'require("node:fs").writeFileSync("a.ts", "[REDACTED:access_token]")\'',
    "Set-Content -Path config.txt -Value '[REDACTED:access_token]'",
  ])("flags write command %s", (command) => {
    const notice = execRedactionMarkerNotice(command);
    expect(notice).toContain("[REDACTED:access_token]");
    expect(notice).toContain("placeholder for masked output, not the real text");
    expect(notice).not.toContain("\n");
  });

  it.each([
    "grep '[REDACTED:access_token]' src/app.ts",
    "grep -rn '\\[REDACTED:access_token\\]' runtime/src 2>/dev/null",
    "rg '\\[REDACTED:access_token\\]' . 2>&1 | head -n 20",
    "git grep '[REDACTED:access_token]'",
    "git log -S '[REDACTED:access_token]' --oneline",
    "sed -n '/\\[REDACTED:access_token\\]/p' file.txt",
    "grep -F '[REDACTED:access_token]' file.txt > /dev/null",
    "grep -F '[REDACTED:access_token]' file.txt >> /dev/null",
    "grep -F '[REDACTED:access_token]' file.txt >| /dev/null",
    'node -e \'if (x > 0) console.log(fs.readFileSync("a.ts", "utf8").includes("[REDACTED:access_token]"))\'',
    'python3 -c \'print("[REDACTED:access_token]" in open("a.ts", "r").read())\'',
    "grep '[REDACTED:access_token]' /tmp/foo-tee-bar.txt",
  ])("does not flag search or read command %s", (command) => {
    expect(execRedactionMarkerNotice(command)).toBeUndefined();
  });

  it("summarizes extra markers on one line", () => {
    const line = execRedactionMarkerNotice("echo '[REDACTED:a] [REDACTED:b] [REDACTED:c] [REDACTED:d]' > out.txt");
    expect(line).toBeDefined();
    expect(line).not.toContain("\n");
    expect(line).toContain("[REDACTED:a], [REDACTED:b], [REDACTED:c] and 1 more");
  });

  it("runs an exec file write without refusal and appends a one-line warning, while staying quiet on a search", async () => {
    resetProcessRegistryForTests();
    const exec = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      allowBackground: false,
      cwd: workspace,
    });
    const outFile = path.join(workspace, "written.txt");

    const writeRes = await exec.execute("exec-write", {
      command: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(outFile)}, "${MARKER}\\n")'`,
    });
    const writeText = textOf(writeRes);
    expect(writeText).toContain(`Warning: this command includes ${MARKER}, which is a placeholder for masked output`);
    await expect(fs.readFile(outFile, "utf8")).resolves.toBe(`${MARKER}\n`);

    const readRes = await exec.execute("exec-search", {
      command: `node -e 'console.log(require("node:fs").readFileSync(${JSON.stringify(outFile)}, "utf8").includes("${MARKER}"))'`,
    });
    const readText = textOf(readRes);
    expect(readText).toContain("true");
    expect(readText).not.toContain("Warning:");
  });
});
