/**
 * Agent permission modes, as the UI draws them
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, decided 2026-09-24).
 *
 * A copy across the wire: the owner is runtime/src/canon/exec-permission-modes.ts
 * (the modes, their labels and one-line descriptions, the mode a new instance
 * starts on, the everyday programs, and how a program is named and drawn), and
 * runtime/src/canon/exec-permission-modes.ui-parity.test.ts fails when the two
 * drift. What the UI adds is presentation only: each mode's lucide icon and
 * colour token (section 5 of the plan) and the route of the Permissions tab.
 *
 * Pure data with no React and no imports, so the runtime's parity test can load
 * it. The icons themselves are drawn by components/permissions/PermissionModeBadge.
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

/** What a new instance starts on, and what an agent's own setting starts from when the site has none. */
export const NEW_INSTANCE_PERMISSION_MODE: PermissionMode = "most-things";

/**
 * What the control can show. Custom is not a fourth policy: it is a preset plus
 * individual changes (a program blocked on the Permissions tab, or a tool
 * allowed or denied on Advanced > Tools), and it always names the preset it
 * came from.
 */
export type PermissionModeChoice = PermissionMode | "custom";

/**
 * Each mode's icon (a lucide-react export name) and colour. `token` is the
 * mode's own variable (`--permission-<mode>`, index.css), which each theme
 * points at a palette hue: `hue` in dark mode, the plan's table, and
 * `lightHue` in light mode, where green and orange take a darker shade so
 * the icons reach 3:1 (operator, 2026-09-24). Colour goes on the icon, the
 * selected ring and a 10% tint only; labels stay in the normal text colour.
 * Not amber (kept for states the system reached on its own) and not red (the
 * operator's own "off" and errors), per dev-skills/ui-design.
 */
export const PERMISSION_MODE_PRESENTATION: Readonly<
  Record<PermissionModeChoice, { icon: string; token: string; hue: string; lightHue: string }>
> = {
  conservative: {
    icon: "ShieldCheck",
    token: "--permission-conservative",
    hue: "--status-done",
    lightHue: "--status-done-600",
  },
  "most-things": {
    icon: "ShieldHalf",
    token: "--permission-most-things",
    hue: "--status-running",
    lightHue: "--status-running",
  },
  everything: {
    icon: "Zap",
    token: "--permission-everything",
    hue: "--accent-orange",
    lightHue: "--accent-orange-600",
  },
  custom: {
    icon: "SlidersHorizontal",
    token: "--permission-custom",
    hue: "--accent-purple-400",
    lightHue: "--accent-purple",
  },
};

/** "Most things", or "Custom (from Most things)". */
export function permissionModeLabel(mode: PermissionModeChoice, customFrom?: PermissionMode | null): string {
  if (mode !== "custom") return PERMISSION_MODE_LABELS[mode];
  return customFrom ? `Custom (from ${PERMISSION_MODE_LABELS[customFrom]})` : "Custom";
}

/** Where every "Change what Nova can run" link goes. */
export function permissionTabPath(agentId: string): string {
  return `/agents/${agentId}/settings/permissions`;
}

/**
 * The everyday programs Most things runs without asking (section 3 of the
 * plan). Left out on purpose, so they ask once: `rm`, `ssh`, `scp`, `rsync`,
 * `docker`, `kubectl`, `chmod`, `chown`, `kill`, `xargs` and `sudo`.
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
  // Documents and media (the operator's ruling, 2026-09-28). The runtime
  // counts `pandoc`, `exiftool`, `mutool`, `soffice` and `libreoffice` only
  // when their arguments name no code to run. Ghostscript is left out.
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
  // Player One's own document tools and the rest of the PDF pipeline (the
  // operator's ruling, 2026-10-02). The runtime counts `player-one-docs pptx build`
  // only when it names its deck script, and `ocrmypdf` only without `--plugin`.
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
  // side effects. The runtime reads `[[ ... ]]` as `[`.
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

/** Every icon a program can be drawn with, so the component can map each name once. */
export const PROGRAM_ICON_NAMES: readonly string[] = [
  ...PROGRAM_ICON_GROUPS.map((group) => group.icon),
  DEFAULT_PROGRAM_ICON,
];

export function describeProgram(program: string): ProgramDescription {
  const name = programNameOf(program);
  const icon = PROGRAM_ICON_GROUPS.find((group) => group.names.includes(name))?.icon ?? DEFAULT_PROGRAM_ICON;
  const label = Object.hasOwn(PROGRAM_LABELS, name) ? PROGRAM_LABELS[name] : name;
  return { name, label, icon };
}
