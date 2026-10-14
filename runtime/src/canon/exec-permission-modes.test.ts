/**
 * The permission modes (planning/exec-approvals/agent-permission-modes.md,
 * decided by the operator on 2026-09-24): three presets, the everyday list
 * Most things allows, and the one command Everything still asks about.
 */

import { describe, expect, it } from "vitest";
import {
  EVERYDAY_PROGRAMS,
  NEW_INSTANCE_PERMISSION_MODE,
  PERMISSION_APPROVAL_WINDOW_MS,
  PERMISSION_MODE_LABELS,
  PERMISSION_MODE_POLICIES,
  PERMISSION_MODES,
  changedChannelExecApprovalsPaths,
  describePermissionChange,
  describeProgram,
  INTERPRETER_PROGRAMS,
  isDynamicProgramWord,
  isEverydayInvocation,
  isEverydayProgram,
  isPermissionMode,
  isRecursiveForceDelete,
  LAUNCHER_WRAPPERS,
  launcherOptionWords,
  looksLikeRecursiveDelete,
  mentionsRecursiveForceDelete,
  permissionFileNamedBy,
  recursiveForceDeleteTargets,
  runsCode,
  SHELL_PROGRAMS,
  segmentHasDynamicProgramWord,
  segmentMayRecursivelyForceDelete,
} from "./exec-permission-modes.js";

const argv = (command: string) => command.split(" ");

describe("the modes", () => {
  it("are three presets with the operator's labels", () => {
    expect(PERMISSION_MODES).toEqual(["conservative", "most-things", "everything"]);
    expect(PERMISSION_MODE_LABELS).toEqual({
      conservative: "Conservative",
      "most-things": "Most things",
      everything: "Everything",
    });
    expect(isPermissionMode("most-things")).toBe(true);
    expect(isPermissionMode("custom")).toBe(false);
    expect(isPermissionMode(undefined)).toBe(false);
  });

  it("start a new instance on Most things", () => {
    expect(NEW_INSTANCE_PERMISSION_MODE).toBe("most-things");
  });

  it("map to the gate's knobs as the plan's table says", () => {
    expect(PERMISSION_MODE_POLICIES).toEqual({
      conservative: {
        security: "allowlist",
        ask: "on-miss",
        everydayPrograms: false,
        strictGates: true,
        processInspectionAsks: true,
      },
      "most-things": {
        security: "allowlist",
        ask: "on-miss",
        everydayPrograms: true,
        strictGates: false,
        processInspectionAsks: true,
      },
      everything: {
        security: "full",
        ask: "off",
        everydayPrograms: false,
        strictGates: false,
        processInspectionAsks: false,
      },
    });
  });

  it("give an approval 30 minutes (decision 4)", () => {
    expect(PERMISSION_APPROVAL_WINDOW_MS).toBe(30 * 60 * 1000);
  });
});

describe("the everyday list (section 3, decision 7)", () => {
  it("is the 69 programs the operator confirmed, the 21 document and system tools and the 2 shell tests added on 2026-09-28, sleep added on 2026-10-01 and the 7 PDF pipeline tools added on 2026-10-02", () => {
    expect(EVERYDAY_PROGRAMS).toHaveLength(100);
    expect(new Set(EVERYDAY_PROGRAMS).size).toBe(100);
    expect(isEverydayProgram("[")).toBe(true);
    expect(isEverydayProgram("/usr/bin/test")).toBe(true);
    expect(isEverydayProgram("/usr/bin/sleep")).toBe(true);
    for (const name of ["python3", "node", "git", "curl", "ls", "cat", "grep", "find", "ffmpeg", "jq"]) {
      expect(isEverydayProgram(name), name).toBe(true);
    }
    for (const name of [
      "pdfinfo",
      "pdftotext",
      "pdftoppm",
      "pdfimages",
      "pdffonts",
      "pdfunite",
      "pdfseparate",
      "pdftocairo",
      "qpdf",
      "mutool",
      "weasyprint",
      "wkhtmltopdf",
      "pandoc",
      "tesseract",
      "exiftool",
      "identify",
      "rsvg-convert",
      "soffice",
      "libreoffice",
      "player-one-docs",
      "markitdown",
      "ocrmypdf",
      "img2pdf",
      "montage",
      "fc-match",
      "fc-list",
      "nproc",
      "lscpu",
    ]) {
      expect(isEverydayProgram(name), name).toBe(true);
    }
    // Ghostscript runs the PostScript it is given.
    expect(isEverydayProgram("gs")).toBe(false);
  });

  it.each([
    ["pdftoppm -r 60 -png report.pdf page"],
    ["pandoc notes.md -o notes.pdf"],
    ["pandoc -f markdown -t html notes.md"],
    ["exiftool -Comment=draft photo.jpg"],
    ["mutool draw -o page.png report.pdf"],
    ["soffice --headless --convert-to pdf report.docx"],
    ["libreoffice --headless --convert-to=pdf --outdir out report.docx"],
    ["nproc"],
    // The PDF skills' own commands (2026-10-02).
    ["player-one-docs pdf validate report.pdf --json"],
    ["player-one-docs pdf render report.pdf /tmp/player-one/managed/job/"],
    ["player-one-docs --json pdf inspect report.pdf"],
    ["player-one-docs pptx validate deck.pptx --render"],
    ["player-one-docs pptx replace-text deck.pptx changes.json out.pptx"],
    ["player-one-docs doctor --json"],
    // It runs the deck script it names, as `node deck.mjs` does (2026-10-02).
    ["player-one-docs pptx build deck.mjs deck.pptx"],
    ["player-one-docs --json pptx build ./decks/q3.mjs out/q3.pptx"],
    ["player-one-docs pptx --json build deck.mjs deck.pptx"],
    ["ocrmypdf --skip-text input.pdf output-ocr.pdf"],
    ["ocrmypdf -l eng --tesseract-config cfg input.pdf output.pdf"],
    ["pandoc report.md --standalone --pdf-engine=weasyprint --css report.css -o report.pdf"],
    ["pandoc report.md --pdf-engine wkhtmltopdf -o report.pdf"],
    ["pandoc report.md --pdf-engine=weasyprint --pdf-engine-opt=--presentational-hints -o report.pdf"],
    ["pandoc -s -N --toc -Mlang=de -Vmainfont=DejaVu report.md -o report.html"],
    ["pandoc -sfmarkdown -thtml report.md"],
    ["pandoc --data-dir=assets --default-image-extension=png report.md"],
  ])("keeps an everyday tool everyday when its arguments run no code: %s", (command) => {
    expect(isEverydayInvocation(command.split(" "))).toBe(true);
  });

  it.each([["find . -exec id {} ;"], ["find . -execdir rm {} +"], ["find . -ok id {} ;"], ["find . -okdir id {} ;"]])(
    "stops being everyday when find runs a program: %s",
    (command) => {
      expect(isEverydayInvocation(command.split(" "))).toBe(false);
    },
  );

  it("stays everyday when find only searches", () => {
    for (const command of ["find . -name x", "find /tmp -type f -delete", "find . -newer a"]) {
      expect(isEverydayInvocation(command.split(" ")), command).toBe(true);
    }
  });

  it.each([
    ["pandoc --filter pandoc-crossref notes.md"],
    ["pandoc --lua-filter=wordcount.lua notes.md"],
    ["pandoc -Lwordcount.lua notes.md"],
    ["pandoc --pdf-engine=xelatex notes.md -o notes.pdf"],
    ["pandoc -d defaults.yaml"],
    ["pandoc -f reader.lua notes.txt"],
    ["pandoc --to=writer.lua notes.md"],
    ["exiftool -if $Make photo.jpg"],
    ["exiftool -config tags.pl photo.jpg"],
    ["exiftool -p ${FileName;s/x/y/} photo.jpg"],
    ["mutool run script.js"],
    ["soffice report.docx"],
    ["soffice --headless macro:///Standard.Module1.Main"],
    ["soffice --headless --convert-to pdf vnd.sun.star.script:x"],
    ["gs -sDEVICE=png16m report.ps"],
    // A PDF engine is a program: only the everyday engines, by bare name.
    ["pandoc --pdf-engine=./weasyprint notes.md -o notes.pdf"],
    ["pandoc --pdf-engine=/tmp/bin/weasyprint notes.md -o notes.pdf"],
    ["pandoc --pdf-engine notes.md"],
    // Pandoc takes any prefix of a long option and clusters short ones
    // (checked on pandoc 3.1, mai, 2026-10-02).
    ["pandoc --filt=./filter notes.md"],
    ["pandoc --lua-fil=wordcount.lua notes.md"],
    ["pandoc --lua wordcount.lua notes.md"],
    ["pandoc --pdf-e=./engine notes.md"],
    ["pandoc --defaults=defaults.yaml"],
    ["pandoc -sF ./filter notes.md"],
    ["pandoc -NsL wordcount.lua notes.md"],
    ["pandoc -sd defaults.yaml"],
    ["pandoc -sfreader.lua notes.txt"],
    ["pandoc --fr=reader.lua notes.txt"],
    ["pandoc --print-default-template=writer.lua"],
    // `pptx build` is everyday only when it names the deck script, wherever its flags sit.
    ["player-one-docs pptx build"],
    ["player-one-docs --json pptx build"],
    ["player-one-docs pptx build -x deck.pptx"],
    // ocrmypdf imports the Python file `--plugin` names; argparse takes a prefix, and `@file` holds more arguments.
    ["ocrmypdf --plugin ./plugin.py input.pdf output.pdf"],
    ["ocrmypdf --plugin=plugin.py input.pdf output.pdf"],
    ["ocrmypdf --plug plugin.py input.pdf output.pdf"],
    ["ocrmypdf @options.txt input.pdf output.pdf"],
  ])("asks about an everyday tool whose arguments name code to run: %s", (command) => {
    expect(isEverydayInvocation(command.split(" "))).toBe(false);
  });

  it("leaves out the programs that should ask once", () => {
    for (const name of ["rm", "ssh", "scp", "rsync", "docker", "kubectl", "chmod", "chown", "kill", "xargs", "sudo"]) {
      expect(isEverydayProgram(name), name).toBe(false);
    }
  });

  it("matches by program name, whatever path or case invoked it", () => {
    expect(isEverydayProgram("/usr/bin/python3")).toBe(true);
    expect(isEverydayProgram("GIT")).toBe(true);
    expect(isEverydayProgram("git.exe")).toBe(true);
  });
});

describe("the one thing Everything asks about (section 4)", () => {
  it.each([
    "rm -rf build",
    "rm -fr build",
    "rm -Rf build",
    "rm -r -f build",
    "rm --recursive --force build",
    "rm -rfv build",
    "/bin/rm -rf /tmp/x",
    "rm -f -R build",
    // GNU permutes options after operands and takes unambiguous prefixes.
    "rm build -rf",
    "rm --rec --forc build",
    "rm --recursive --no-preserve-root /",
    "rm -r --no-preserve-root /",
  ])("%s is a recursive forced delete", (command) => {
    expect(isRecursiveForceDelete(argv(command))).toBe(true);
  });

  it.each([
    "rm -r build",
    "rm -f notes.txt",
    "rm notes.txt",
    "rm -- -rf",
    "find . -delete",
    "git clean -fdx",
    "shred -u file",
    "rmdir build",
    "rm --recursive build",
    "rm --no-preserve-root build",
  ])("%s is not", (command) => {
    expect(isRecursiveForceDelete(argv(command))).toBe(false);
  });
});

describe("the recursive forced delete under Everything (second review)", () => {
  it.each([
    "rm -rf zz &",
    "(rm -rf zz)",
    "{rm,cp} -rf zz",
    "rm --rec --forc zz",
    "$'\\x72m' -rf zz",
    "rm -rf $(echo zz) &",
  ])("looksLikeRecursiveDelete flags %j when the parse is refused", (command) => {
    expect(looksLikeRecursiveDelete(command)).toBe(true);
  });

  it.each(["(cd x && rm file.txt)", "(echo hi)", "cat file.txt &", "(ls -la)", "rm file.txt &"])(
    "looksLikeRecursiveDelete does not flag %j",
    (command) => {
      expect(looksLikeRecursiveDelete(command)).toBe(false);
    },
  );

  it("segmentMayRecursivelyForceDelete catches rm with a dynamic arg and a dynamic program with a recursive flag", () => {
    // A dynamic argument to rm could be `-rf`.
    expect(segmentMayRecursivelyForceDelete(["rm", "$f", "zz"], { argDynamic: true })).toBe(true);
    // A plain rm of a named file is not.
    expect(segmentMayRecursivelyForceDelete(["rm", "file.txt"], {})).toBe(false);
    // A program from an expansion, carrying a recursive flag, could be rm.
    expect(segmentMayRecursivelyForceDelete(["$c", "-rf", "zz"], { programDynamic: true })).toBe(true);
    expect(segmentMayRecursivelyForceDelete(["$editor", "file"], { programDynamic: true })).toBe(false);
  });
});

describe("a dynamic program word and a hidden recursive hint under Everything (follow-up)", () => {
  // The flag or the program name hides in an assignment value or a parameter
  // default, and the program word is dynamic, so the parsed argv carries no
  // literal recursive flag. The loose scan must still see the hint.
  it.each([
    "c=rm; f=-rf; $c $f zz",
    "c=rm; f=-r; $c ${f}f zz",
    "cmd=rm; args=-rf; $cmd $args zz",
    "P=rm; F=-rf; $P $F zz",
    "c=rm; f=--recursive; g=--force; $c $f $g zz",
    "c=rm; f=--rec; g=--forc; $c $f $g zz",
    "c=rm; $c file.txt",
    "${c:-rm} ${f:--rf} zz",
    "read c f <<< 'rm -rf'; $c $f zz",
  ])("looksLikeRecursiveDelete flags %j", (command) => {
    expect(looksLikeRecursiveDelete(command)).toBe(true);
  });

  // A dynamic program word with no recursive hint of any kind must not flag,
  // or a plain Everything command would ask.
  it.each([
    "cmd=ls; $cmd -la",
    "p=python3; $p a.py",
    "$EDITOR notes.txt",
    "c=cat; f=notes.txt; $c $f",
    "${prog:-ls} -la",
  ])("looksLikeRecursiveDelete does not flag %j", (command) => {
    expect(looksLikeRecursiveDelete(command)).toBe(false);
  });

  it("isDynamicProgramWord recognises an expansion or a brace list, not a literal", () => {
    for (const dynamic of ["$c", "${c}", "`echo rm`", "pa$u", "{rm,-rf,zz}", "{a..c}"]) {
      expect(isDynamicProgramWord(dynamic)).toBe(true);
    }
    for (const literal of ["rm", "python3", "vault:{id}", "{}", "-rf"]) {
      expect(isDynamicProgramWord(literal)).toBe(false);
    }
  });

  it("segmentHasDynamicProgramWord sees the program past a launcher builtin", () => {
    // `command $c`, `env $c` and `timeout 5 $c` run a dynamic inner program.
    expect(segmentHasDynamicProgramWord(["command", "$c", "-rf", "zz"])).toBe(true);
    expect(segmentHasDynamicProgramWord(["exec", "$c", "-rf"])).toBe(true);
    expect(segmentHasDynamicProgramWord(["stdbuf", "-o0", "$c", "zz"])).toBe(true);
    expect(segmentHasDynamicProgramWord(["$c", "-rf", "zz"])).toBe(true);
    expect(segmentHasDynamicProgramWord(["{rm,-rf,zz}"], true)).toBe(true);
    // A fixed program with a dynamic argument is not a dynamic program word.
    expect(segmentHasDynamicProgramWord(["grep", "-r", "$pat", "."])).toBe(false);
    expect(segmentHasDynamicProgramWord(["command", "grep", "-r", "$pat"])).toBe(false);
    expect(segmentHasDynamicProgramWord(["rm", "-rf", "zz"])).toBe(false);
  });
});

describe("the independent review's round-4 findings", () => {
  // D1: quote and escape characters are removed, not turned into spaces, so a
  // split rm still reads as rm; only `$`, `{`, `}` and the backquote become
  // spaces.
  it.each(['c=r""m; f=-rf; $c $f zz', "c=\\rm; f=-rf; $c $f zz", "c='r'm; f=-rf; $c $f zz"])(
    "looksLikeRecursiveDelete still reads a quote- or escape-split rm in %j",
    (command) => {
      expect(looksLikeRecursiveDelete(command)).toBe(true);
    },
  );

  // D3: a lone recursive flag is not a forced delete, and a default word or a
  // URL query must not read as a flag, so these common lines do not fire.
  it.each([
    'time "$PY" bench.py',
    '"$PY" x.py --resume',
    'nice -n 10 "$PY" x.py --reload',
    "$node -r ./reg.js app.js",
    'curl -s "$URL?q=-rf" -o out.html',
    'docker run --rm -v "$PWD":/app img',
    "git log --format=%rf -n 3",
    "grep -rf patterns.txt .",
    "${X:-production} deploy",
    'command -v "$x"',
  ])("looksLikeRecursiveDelete does not flag %j", (command) => {
    expect(looksLikeRecursiveDelete(command)).toBe(false);
  });

  // A3 / bracket glob: a `[...]` in a flag can expand to `-rf`.
  it.each(["rm -[r]f zz", "rm -r[f] zz", "c=rm; $c -[r]f zz"])(
    "looksLikeRecursiveDelete flags a bracket-glob forcing flag in %j",
    (command) => {
      expect(looksLikeRecursiveDelete(command)).toBe(true);
    },
  );

  it("segmentHasDynamicProgramWord skips valued launcher options and lookups", () => {
    // A valued option's value is not the program (`sudo -u root $c`).
    expect(segmentHasDynamicProgramWord(["sudo", "-u", "root", "$c", "-rf"])).toBe(true);
    expect(segmentHasDynamicProgramWord(["nice", "-n", "5", "$c", "-rf"])).toBe(true);
    expect(segmentHasDynamicProgramWord(["flock", "/tmp/l", "$c", "-rf"])).toBe(true);
    expect(segmentHasDynamicProgramWord(["taskset", "-c", "0", "$c", "-rf"])).toBe(true);
    // A lookup runs nothing, so `command -v "$x"` is not a dynamic program word.
    expect(segmentHasDynamicProgramWord(["command", "-v", "$x"])).toBe(false);
    expect(segmentHasDynamicProgramWord(["type", "$x"])).toBe(false);
  });

  // D2: `${x:-rm}` in a body reduces to its default word for the scan.
  it("mentionsRecursiveForceDelete reads through a ${x:-...} default", () => {
    expect(mentionsRecursiveForceDelete("sh <<EOF\n${x:-rm} -rf zz\nEOF")).toBe(true);
    expect(mentionsRecursiveForceDelete("${cmd:-rm} ${flags:--rf} zz")).toBe(true);
  });
});

describe("the shared launcher table (static review, 2026-09-28)", () => {
  it("lists only the options that take the next word as their value", () => {
    // GNU time's -a/--append is a flag; taskset's -c/-p are flags and its
    // mask or cpu list is a positional; sudo -a, -c and -T take a value.
    expect(LAUNCHER_WRAPPERS.time?.valued).not.toContain("-a");
    expect(LAUNCHER_WRAPPERS.taskset).toEqual({ valued: [], count: 1 });
    for (const option of ["-a", "-c", "-T", "--user", "--login-class", "--command-timeout"]) {
      expect(LAUNCHER_WRAPPERS.sudo?.valued, option).toContain(option);
    }
    expect(LAUNCHER_WRAPPERS.flock?.count).toBe(1);
    expect(LAUNCHER_WRAPPERS.timeout?.count).toBe(1);
  });

  it("launcherOptionWords reads attached values, long prefixes and short clusters as getopt does", () => {
    const sudo = LAUNCHER_WRAPPERS.sudo?.valued ?? [];
    expect(launcherOptionWords("-u", sudo)).toBe(2);
    expect(launcherOptionWords("-uroot", sudo)).toBe(1);
    expect(launcherOptionWords("-Eu", sudo)).toBe(2);
    expect(launcherOptionWords("-E", sudo)).toBe(1);
    expect(launcherOptionWords("--user", sudo)).toBe(2);
    expect(launcherOptionWords("--user=root", sudo)).toBe(1);
    expect(launcherOptionWords("--us", sudo)).toBe(2);
    expect(launcherOptionWords("--preserve-env=PATH", sudo)).toBe(1);
    const xargs = LAUNCHER_WRAPPERS.xargs?.valued ?? [];
    expect(launcherOptionWords("-n1", xargs)).toBe(1);
    expect(launcherOptionWords("-0n", xargs)).toBe(2);
  });

  it("segmentHasDynamicProgramWord finds the program past each corrected launcher", () => {
    for (const argv of [
      ["time", "-a", "$c", "-rf", "zz"],
      ["taskset", "0x1", "$c", "-rf", "zz"],
      ["taskset", "-c", "0", "$c", "-rf", "zz"],
      ["sudo", "-c", "staff", "$c", "-rf", "zz"],
      ["sudo", "-Eu", "root", "$c", "-rf", "zz"],
      ["env", "-", "-u", "X", "$c", "-rf", "zz"],
    ]) {
      expect(segmentHasDynamicProgramWord(argv), argv.join(" ")).toBe(true);
    }
  });

  it("keeps one list of shells and interpreters for the guard and the delete gate", () => {
    for (const program of [
      "fish",
      "busybox",
      "lua",
      "luajit",
      "rscript",
      "osascript",
      "tclsh",
      "pwsh",
      "powershell",
      "python3.12",
    ]) {
      expect(runsCode(program), program).toBe(true);
    }
    expect(SHELL_PROGRAMS.has("fish")).toBe(true);
    expect(INTERPRETER_PROGRAMS.has("pwsh")).toBe(true);
    expect(runsCode("cat")).toBe(false);
  });
});

describe("mentionsRecursiveForceDelete", () => {
  it.each([
    "rm -rf build",
    "cd /tmp && rm -fr x",
    "sh -c 'rm -rf build'",
    'bash -lc "rm -r -f build"',
    "echo $(rm -rf x)",
    "sudo rm -rf /",
    "find . -name tmp -exec rm -rf {} \\;",
    "ls | xargs rm -rf",
    "for d in a b; do rm -rf $d; done",
    "rm -r \\\n  -f build",
    "rm 2>/dev/null -rf build",
    "rm > log.txt -rf build",
    "rm 2>&1 -rf build",
    // GNU permutes: a flag after the operand, and abbreviated long options.
    "rm build -rf",
    "rm build -f -r",
    "rm --rec --forc build",
  ])("finds it in %j", (command) => {
    expect(mentionsRecursiveForceDelete(command)).toBe(true);
  });

  // `> -rf` sends output to a file named -rf; the rm deletes one file.
  it.each(["rm -r build", "rm notes.txt", "git rm -r --cached x", "npm run clean", "find . -delete", "rm > -rf build"])(
    "does not find it in %s",
    (command) => {
      expect(mentionsRecursiveForceDelete(command)).toBe(false);
    },
  );
});

describe("recursiveForceDeleteTargets", () => {
  it.each([
    ["rm -rf build/", ["build/"]],
    ["cd /tmp && rm -fr x y", ["x", "y"]],
    ["sh -c 'rm -rf build'", ["build"]],
    ["sudo rm -rf /", ["/"]],
    ["rm -rf -- -odd", ["-odd"]],
    ["rm -rf build && rm -rf build", ["build"]],
    ["find . -name tmp -exec rm -rf {} \\;", ["{}"]],
  ])("names what %s would remove", (command, targets) => {
    expect(recursiveForceDeleteTargets(command)).toEqual(targets);
  });

  it.each(["ls | xargs rm -rf", "rm -r build", "rm notes.txt"])("names nothing for %s", (command) => {
    expect(recursiveForceDeleteTargets(command)).toEqual([]);
  });
});

describe("describeProgram", () => {
  it("names a program the way the question reads it, with its icon", () => {
    expect(describeProgram("/usr/bin/python3")).toEqual({ name: "python3", label: "Python", icon: "FileCode2" });
    expect(describeProgram("git")).toEqual({ name: "git", label: "git", icon: "GitBranch" });
    expect(describeProgram("curl")).toEqual({ name: "curl", label: "curl", icon: "Globe" });
    expect(describeProgram("ffmpeg")).toEqual({ name: "ffmpeg", label: "FFmpeg", icon: "Film" });
    expect(describeProgram("rm")).toEqual({ name: "rm", label: "rm", icon: "Trash2" });
    expect(describeProgram("mytool")).toEqual({ name: "mytool", label: "mytool", icon: "SquareTerminal" });
  });
});

describe("the permission files (section 9, decision 5)", () => {
  it.each([
    ["/home/u/.1p/exec-approvals.json", "the approvals file"],
    ["exec-approvals.json", "the approvals file"],
    ["C:\\Users\\u\\.1p\\Exec-Approvals.json", "the approvals file"],
    ["/data/state/plugin-state.json", "the tool settings"],
    ["/data/state/agents/nova/agent.json", "an agent's record"],
    ["agents/nova/agent.json", "an agent's record"],
    ["/data/state/jobs/orchestration.db", "the agents' tool groups"],
    ["/data/state/jobs/orchestration.db-wal", "the agents' tool groups"],
  ])("%s is %s", (filePath, label) => {
    expect(permissionFileNamedBy(filePath)).toBe(label);
  });

  it.each([
    "notes/agent.json",
    "agents/nova/workspace/agent.json",
    "my-exec-approvals.json",
    "docs/plugin-state.md",
    "orchestration.md",
  ])("%s is not one", (filePath) => {
    expect(permissionFileNamedBy(filePath)).toBeNull();
  });

  it("are refused in words that send the agent to the operator", () => {
    expect(describePermissionChange("the approvals file")).toBe(
      "this would change the approvals file, and agents never change permissions, their own or another agent's. " +
        "Ask the operator: they change what an agent can run on its Permissions tab",
    );
  });
});

describe("a channel's exec-approval settings (section 9)", () => {
  const on = { enabled: true, approvers: ["123"] };
  const telegram = (channel: Record<string, unknown>) => ({ channels: { telegram: channel } });

  it("names each channel and account whose settings a write changes", () => {
    expect(changedChannelExecApprovalsPaths({}, telegram({ accounts: { main: { execApprovals: on } } }))).toEqual([
      "channels.telegram.accounts.main.execApprovals",
    ]);
    expect(
      changedChannelExecApprovalsPaths(telegram({ execApprovals: on }), {
        channels: { telegram: {}, discord: { execApprovals: on } },
      }),
    ).toEqual(["channels.telegram.execApprovals", "channels.discord.execApprovals"]);
  });

  it("counts taking them away, with their account or their channel", () => {
    const before = telegram({ accounts: { main: { execApprovals: on } } });
    expect(changedChannelExecApprovalsPaths(before, telegram({ accounts: {} }))).toEqual([
      "channels.telegram.accounts.main.execApprovals",
    ]);
    expect(changedChannelExecApprovalsPaths(before, { channels: {} })).toEqual([
      "channels.telegram.accounts.main.execApprovals",
    ]);
  });

  it("is empty when they are the same, whatever else changed or however the keys are ordered", () => {
    const before = telegram({ name: "a", accounts: { main: { execApprovals: { approvers: ["1"], enabled: true } } } });
    const after = telegram({ name: "b", accounts: { main: { execApprovals: { enabled: true, approvers: ["1"] } } } });
    expect(changedChannelExecApprovalsPaths(before, after)).toEqual([]);
    expect(changedChannelExecApprovalsPaths({}, { logging: { level: "debug" } })).toEqual([]);
  });
});
