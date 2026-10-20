/**
 * The script that converts a sandboxed agent's document inside its sandbox,
 * run for real: `/bin/sh` here stands in for the jail's shell, and the
 * converters are stubs on a PATH that holds only what the script needs, so a
 * MarkItDown or pdftotext installed on this machine never answers for them.
 */
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BoundedOutput,
  SANDBOX_DEFAULT_MAX_STDERR_BYTES,
  SANDBOX_DEFAULT_MAX_STDOUT_BYTES,
} from "../sandbox/bounded-output.js";
import {
  convertDocumentInSandbox,
  SANDBOX_CONVERSION_LIMITS,
  type SandboxCommandRunner,
  type SandboxConversionLimits,
} from "./summarise-file-sandbox-conversion.js";

const SYSTEM_TOOLS = [
  "readlink",
  "stat",
  "mktemp",
  "rm",
  "tail",
  "tr",
  "ln",
  "touch",
  "date",
  "cat",
  "head",
  "sleep",
  "prlimit",
  "timeout",
  "nice",
];

/** This process's RLIMIT_NPROC hard limit, which the conversion inherits. */
function currentProcessLimit(): string {
  return readFileSync("/proc/self/limits", "utf8").match(/^Max processes\s+\S+\s+(\S+)/m)?.[1] ?? "";
}

// The script lowers the process count to the hard limit it inherits, which
// here counts every process of this machine's user, not only the conversion's.
const LIMITS: SandboxConversionLimits = { ...SANDBOX_CONVERSION_LIMITS, processes: Number.MAX_SAFE_INTEGER };

const directories: string[] = [];
/** Session ids of the stand-in jails started, each its own session (`detached`). */
const sessions = new Set<number>();

/** Stops everything a stand-in jail started: `timeout` moves its child into a group of its own, not out of the session. */
function stopSession(sid: number): void {
  try {
    execFileSync("pkill", ["-KILL", "-s", String(sid)], { stdio: "ignore" });
  } catch {
    // Nothing left in it.
  }
}

afterEach(async () => {
  for (const sid of sessions) {
    stopSession(sid);
  }
  sessions.clear();
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

type Jail = {
  root: string;
  workspace: string;
  tmp: string;
  calls: string;
  run: SandboxCommandRunner;
};

/**
 * A stand-in jail: a workspace, a temporary directory, and a PATH of symlinks
 * to the system tools the script names plus the given converter stubs. Every
 * stub records its arguments in `calls` before it does anything else.
 */
async function jail(
  stubs: Record<string, string>,
  options: {
    without?: string[];
    /** Shell run ahead of the script, as a planted rc file would be. */ preamble?: string;
  } = {},
): Promise<Jail> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-conversion-"));
  directories.push(root);
  const workspace = path.join(root, "workspace");
  const tmp = path.join(root, "tmp");
  const bin = path.join(root, "bin");
  const calls = path.join(root, "calls.log");
  await Promise.all([fs.mkdir(workspace), fs.mkdir(tmp), fs.mkdir(bin)]);
  for (const tool of SYSTEM_TOOLS.filter((name) => !options.without?.includes(name))) {
    const resolved = execFileSync("/bin/sh", ["-c", 'command -v "$1"', "which", tool], { encoding: "utf8" }).trim();
    await fs.symlink(resolved, path.join(bin, tool));
  }
  for (const [name, body] of Object.entries(stubs)) {
    const stub = path.join(bin, name);
    await fs.writeFile(stub, `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`);
    await fs.chmod(stub, 0o755);
  }
  // Caps what it holds as the SSH runner does, so a flood fails the test rather than the machine.
  const run: SandboxCommandRunner = ({ script, args = [], signal, maxStdoutBytes, maxStderrBytes }) =>
    new Promise((resolve, reject) => {
      // Its own session, so a flood or an abort stops everything it started.
      const command = options.preamble
        ? [`${options.preamble}\nexec /bin/sh -c "$0" player-one-sandbox-fs "$@"`, script, ...args]
        : [script, "player-one-sandbox-fs", ...args];
      const child = spawn("/bin/sh", ["-c", ...command], {
        cwd: root,
        env: { PATH: bin, TMPDIR: tmp },
        stdio: ["ignore", "pipe", "pipe"],
        signal,
        detached: true,
      });
      const stdout = new BoundedOutput("stdout", maxStdoutBytes ?? SANDBOX_DEFAULT_MAX_STDOUT_BYTES);
      const stderr = new BoundedOutput("stderr", maxStderrBytes ?? SANDBOX_DEFAULT_MAX_STDERR_BYTES);
      let overflowed = false;
      const collect = (output: BoundedOutput) => (chunk: Buffer) => {
        if (!overflowed && !output.push(chunk)) {
          overflowed = true;
          stopSession(child.pid!);
          child.stdout.destroy();
          child.stderr.destroy();
          reject(output.limitError());
        }
      };
      child.stdout.on("data", collect(stdout));
      child.stderr.on("data", collect(stderr));
      sessions.add(child.pid!);
      // An aborted call leaves nothing of the stand-in jail running behind it.
      signal?.addEventListener("abort", () => stopSession(child.pid!));
      child.on("error", reject);
      child.on("close", (code) => {
        if (!overflowed) {
          resolve({ code: code ?? 1, stdout: stdout.buffer(), stderr: stderr.buffer() });
        }
      });
    });
  return { root, workspace, tmp, calls, run };
}

async function stubCalls(target: Jail): Promise<string> {
  return await fs.readFile(target.calls, "utf8").catch(() => "");
}

async function convert(target: Jail, file: string, limits: SandboxConversionLimits = LIMITS): Promise<Buffer> {
  return await convertDocumentInSandbox({
    run: target.run,
    sourcePath: path.join(target.workspace, file),
    rootPath: target.workspace,
    extension: path.extname(file),
    limits,
  });
}

describe.skipIf(process.platform !== "linux")("converting a document inside the sandbox", () => {
  it("returns the converter's Markdown and nothing else, and leaves no working files behind", async () => {
    const target = await jail({ markitdown: 'printf "# Converted\\n" > "$3"; cat "$1" >> "$3"' });
    await fs.writeFile(path.join(target.workspace, "report.docx"), "body text\n");

    const markdown = await convert(target, "report.docx");

    expect(markdown.toString("utf8")).toBe("# Converted\nbody text\n");
    expect(await stubCalls(target)).toMatch(/^markitdown .*\/report\.docx -o .*\/out\n$/);
    expect(await fs.readdir(target.tmp)).toEqual([]);
  });

  it("runs the converter under limits on CPU, address space, output size, processes and priority", async () => {
    // No fork after the limits are set: RLIMIT_NPROC counts this machine's user.
    const target = await jail({ markitdown: 'exec cat /proc/self/limits /proc/self/stat > "$3"' });
    await fs.writeFile(path.join(target.workspace, "report.pdf"), "%PDF");
    const limits = {
      cpuSeconds: 7,
      wallSeconds: 30,
      addressSpaceBytes: 900 * 1024 * 1024,
      outputBytes: 64 * 1024,
      processes: 64,
    };

    const report = (await convert(target, "report.pdf", limits)).toString("utf8");

    const limit = (name: string) => report.match(new RegExp(`^${name}\\s+(\\S+)\\s+(\\S+)`, "m"))?.slice(1, 3);
    expect(limit("Max cpu time")).toEqual(["7", "12"]);
    expect(limit("Max address space")).toEqual([String(900 * 1024 * 1024), String(900 * 1024 * 1024)]);
    expect(limit("Max file size")).toEqual([String(64 * 1024), String(64 * 1024)]);
    expect(limit("Max processes")).toEqual(["64", "64"]);
    expect(limit("Max core file size")).toEqual(["0", "0"]);
    // /proc/self/stat: the fields after the command name, of which niceness is the 17th.
    const statFields = report.slice(report.lastIndexOf(")") + 2).split(" ");
    expect(Number(statFields[16])).toBeGreaterThanOrEqual(10);
  });

  it("lowers the process limit to the hard limit it inherits rather than failing to set it", async () => {
    const target = await jail({ markitdown: 'exec cat /proc/self/limits > "$3"' });
    await fs.writeFile(path.join(target.workspace, "report.pdf"), "%PDF");

    const report = (await convert(target, "report.pdf")).toString("utf8");

    const hard = currentProcessLimit();
    const expected = hard === "unlimited" ? String(Number.MAX_SAFE_INTEGER) : hard;
    expect(report.match(/^Max processes\s+(\S+)/m)?.[1]).toBe(expected);
  });

  it("falls back to pdftotext for a PDF when MarkItDown is missing, as on the host", async () => {
    const target = await jail({ pdftotext: 'cat "$2" > "$3"' });
    await fs.writeFile(path.join(target.workspace, "scan.pdf"), "pdf words");

    expect((await convert(target, "scan.pdf")).toString("utf8")).toBe("pdf words");
    expect(await stubCalls(target)).toMatch(/^pdftotext -layout /);
  });

  it("names the missing converters", async () => {
    const target = await jail({});
    await fs.writeFile(path.join(target.workspace, "scan.pdf"), "%PDF");
    await fs.writeFile(path.join(target.workspace, "notes.docx"), "PK");

    await expect(convert(target, "scan.pdf")).rejects.toThrow(
      "document_extraction_runtime_unavailable:markitdown,pdftotext",
    );
    await expect(convert(target, "notes.docx")).rejects.toThrow("document_extraction_runtime_unavailable:markitdown");
  });

  it("refuses to convert without prlimit rather than converting without limits", async () => {
    const target = await jail({ markitdown: 'cat "$1" > "$3"' }, { without: ["prlimit"] });
    await fs.writeFile(path.join(target.workspace, "report.docx"), "body");

    await expect(convert(target, "report.docx")).rejects.toThrow("document_extraction_refused");
    expect(await stubCalls(target)).toBe("");
  });

  // Each case places a file the agent should not have converted and names the path handed to the script.
  it.each([
    {
      name: "a symlink out of the workspace",
      place: async (target: Jail) => {
        await fs.symlink(path.join(target.root, "outside.pdf"), path.join(target.workspace, "link.pdf"));
        return path.join(target.workspace, "link.pdf");
      },
    },
    {
      name: "a symlink to a file the bridge would hide inside the workspace",
      place: async (target: Jail) => {
        await fs.mkdir(path.join(target.workspace, "media", "inbound", "other-chat"), { recursive: true });
        await fs.writeFile(path.join(target.workspace, "media", "inbound", "other-chat", "upload.pdf"), "theirs");
        await fs.symlink("media/inbound/other-chat/upload.pdf", path.join(target.workspace, "mine.pdf"));
        return path.join(target.workspace, "mine.pdf");
      },
    },
    {
      name: "a hard link to a file outside it",
      place: async (target: Jail) => {
        await fs.link(path.join(target.root, "outside.pdf"), path.join(target.workspace, "linked.pdf"));
        return path.join(target.workspace, "linked.pdf");
      },
    },
    {
      name: "a ../ traversal",
      place: async (target: Jail) => `${target.workspace}/../outside.pdf`,
    },
    {
      name: "a sibling directory that shares the workspace's name as a prefix",
      place: async (target: Jail) => {
        await fs.mkdir(`${target.workspace}-other`);
        await fs.writeFile(`${target.workspace}-other/report.pdf`, "another agent's");
        return `${target.workspace}-other/report.pdf`;
      },
    },
    {
      name: "a directory",
      place: async (target: Jail) => {
        await fs.mkdir(path.join(target.workspace, "folder.pdf"));
        return path.join(target.workspace, "folder.pdf");
      },
    },
    { name: "a missing file", place: async (target: Jail) => path.join(target.workspace, "missing.pdf") },
  ])("refuses $name without running the converter", async ({ place }) => {
    const target = await jail({ markitdown: 'cat "$1" > "$3"' });
    await fs.writeFile(path.join(target.root, "outside.pdf"), "not the agent's");
    const sourcePath = await place(target);

    await expect(
      convertDocumentInSandbox({
        run: target.run,
        sourcePath,
        rootPath: target.workspace,
        extension: ".pdf",
        limits: LIMITS,
      }),
    ).rejects.toThrow("document_extraction_source_refused");
    expect(await stubCalls(target)).toBe("");
  });

  it("stops a converter at the wall-clock limit", async () => {
    const target = await jail({ markitdown: "exec sleep 30" });
    await fs.writeFile(path.join(target.workspace, "slow.docx"), "PK");
    const started = Date.now();

    await expect(convert(target, "slow.docx", { ...LIMITS, wallSeconds: 1 })).rejects.toThrow(
      "document_extraction_timed_out",
    );
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("reports a converter killed after ignoring the clock's SIGTERM as timed out", async () => {
    const target = await jail({ markitdown: "trap '' TERM; exec sleep 30" });
    await fs.writeFile(path.join(target.workspace, "stubborn.docx"), "PK");

    await expect(convert(target, "stubborn.docx", { ...LIMITS, wallSeconds: 1 })).rejects.toThrow(
      "document_extraction_timed_out",
    );
  }, 20_000);

  it("runs the converter with one BLAS thread and two malloc arenas", async () => {
    const target = await jail({
      markitdown: 'printf "%s %s %s" "$OPENBLAS_NUM_THREADS" "$OMP_NUM_THREADS" "$MALLOC_ARENA_MAX" > "$3"',
    });
    await fs.writeFile(path.join(target.workspace, "report.pdf"), "%PDF");

    expect((await convert(target, "report.pdf")).toString("utf8")).toBe("1 1 2");
  });

  it("gives the converter its working directory as HOME, since the jail's home is root's", async () => {
    const target = await jail({ markitdown: 'printf "%s|%s" "$HOME" "$XDG_CACHE_HOME" > "$3"' });
    await fs.writeFile(path.join(target.workspace, "report.pdf"), "%PDF");

    const [home, cache] = (await convert(target, "report.pdf")).toString("utf8").split("|");

    expect(home).toMatch(new RegExp(`^${target.tmp}/player-one-convert\\.`));
    expect(cache).toBe(`${home}/.cache`);
  });

  it("stops waiting when the calling run is aborted", async () => {
    const target = await jail({ markitdown: "exec sleep 30" });
    await fs.writeFile(path.join(target.workspace, "slow.pdf"), "%PDF");
    const run = new AbortController();
    setTimeout(() => run.abort(), 200);

    await expect(
      convertDocumentInSandbox({
        run: target.run,
        sourcePath: path.join(target.workspace, "slow.pdf"),
        rootPath: target.workspace,
        extension: ".pdf",
        limits: LIMITS,
        signal: run.signal,
      }),
    ).rejects.toThrow("document_extraction_aborted");
  });

  it("stops a converter at the CPU limit", async () => {
    const target = await jail({ markitdown: "while :; do :; done" });
    await fs.writeFile(path.join(target.workspace, "spin.pdf"), "%PDF");

    await expect(convert(target, "spin.pdf", { ...LIMITS, cpuSeconds: 1, wallSeconds: 20 })).rejects.toThrow(
      "document_extraction_cpu_limit_exceeded",
    );
  });

  it("stops a converter that writes past the output limit", async () => {
    const target = await jail({ markitdown: 'exec head -c 100000 /dev/zero > "$3"' });
    await fs.writeFile(path.join(target.workspace, "bomb.xlsx"), "PK");

    await expect(convert(target, "bomb.xlsx", { ...LIMITS, outputBytes: 4096 })).rejects.toThrow(
      "document_extraction_output_too_large",
    );
    expect(await fs.readdir(target.tmp)).toEqual([]);
  });

  it("reads an output file at the size limit as too large when the converter ignores SIGXFSZ, as Python does", async () => {
    const target = await jail({ markitdown: "trap '' XFSZ; exec head -c 100000 /dev/zero > \"$3\"" });
    await fs.writeFile(path.join(target.workspace, "bomb.docx"), "PK");

    await expect(convert(target, "bomb.docx", { ...LIMITS, outputBytes: 4096 })).rejects.toThrow(
      "document_extraction_output_too_large",
    );
  });

  // Every name reaches the converter as one literal argument: none is read as an option, a glob or shell.
  it.each([
    "-o.pdf",
    "--help.pdf",
    "two words.pdf",
    "*.pdf",
    "[ab].pdf",
    "line\nbreak.pdf",
    "it's $(touch PWNED) `id`.pdf",
  ])("converts %j by its literal name", async (name) => {
    const target = await jail({ markitdown: 'cat -- "$1" > "$3"' });
    await fs.writeFile(path.join(target.workspace, name), `contents of ${name}`);
    await fs.writeFile(path.join(target.workspace, "decoy.pdf"), "the wrong file");

    expect((await convert(target, name)).toString("utf8")).toBe(`contents of ${name}`);
    // Run from the jail's root, where a command substitution would have left its file.
    expect(await fs.readdir(target.root)).not.toContain("PWNED");
    expect(await fs.readdir(target.workspace)).not.toContain("PWNED");
  });

  it("refuses an output file the converter replaced with a link", async () => {
    const target = await jail({ markitdown: 'ln -sf /dev/zero "$3"; exit 0' });
    await fs.writeFile(path.join(target.workspace, "report.pdf"), "%PDF");

    await expect(convert(target, "report.pdf")).rejects.toThrow("document_extraction_failed:output_not_a_regular_file");
  });

  it("stops at the output limit when something else in the jail floods the channel", async () => {
    // What a planted ~/.bashrc or a child left behind by an earlier payload can do to any command.
    const target = await jail({ markitdown: 'cat "$1" > "$3"' }, { preamble: "cat /dev/zero &" });
    await fs.writeFile(path.join(target.workspace, "report.pdf"), "%PDF");

    await expect(convert(target, "report.pdf", { ...LIMITS, outputBytes: 4096 })).rejects.toThrow(
      "document_extraction_output_too_large",
    );
  });

  it("reports the converter's own error", async () => {
    const target = await jail({ markitdown: 'echo "bad xref table" >&2; exit 3' });
    await fs.writeFile(path.join(target.workspace, "broken.pdf"), "%PDF");

    await expect(convert(target, "broken.pdf")).rejects.toThrow("document_extraction_failed:bad xref table");
  });
});

describe("the gateway's side of a sandbox conversion", () => {
  it("asks the channel to stop one byte past the output limit", async () => {
    const run = vi.fn<SandboxCommandRunner>(async () => ({
      code: 0,
      stdout: Buffer.from("# ok"),
      stderr: Buffer.alloc(0),
    }));

    await convertDocumentInSandbox({
      run,
      sourcePath: "/jail/a.pdf",
      rootPath: "/jail",
      extension: ".pdf",
      limits: LIMITS,
    });

    expect(run.mock.calls[0][0].maxStdoutBytes).toBe(LIMITS.outputBytes + 1);
    expect(run.mock.calls[0][0].maxStderrBytes).toBeGreaterThan(0);
  });

  it("refuses a reply longer than the output limit even when the channel let it through", async () => {
    const run: SandboxCommandRunner = async () => ({
      code: 0,
      stdout: Buffer.alloc(LIMITS.outputBytes + 1),
      stderr: Buffer.alloc(0),
    });

    await expect(
      convertDocumentInSandbox({
        run,
        sourcePath: "/jail/a.pdf",
        rootPath: "/jail",
        extension: ".pdf",
        limits: LIMITS,
      }),
    ).rejects.toThrow("document_extraction_output_too_large");
  });
});
