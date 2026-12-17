/**
 * Agent permission modes: what an agent may run on this computer, as the
 * operator chooses it (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
 * decided 2026-09-24).
 *
 * One owner for the facts every surface of the feature reads: the three
 * presets and what each means for the exec gate, the everyday programs Most
 * things allows without asking, the one command Everything still asks about,
 * the approval window, and how a program is named and drawn in the question
 * "Can Nova use Python?". The UI cannot import across the wire, so its copy in
 * `ui/src/lib/permissionModes.ts` (the modes, their words, the everyday list
 * and the program names and icons) is pinned by
 * `exec-permission-modes.ui-parity.test.ts`, which also checks that the
 * Permissions tab reads an agent's mode as `resolveExecPermissionMode` does;
 * the card's question is pinned by `infra/exec-approval-question.ui-parity.test.ts`.
 *
 * A mode is stored in `exec-approvals.json` (`defaults.mode` for the site,
 * `agents.<id>.mode` for an agent's own). No stored mode means the instance has
 * not been through the permission-modes migration yet, and the exec gate then
 * behaves exactly as it did before modes existed.
 */

export const PERMISSION_MODES = ["conservative", "most-things", "everything"] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

export const PERMISSION_MODE_LABELS: Readonly<Record<PermissionMode, string>> = {
  conservative: "Conservative",
  "most-things": "Most things",
  everything: "Everything",
};

/** The one line shown under the mode control. */
export const PERMISSION_MODE_DESCRIPTIONS: Readonly<Record<PermissionMode, string>> = {
  conservative: "Asks before every program it has not been allowed.",
  "most-things": "Everyday tools run; anything new asks once.",
  everything: "Runs anything without asking.",
};

/** What a new instance starts on (decision 4 of the plan). */
export const NEW_INSTANCE_PERMISSION_MODE: PermissionMode = "most-things";

/**
 * What a mode means for the exec gate, in the knobs the gate already has.
 *
 * - `security` / `ask`: the allowlist gate's two settings.
 * - `everydayPrograms`: the everyday list satisfies the allowlist.
 * - `strictGates`: inline code (`python3 -c`), heredocs, a redirect that
 *   writes a file (`> out.txt`) and disguised commands ask even for an
 *   allowed program. Conservative only.
 * - `processInspectionAsks`: reading another process's memory or environment
 *   goes through the Vault grant. Everything runs it (decision 1): an agent
 *   there already runs anything as the same user.
 *
 * Every mode asks about a recursive forced delete (`isRecursiveForceDelete`),
 * and no mode may answer it Always, so it is not a per-mode setting.
 */
export type PermissionModePolicy = {
  security: "allowlist" | "full";
  ask: "on-miss" | "off";
  everydayPrograms: boolean;
  strictGates: boolean;
  processInspectionAsks: boolean;
};

export const PERMISSION_MODE_POLICIES: Readonly<Record<PermissionMode, PermissionModePolicy>> = {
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
};

/** How long an approval card stays answerable once modes are on (decision 4). */
export const PERMISSION_APPROVAL_WINDOW_MS = 30 * 60 * 1000;

/**
 * The everyday programs Most things runs without asking (section 3, confirmed
 * by the operator as written). Common sense, not exhaustive, matched by program
 * name wherever PATH finds it. Left out on purpose, so they ask once: `rm`,
 * `ssh`, `scp`, `rsync`, `docker`, `kubectl`, `chmod`, `chown`, `kill`, `xargs`
 * (it runs other programs) and `sudo`.
 */
export const EVERYDAY_PROGRAMS: readonly string[] = [
  // Files and text
  "ls",
  "cat",
  "head",
  "tail",
  "less",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "grep",
  "rg",
  "find",
  "fd",
  "sed",
  "awk",
  "diff",
  "file",
  "stat",
  "du",
  "df",
  "tree",
  "mkdir",
  "touch",
  "cp",
  "mv",
  "ln",
  "basename",
  "dirname",
  "realpath",
  "pwd",
  "echo",
  "printf",
  "date",
  "env",
  "which",
  "jq",
  "yq",
  // Archives
  "tar",
  "zip",
  "unzip",
  "gzip",
  "gunzip",
  // Fetching
  "curl",
  "wget",
  // Development
  "git",
  "gh",
  "python3",
  "python",
  "pip",
  "pip3",
  "uv",
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "make",
  // Media
  "ffmpeg",
  "ffprobe",
  "magick",
  "convert",
  // Documents and media (the operator's ruling, 2026-09-28). `pandoc`,
  // `exiftool`, `mutool`, `soffice` and `libreoffice` count only in the form
  // `isEverydayInvocation` accepts: none of them may run code named in its
  // arguments. Ghostscript (`gs`) is left out: it executes PostScript.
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
  // Player One's own document tools and the rest of the PDF pipeline the bundled
  // `pdf` skills use (the operator's ruling, 2026-10-02): build, validate,
  // render and inspect pages, OCR, fonts. `player-one-docs pptx build` runs the deck
  // script it names, as `node deck.mjs` does, so it counts only when it names
  // one; `ocrmypdf` counts only without `--plugin`, which imports a Python file
  // (`isEverydayInvocation`).
  "player-one-docs",
  "markitdown",
  "ocrmypdf",
  "img2pdf",
  "montage",
  "fc-match",
  "fc-list",
  // System information
  "ps",
  "uptime",
  "uname",
  "whoami",
  "id",
  "hostname",
  "free",
  "nproc",
  "lscpu",
  // Shell tests (the operator's ruling, 2026-09-28): a comparison, with no
  // side effects. `[[ ... ]]` is read as `[`. Conservative, having no
  // everyday list, asks about them like any program.
  "[",
  "test",
  // Waiting (the operator's ruling, 2026-10-01): a pause, with no side effects.
  "sleep",
];

const EVERYDAY_PROGRAM_SET = new Set(EVERYDAY_PROGRAMS);

/** `/usr/bin/Python3.exe` -> `python3`: the program's name, as the lists compare it. */
export function programNameOf(token: string): string {
  const base = token.split(/[\\/]/u).pop() ?? token;
  const lower = base.toLowerCase();
  return lower.endsWith(".exe") ? lower.slice(0, -4) : lower;
}

export function isEverydayProgram(program: string): boolean {
  return EVERYDAY_PROGRAM_SET.has(programNameOf(program));
}

/** Pandoc's long options that run code: a filter, a defaults file (which can name filters), a PDF engine. */
const PANDOC_CODE_OPTIONS = ["--filter", "--lua-filter", "--defaults", "--pdf-engine"];
/** Pandoc's long options whose value is a format, which may be a Lua reader or writer (`x.lua`). */
const PANDOC_FORMAT_OPTIONS = ["--from", "--read", "--to", "--write", "--print-default-template"];
/** Pandoc's short options that take no value, so a cluster (`-sF x`) reads on past them. */
const PANDOC_FLAG_LETTERS = new Set(["s", "N", "p", "i", "C", "v", "h"]);
/** The PDF engines that are everyday programs themselves, by bare name: `--pdf-engine=weasyprint`. */
const PANDOC_EVERYDAY_PDF_ENGINES = new Set(["weasyprint", "wkhtmltopdf"]);

/**
 * Whether pandoc's arguments name no code to run. Pandoc reads options with
 * Haskell's GetOpt, so a long option may be any prefix that names it
 * (`--filt` is `--filter`, `--lua-fil` is `--lua-filter`) and short ones
 * cluster (`-sF x` is `-s -F x`); both were checked on pandoc 3.1 (mai,
 * 2026-10-02). A prefix that could name a code option asks even where pandoc
 * would call it ambiguous: pandoc then refuses to run, so asking costs nothing.
 */
function isEverydayPandoc(args: readonly string[]): boolean {
  const namesLuaFormat = (value: string | undefined) => /\.lua/iu.test(value ?? "");
  for (const [index, word] of args.entries()) {
    if (word === "--") {
      break;
    }
    if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const name = equals < 0 ? word : word.slice(0, equals);
      const value = equals < 0 ? args[index + 1] : word.slice(equals + 1);
      if (name === "--pdf-engine") {
        if (!PANDOC_EVERYDAY_PDF_ENGINES.has(value ?? "")) {
          return false;
        }
        continue;
      }
      if (PANDOC_CODE_OPTIONS.some((option) => option.startsWith(name))) {
        return false;
      }
      if (PANDOC_FORMAT_OPTIONS.some((option) => option.startsWith(name)) && namesLuaFormat(value)) {
        return false;
      }
      continue;
    }
    if (!word.startsWith("-")) {
      continue;
    }
    for (let at = 1; at < word.length; at += 1) {
      const letter = word[at] ?? "";
      if (letter === "F" || letter === "L" || letter === "d") {
        return false;
      }
      if (PANDOC_FLAG_LETTERS.has(letter)) {
        continue;
      }
      // Any other letter takes a value: the rest of the word, else the next word.
      if ("frtwD".includes(letter) && namesLuaFormat(word.slice(at + 1) || args[index + 1])) {
        return false;
      }
      break;
    }
  }
  return true;
}

/**
 * Whether one everyday program's arguments keep it everyday. A few of the
 * document tools can run code their arguments name, so in that form they ask
 * like any program off the list (the operator's rulings, 2026-09-28 and
 * 2026-10-02):
 *
 * - `pandoc` with a filter (`--filter`, `--lua-filter`, `-F`, `-L`), a PDF
 *   engine other than `weasyprint` or `wkhtmltopdf` (`--pdf-engine` runs the
 *   program it names), a defaults file (`-d`, which can name filters) or a Lua
 *   reader or writer (`-f x.lua`, `-t x.lua`), however the option is
 *   abbreviated or clustered (`isEverydayPandoc`).
 * - `exiftool` with `-if`, `-config`, `-api`, `-p`, `-userParam`, `-@` or an
 *   advanced-formatting `${...}` argument: each evaluates Perl.
 * - `mutool run`, which runs a JavaScript file.
 * - `soffice` and `libreoffice` unless both `--headless` and `--convert-to`
 *   are given, and never with a macro URL.
 * - `player-one-docs pptx build` without a deck script to build from. It imports
 *   and runs the script it names, as `node deck.mjs` does, which Most things
 *   runs (the coordinator's ruling, 2026-10-02), so naming a file keeps it
 *   everyday. Its `--json` and `--render` flags are read wherever they sit,
 *   so they are stepped over to find the command and the file.
 * - `ocrmypdf` with `--plugin` (or a prefix of it, which argparse accepts),
 *   which imports the Python file it names, or an `@file` argument, which
 *   reads more arguments, `--plugin` among them, from that file.
 * - `find` with an action that runs a program (`-exec`, `-execdir`, `-ok`,
 *   `-okdir`): the program it runs is not judged, so the line asks.
 *
 * `player-one-docs` takes its Python from `PLAYER_ONE_DOCS_PYTHON`; an assignment to it
 * asks through the host environment policy (`host-env-security-policy.json`),
 * like `PATH`, rather than here.
 *
 * `argv` is the program first; any other program's arguments are its own business.
 */
export function isEverydayInvocation(argv: readonly string[]): boolean {
  const program = programNameOf(argv[0] ?? "");
  if (!isEverydayProgram(program)) {
    return false;
  }
  const args = argv.slice(1);
  switch (program) {
    case "find":
      return !args.some((token) => token === "-exec" || token === "-execdir" || token === "-ok" || token === "-okdir");
    case "pandoc":
      return isEverydayPandoc(args);
    case "player-one-docs": {
      const words = args.filter((token) => token !== "--json" && token !== "--render");
      if (words[0] === "pptx" && words[1] === "build") {
        const script = words[2] ?? "";
        return script !== "" && !script.startsWith("-");
      }
      return true;
    }
    case "ocrmypdf":
      return !args.some((token) => {
        const name = token.split("=")[0] ?? token;
        return token.startsWith("@") || (name.length >= 4 && "--plugin".startsWith(name));
      });
    case "exiftool":
      return !args.some(
        (token) =>
          /^-(?:if\d*|config|api|p|printformat|userparam|@)$/iu.test(token.split("=")[0] ?? token) ||
          token.includes("${"),
      );
    case "mutool":
      return args[0] !== "run";
    case "soffice":
    case "libreoffice":
      return (
        args.includes("--headless") &&
        args.some((token) => token === "--convert-to" || token.startsWith("--convert-to=")) &&
        !args.some((token) => /^(?:macro:|vnd\.sun\.star\.script:)/iu.test(token))
      );
    default:
      return true;
  }
}

/**
 * `rm` given both a recursive flag (`-r`, `-R`, `--recursive`) and a force flag
 * (`-f`, `--force`), in any order or combination (section 4). Not `rm -r` or
 * `rm -f` alone, and not `find -delete`, `git clean` or `shred`: they need an
 * explicit target or match, and are not the classic accident of an empty or
 * wrong variable in front of `-rf`. Anything after `--` is an operand.
 *
 * GNU getopt permutes options after operands and takes any unambiguous prefix
 * of a long option, so every argument is scanned (not just the leading ones)
 * and `--rec`, `--forc` and the like count. `--no-preserve-root` is a force
 * flag too: it is the flag that lets a recursive delete reach `/`.
 *
 * `argv` is one command's argv, program first; the caller walks every part of
 * a line (chains, pipes, `sh -c`, `$(...)`, `sudo`, `xargs`, `find -exec`).
 */
/** Short options accepted by POSIX, GNU, BSD/macOS and BusyBox `rm`. */
const RM_SHORT_OPTIONS = /^-[dfiIPRrvWx]+$/u;

export function isRecursiveForceDelete(argv: readonly string[]): boolean {
  if (programNameOf(argv[0] ?? "") !== "rm") {
    return false;
  }
  let recursive = false;
  let force = false;
  const isPrefixOf = (token: string, option: string) => token.length >= 3 && option.startsWith(token);
  for (const token of argv.slice(1)) {
    if (token === "--") {
      break;
    }
    if (token.startsWith("--")) {
      recursive ||= isPrefixOf(token, "--recursive");
      force ||= isPrefixOf(token, "--force") || isPrefixOf(token, "--no-preserve-root");
    } else if (RM_SHORT_OPTIONS.test(token)) {
      recursive ||= /[rR]/u.test(token);
      force ||= token.includes("f");
    }
  }
  return recursive && force;
}

/**
 * Whether a recursive forced delete appears anywhere in a command line: in a
 * chain or pipe, inside `sh -c '...'` or `$(...)`, after `sudo`, `xargs` or
 * `find -exec`. Read from the text rather than a parse, because the places it
 * hides are the ones a parse refuses or unwraps differently; a match inside a
 * quoted `echo` asks once more than it needs to, which is the side to err on
 * for this one command. A line continuation (`rm -r \` and `-f dir` on the
 * next line) is joined first, and a redirection between the flags
 * (`rm 2>/dev/null -rf dir`) is stepped over. Only `rm`'s own words count: the
 * flags are read up to the end of its command (`;`, `&`, `|`, a bracket or a
 * new line), so `rm a.txt; ls -rf` or `rm -r x; rm -f y` is no forced delete
 * (until 2026-10-20 every later flag on the line counted).
 *
 * The quote and escape characters are removed before tokenising, not split on,
 * so a name split by them (`r""m`, `'r'm`, `\rm`, `"rm"`) is still read as `rm`.
 * Under Everything this text scan is the only thing that catches a delete, and
 * a name written that way is exactly how one hides from a scan that splits on
 * quotes. It over-matches a delete inside a quoted string, which is the safe
 * side for this one command.
 */
/**
 * `${name:-word}`, `:=`, `:+` and `:?` reduce to their default word, so a hint
 * in a default (`${x:-rm}`, `${f:--rf}`) is scanned, not read as one token.
 */
function stripParameterDefaults(text: string): string {
  return text.replace(/\$\{[A-Za-z_]\w*:[-=+?]?([^{}]*)\}/gu, " $1 ");
}

export function mentionsRecursiveForceDelete(command: string): boolean {
  // `&` and `|` end a command unless they belong to a redirection (`2>&1`, `&>`, `>|`).
  // Pad `<<<` so an attached here-string (`bash <<<"rm -rf …"`) does not glue `<<<` onto `rm`.
  const commands = stripParameterDefaults(command.replace(/\\\r?\n/gu, "").replace(/['"`\\]/gu, ""))
    .replace(/<<</gu, " <<< ")
    .split(/(?<![<>])[&|](?!>)|[;()\n]/u);
  return commands.some((text) => commandMentionsRecursiveForceDelete(text.split(/\s+/u).filter(Boolean)));
}

/** One command's words: an `rm` among them whose own following words make it recursive and forced. */
function commandMentionsRecursiveForceDelete(pieces: readonly string[]): boolean {
  for (const [index, token] of pieces.entries()) {
    if (programNameOf(token) !== "rm") {
      continue;
    }
    // GNU getopt permutes: a flag can follow an operand (`rm dir -rf`), so
    // every following token is scanned, not only the leading run, up to `--`.
    // A redirection and its target (`> -rf`, `<<< -f`) are stepped over.
    const flags: string[] = [];
    for (let at = index + 1; at < pieces.length; at += 1) {
      const next = pieces[at] ?? "";
      if (next === "--") {
        break;
      }
      // A bare `>`, `<`, `<<` or `<<<` takes the next token as its target; `2>/dev/null` is one token.
      const bareRedirect = /^\d*(?:>>?|<<?<?|>\|)$/u.test(next);
      if (bareRedirect) {
        at += 1;
        continue;
      }
      const attachedRedirect = /^\d*(?:>>?|<|>\|)./u.test(next);
      if (attachedRedirect) {
        continue;
      }
      if (next.startsWith("-")) {
        flags.push(next);
      }
    }
    if (isRecursiveForceDelete(["rm", ...flags])) {
      return true;
    }
  }
  return false;
}

/**
 * A program word whose value the parse cannot pin, so what runs is decided when
 * the line runs: it came from an expansion (`$c`, `${c}`, a backquote) or a
 * brace list (`{rm,-rf,zz}`). The recursive-delete gate treats such a word as
 * a dynamic program, wherever it sits, and then reads each simple command whose
 * program is or could be `rm` (agents/exec-confirm/loose-delete-scan.ts).
 */
export function isDynamicProgramWord(word: string): boolean {
  return /[$`]/u.test(word) || /\{[^}]*(?:,|\.\.)[^}]*\}/u.test(word);
}

/**
 * Programs that run the rest of their words as a command, with the options that
 * take a value in the next word, so the program word is found past them. One
 * shared list: the file guard (`exec-permission-files.ts`) reads it for the
 * same purpose. `count` is the positional words before the command: `timeout`'s
 * duration, `taskset`'s mask or cpu list, `flock`'s lock file. `command` /
 * `builtin` with `-v`/`-V`, and `type`, are lookups that run nothing, handled
 * where the program word is resolved.
 *
 * Checked against each program's `--help` or man page (2026-09-28): a flag
 * that takes no value (`time -a`, `taskset -c`/`-p`, `setsid -w`) is not
 * listed, since listing it would skip the command as its value. An optional
 * value (`env --block-signal[=SIG]`, `xargs -e[END]`, `watch -d[=permanent]`)
 * is only ever attached, so it is not listed either. The shell file guard uses
 * this table to skip wrappers before checking for a plain direct write to a
 * permission file to confirm once (`infra/exec-permission-files.ts`).
 */
export const LAUNCHER_WRAPPERS: Record<string, { valued: readonly string[]; count?: number }> = {
  env: { valued: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"] },
  sudo: {
    valued: [
      "-a",
      "--auth-type",
      "-C",
      "--close-from",
      "-c",
      "--login-class",
      "-D",
      "--chdir",
      "-g",
      "--group",
      "-h",
      "--host",
      "-p",
      "--prompt",
      "-R",
      "--chroot",
      "-r",
      "--role",
      "-T",
      "--command-timeout",
      "-t",
      "--type",
      "-U",
      "--other-user",
      "-u",
      "--user",
    ],
  },
  doas: { valued: ["-u", "-C"] },
  nice: { valued: ["-n", "--adjustment"] },
  ionice: { valued: ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"] },
  nohup: { valued: [] },
  setsid: { valued: [] },
  command: { valued: [] },
  builtin: { valued: [] },
  exec: { valued: ["-a"] },
  stdbuf: { valued: ["-i", "--input", "-o", "--output", "-e", "--error"] },
  timeout: { valued: ["-s", "--signal", "-k", "--kill-after"], count: 1 },
  chronic: { valued: [] },
  unbuffer: { valued: [] },
  time: { valued: ["-o", "--output", "-f", "--format"] },
  taskset: { valued: [], count: 1 },
  flock: { valued: ["-w", "--timeout", "-E", "--conflict-exit-code"], count: 1 },
  watch: { valued: ["-n", "--interval", "-q", "--equexit"] },
  xargs: {
    valued: [
      "-a",
      "--arg-file",
      "-d",
      "--delimiter",
      "-E",
      "-I",
      "-L",
      "--max-lines",
      "-n",
      "--max-args",
      "-P",
      "--max-procs",
      "-s",
      "--max-chars",
      "--process-slot-var",
    ],
  },
};

/**
 * How many words a launcher's option takes, as getopt reads it: 2 when its
 * value is the next word, else 1. `--name=value` carries its value; a long
 * option may be abbreviated to an unambiguous prefix (`--us` for `--user`); in
 * a short cluster (`-Eu`, `-n5`) the first option that takes a value takes the
 * rest of the word, or the next word when it ends the cluster.
 */
export function launcherOptionWords(option: string, valued: readonly string[]): 1 | 2 {
  if (option.startsWith("--")) {
    if (option.includes("=") || option.length < 3) {
      return 1;
    }
    return valued.some((name) => name.startsWith("--") && name.startsWith(option)) ? 2 : 1;
  }
  for (let at = 1; at < option.length; at += 1) {
    if (valued.includes(`-${option[at]}`)) {
      return at === option.length - 1 ? 2 : 1;
    }
  }
  return 1;
}

/** Shells: they run commands from their arguments (`-c`), a script file, or standard input. */
export const SHELL_PROGRAMS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "mksh",
  "ash",
  "fish",
  "busybox",
]);

/** Interpreters: they run code from their arguments (`-c`, `-e`), a script file, or standard input. */
export const INTERPRETER_PROGRAMS: ReadonlySet<string> = new Set([
  "python",
  "python2",
  "python3",
  "pypy",
  "pypy3",
  "node",
  "nodejs",
  "bun",
  "deno",
  "perl",
  "ruby",
  "php",
  "lua",
  "luajit",
  "rscript",
  "osascript",
  "tclsh",
  "pwsh",
  "powershell",
]);

/** Whether a program runs the code it is given (a shell or an interpreter), by its name as `programNameOf` gives it. */
export function runsCode(program: string): boolean {
  return SHELL_PROGRAMS.has(program) || INTERPRETER_PROGRAMS.has(program) || /^python\d/u.test(program);
}

/** `command -v X`, `command -V X` or `type X`: a lookup that runs nothing. */
function isLookupInvocation(name: string, next: string): boolean {
  return name === "type" || ((name === "command" || name === "builtin") && /^-[pvV]*[vV][pvV]*$/u.test(next));
}

const CONTAINER_GLOBAL_VALUED = [
  "-H",
  "--host",
  "-c",
  "--context",
  "--config",
  "-l",
  "--log-level",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
  "--connection",
  "--identity",
  "--root",
  "--runroot",
  "--runtime",
  "--storage-driver",
  "--storage-opt",
  "--tmpdir",
  "--url",
] as const;

const DOCKER_COMPOSE_VALUED = [
  "-f",
  "--file",
  "-p",
  "--project-name",
  "--env-file",
  "--profile",
  "--project-directory",
  "--ansi",
  "--parallel",
] as const;

const CONTAINER_EXEC_VALUED = [
  "-e",
  "--env",
  "--env-file",
  "-u",
  "--user",
  "-w",
  "--workdir",
  "--detach-keys",
  "--index",
  "--preserve-fd",
  "--preserve-fds",
  "--cidfile",
] as const;

const KUBECTL_VALUED = [
  "-n",
  "--namespace",
  "--context",
  "--kubeconfig",
  "--cluster",
  "--user",
  "-s",
  "--server",
  "--token",
  "--as",
  "--as-group",
  "--as-uid",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--cache-dir",
  "--request-timeout",
  "--tls-server-name",
  "-v",
  "--v",
  "--vmodule",
  "-c",
  "--container",
  "-f",
  "--filename",
  "--pod-running-timeout",
] as const;

const RUNUSER_VALUED = [
  "-u",
  "--user",
  "-g",
  "--group",
  "-G",
  "--supp-group",
  "-w",
  "--whitelist-environment",
] as const;

function isFlockCommandOption(option: string): boolean {
  const longName = option.split("=")[0] ?? option;
  return (
    option === "-c" || /^-[^-]*c/u.test(option) || (longName.startsWith("--com") && "--command".startsWith(longName))
  );
}

/** Step past `docker [global] (exec | container exec | compose [opts] exec)`, `docker-compose [opts] exec`, or `podman [global] (exec | container exec)` and its target positional. */
function unwrapContainerExec(argv: readonly string[], start: number, name: string): number | null {
  let j = start + 1;
  if (name === "docker-compose") {
    const composeGlobalValued = [...CONTAINER_GLOBAL_VALUED, ...DOCKER_COMPOSE_VALUED];
    while (j < argv.length) {
      const option = argv[j] ?? "";
      if (!option.startsWith("-") || option === "-") {
        break;
      }
      j += launcherOptionWords(option, composeGlobalValued);
    }
  } else {
    while (j < argv.length) {
      const option = argv[j] ?? "";
      if (!option.startsWith("-") || option === "-") {
        break;
      }
      j += launcherOptionWords(option, CONTAINER_GLOBAL_VALUED);
    }
    const sub = argv[j];
    if (name === "docker" && sub === "compose") {
      j += 1;
      while (j < argv.length) {
        const option = argv[j] ?? "";
        if (!option.startsWith("-") || option === "-") {
          break;
        }
        j += launcherOptionWords(option, DOCKER_COMPOSE_VALUED);
      }
    } else if (sub === "container") {
      j += 1;
    }
  }
  if (argv[j] !== "exec") {
    return null;
  }
  j += 1;
  while (j < argv.length) {
    const option = argv[j] ?? "";
    if (option === "--") {
      j += 1;
      break;
    }
    if (!option.startsWith("-") || option === "-") {
      break;
    }
    j += launcherOptionWords(option, CONTAINER_EXEC_VALUED);
  }
  // Skip the container or service positional argument.
  j += 1;
  return j < argv.length ? j : null;
}

/** Step past `kubectl [global] exec [opts] [POD] [opts] [--]`. */
function unwrapKubectlExec(argv: readonly string[], start: number): number | null {
  let j = start + 1;
  while (j < argv.length) {
    const option = argv[j] ?? "";
    if (!option.startsWith("-") || option === "-") {
      break;
    }
    j += launcherOptionWords(option, KUBECTL_VALUED);
  }
  if (argv[j] !== "exec") {
    return null;
  }
  j += 1;
  let seenTarget = false;
  while (j < argv.length) {
    const token = argv[j] ?? "";
    if (token === "--") {
      j += 1;
      break;
    }
    if (token.startsWith("-") && token !== "-") {
      j += launcherOptionWords(token, KUBECTL_VALUED);
      continue;
    }
    if (!seenTarget) {
      seenTarget = true;
      j += 1;
      continue;
    }
    break;
  }
  return j < argv.length ? j : null;
}

/** Step past `runuser [opts] -u <user> [--]` to its inner command; leave `-c`/`--command` forms on `runuser`. */
function unwrapRunuser(argv: readonly string[], start: number): number | null {
  let j = start + 1;
  let hasUserFlag = false;
  while (j < argv.length) {
    const option = argv[j] ?? "";
    if (option === "--") {
      j += 1;
      break;
    }
    if (!option.startsWith("-") || option === "-") {
      break;
    }
    const longName = option.split("=")[0] ?? option;
    if (
      option === "-c" ||
      /^-[^-]*c/u.test(option) ||
      (longName.startsWith("--com") && "--command".startsWith(longName)) ||
      (longName.startsWith("--session") && "--session-command".startsWith(longName))
    ) {
      return null;
    }
    if (option === "-u" || /^-[^-]*u/u.test(option) || (longName.startsWith("--u") && "--user".startsWith(longName))) {
      hasUserFlag = true;
    }
    j += launcherOptionWords(option, RUNUSER_VALUED);
  }
  return hasUserFlag && j < argv.length ? j : null;
}

/**
 * Where the program word an effective argv runs sits, past the launcher wrappers
 * above and their options; -1 if it names none (a bare assignment, or a lookup
 * like `command -v X`).
 */
export function effectiveProgramIndex(argv: readonly string[]): number {
  let i = 0;
  while (i < argv.length) {
    const raw = argv[i] ?? "";
    const name = programNameOf(raw);
    if (isLookupInvocation(name, argv[i + 1] ?? "")) {
      return -1;
    }
    const wrapper = Object.hasOwn(LAUNCHER_WRAPPERS, name) ? LAUNCHER_WRAPPERS[name] : undefined;
    if (wrapper) {
      const wrapperStart = i;
      i += 1;
      while (i < argv.length) {
        const option = argv[i] ?? "";
        if (option === "--") {
          i += 1;
          break;
        }
        // A lone `-` ends the options, except for `env`, where it means `-i`.
        if (!option.startsWith("-") || (option === "-" && name !== "env")) {
          break;
        }
        if (name === "flock" && isFlockCommandOption(option)) {
          return wrapperStart;
        }
        i += launcherOptionWords(option, wrapper.valued);
      }
      if (name === "env") {
        // `env -` is `env -i`; assignments follow the options.
        while (i < argv.length && (argv[i] === "-" || /^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(argv[i] ?? ""))) {
          i += 1;
        }
      }
      i += wrapper.count ?? 0;
      if (name === "flock" && isFlockCommandOption(argv[i] ?? "")) {
        return wrapperStart;
      }
      continue;
    }
    if (name === "docker" || name === "podman" || name === "docker-compose") {
      const next = unwrapContainerExec(argv, i, name);
      if (next !== null) {
        i = next;
        continue;
      }
    } else if (name === "kubectl") {
      const next = unwrapKubectlExec(argv, i);
      if (next !== null) {
        i = next;
        continue;
      }
    } else if (name === "runuser") {
      const next = unwrapRunuser(argv, i);
      if (next !== null) {
        i = next;
        continue;
      }
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(raw) || /^\d+$/u.test(raw)) {
      i += 1;
      continue;
    }
    return i;
  }
  return -1;
}

/** The program word an effective argv runs; undefined when it names none. */
function effectiveProgramWord(argv: readonly string[]): string | undefined {
  const index = effectiveProgramIndex(argv);
  return index < 0 ? undefined : argv[index];
}

/**
 * Whether the program word a segment runs is dynamic: the parser flagged it, or
 * the effective program (past the launcher builtins) came from an expansion or
 * a brace. This is the gate for the loose recursive-delete scan: it must be a
 * true program word (`command $c`, `env $c`), never a dynamic argument to a
 * fixed program (`grep -r "$pat" .`), which the scan would otherwise ask about.
 */
export function segmentHasDynamicProgramWord(argv: readonly string[], programDynamic?: boolean): boolean {
  if (programDynamic === true) {
    return true;
  }
  const program = effectiveProgramWord(argv);
  return program !== undefined && isDynamicProgramWord(program);
}

/**
 * Whether a parsed segment could be a recursive forced delete, given whether
 * its program came from an expansion. `rm` with a recursive and force flag is
 * one, and so is a program the parse could not pin (from an expansion or
 * brace) that carries a recursive flag (`$c -rf`, where `$c` could be `rm`).
 * An `rm` whose argument comes from an expansion (`f=-rf; rm $f zz`) is judged
 * by the confirm class with the values the line gives its variables, since
 * argv alone cannot tell `-rf` from `/tmp/x.jpg` (agents/exec-confirm/).
 */
export function segmentMayRecursivelyForceDelete(
  argv: readonly string[],
  flags: { programDynamic?: boolean },
): boolean {
  if (programNameOf(argv[0] ?? "") === "rm") {
    return isRecursiveForceDelete(argv);
  }
  if (flags.programDynamic === true) {
    // A program that could be `rm` (`$c -rf`): a recursive and a force flag
    // among its arguments makes a forced delete; a lone `-r` does not.
    return isRecursiveForceDelete(["rm", ...argv.slice(1)]);
  }
  return false;
}

/**
 * What a recursive forced delete would remove, for the question "Can Nova
 * delete build/?": the operands after `rm` and its flags, in each part of the
 * line, each once. Read from the displayed (rendered) command, never the raw
 * one, because it is shown to the operator and stored with the card.
 */
export function recursiveForceDeleteTargets(command: string): string[] {
  const targets: string[] = [];
  for (const part of command.split(/[;&|()`\n]+/u)) {
    const tokens = part
      .split(/\s+/u)
      .map((token) => token.replace(/^['"]+|['"]+$/gu, ""))
      .filter(Boolean);
    const start = tokens.findIndex((token) => programNameOf(token) === "rm");
    if (start < 0) {
      continue;
    }
    const rest = tokens.slice(start + 1);
    let index = 0;
    while (index < rest.length && rest[index].startsWith("-") && rest[index] !== "--") {
      index += 1;
    }
    if (!isRecursiveForceDelete(["rm", ...rest.slice(0, index)])) {
      continue;
    }
    for (const target of rest.slice(rest[index] === "--" ? index + 1 : index)) {
      // A line continuation or the `\;` that ends `find -exec` is no target.
      if (/^\\+$/u.test(target)) {
        continue;
      }
      if (!targets.includes(target)) {
        targets.push(target);
      }
    }
  }
  return targets;
}

/**
 * How a program is named in the question and which lucide icon draws it. The
 * label is the program's name unless people call it something else ("Python"
 * for `python3`); the icon is by kind, with a terminal for everything else.
 */
export type ProgramDescription = { name: string; label: string; icon: string };

const PROGRAM_LABELS: Readonly<Record<string, string>> = {
  python: "Python",
  python3: "Python",
  node: "Node.js",
  nodejs: "Node.js",
  ruby: "Ruby",
  perl: "Perl",
  php: "PHP",
  deno: "Deno",
  bun: "Bun",
  ffmpeg: "FFmpeg",
  ffprobe: "FFprobe",
  magick: "ImageMagick",
  convert: "ImageMagick",
  docker: "Docker",
};

const PROGRAM_ICON_GROUPS: ReadonlyArray<{ icon: string; names: readonly string[] }> = [
  { icon: "FileCode2", names: ["python", "python3", "node", "nodejs", "ruby", "perl", "php", "deno", "bun"] },
  { icon: "GitBranch", names: ["git", "gh"] },
  { icon: "Globe", names: ["curl", "wget", "ssh", "scp", "rsync"] },
  { icon: "Film", names: ["ffmpeg", "ffprobe", "magick", "convert"] },
  { icon: "Container", names: ["docker", "podman", "kubectl"] },
  { icon: "Package", names: ["npm", "npx", "pnpm", "yarn", "pip", "pip3", "uv", "cargo", "brew", "apt", "apt-get"] },
  { icon: "Trash2", names: ["rm"] },
];

export const DEFAULT_PROGRAM_ICON = "SquareTerminal";

export function describeProgram(program: string): ProgramDescription {
  const name = programNameOf(program);
  const icon = PROGRAM_ICON_GROUPS.find((group) => group.names.includes(name))?.icon ?? DEFAULT_PROGRAM_ICON;
  const label = Object.hasOwn(PROGRAM_LABELS, name) ? PROGRAM_LABELS[name] : name;
  return { name, label, icon };
}

/**
 * The files permissions live in, as the guards name them (section 9 and
 * decision 5: agents never change permissions, in any mode): the approvals file
 * (modes and allowed programs), the per-agent tool settings
 * (`plugin-state.json`), an agent's record (`agents/<id>/agent.json`: tools and
 * sandbox) and the database holding the agents' tool groups
 * (`jobs/orchestration.db` and its SQLite companions). The live config is
 * guarded on its own, with its own advice (use `site_admin`).
 *
 * A name counts where it starts a path segment, so a rotated or companion file
 * beside one (`orchestration.db-wal`) is covered and a file that merely ends in
 * the name (`my-exec-approvals.json`) is not.
 */
const PERMISSION_FILE_NAMES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /(?:^|\/)exec-approvals\.json/u, label: "the approvals file" },
  { pattern: /(?:^|\/)plugin-state\.json/u, label: "the tool settings" },
  { pattern: /(?:^|\/)agents\/[^/]+\/agent\.json/u, label: "an agent's record" },
  { pattern: /(?:^|\/)orchestration\.db/u, label: "the agents' tool groups" },
];

/** Which permission file a path names, if any: its label, or null. */
export function permissionFileNamedBy(filePath: string): string | null {
  const normalized = filePath.replace(/\\/gu, "/").toLowerCase();
  return PERMISSION_FILE_NAMES.find((file) => file.pattern.test(normalized))?.label ?? null;
}

/**
 * What a channel's exec-approval settings are called when a guard refuses them.
 * They decide whether a channel runs an approval client and who answers it:
 * `channels.<channel>.execApprovals` and
 * `channels.<channel>.accounts.<account>.execApprovals`.
 */
export const CHANNEL_EXEC_APPROVALS_LABEL = "a channel's exec approval settings";

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameJsonValue(item, b[index]))
    );
  }
  const left = plainRecord(a);
  const right = plainRecord(b);
  if (!left || !right) {
    return false;
  }
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => sameJsonValue(left[key], right[key]));
}

function keysOfBoth(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): string[] {
  return [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])];
}

/**
 * The channel exec-approval settings a config write changes, as dotted paths,
 * between the config before it and after it. Agents never change permissions
 * (section 9), and an approval client is one: on mai, 2026-09-27, the main
 * agent's config.patch turning one on took the Telegram channel down at start.
 * The operator sets these, from the UI or as operator over the RPC; an agent's
 * config write that changes any of them is refused.
 */
export function changedChannelExecApprovalsPaths(before: unknown, after: unknown): string[] {
  const beforeChannels = plainRecord(plainRecord(before)?.channels);
  const afterChannels = plainRecord(plainRecord(after)?.channels);
  const changed: string[] = [];
  for (const channel of keysOfBoth(beforeChannels, afterChannels)) {
    const beforeChannel = plainRecord(beforeChannels?.[channel]);
    const afterChannel = plainRecord(afterChannels?.[channel]);
    if (!sameJsonValue(beforeChannel?.execApprovals, afterChannel?.execApprovals)) {
      changed.push(`channels.${channel}.execApprovals`);
    }
    const beforeAccounts = plainRecord(beforeChannel?.accounts);
    const afterAccounts = plainRecord(afterChannel?.accounts);
    for (const account of keysOfBoth(beforeAccounts, afterAccounts)) {
      const beforeValue = plainRecord(beforeAccounts?.[account])?.execApprovals;
      const afterValue = plainRecord(afterAccounts?.[account])?.execApprovals;
      if (!sameJsonValue(beforeValue, afterValue)) {
        changed.push(`channels.${channel}.accounts.${account}.execApprovals`);
      }
    }
  }
  return changed;
}

/**
 * Why a change to a permission file is refused, for every guard to say the same
 * thing. No closing full stop, so each guard can end its own sentence.
 */
export function describePermissionChange(file: string): string {
  return (
    `this would change ${file}, and agents never change permissions, their own or another agent's. ` +
    "Ask the operator: they change what an agent can run on its Permissions tab"
  );
}
