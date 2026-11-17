/**
 * The shipped skills name the hosted-page shim as the runtime serves it.
 *
 * A hosted page loads `/__files__/<id>/__1p.js`, which defines `window.PlayerOne`, and the interactive-page skill
 * teaches an agent to write `<script src="__1p.js">` and `PlayerOne.reply(...)`. An agent follows a skill literally, so
 * a skill that spells either one differently produces a page that calls an object that does not exist: a
 * ReferenceError in the operator's browser, with nothing in the chat to say why. Product-name rename sweeps have broken
 * it three times: the hotfixes 8e28245dd9 and f33f03f084, and 262a7e1ef4, which turned `PlayerOne.*` into `Arc.*` in
 * interactive-page until f2e6a51c6e put it back. The global is not the product name. Operator ruling 29 fixed it as
 * `PlayerOne`, and ruling 45 keeps the old `__easy.js` and `Easy` pair served for the pages an agent wrote under an
 * older build, so a skill may name the old pair only on a line that says it is legacy.
 *
 * NO SPELLING IS WRITTEN HERE. The file and the global come from host-site.ts, the legacy pair is the rest of its
 * HOST_SITE_SHIMS table, and the shim's methods are read from the shim the runtime generates. A wrong spelling is
 * found by its notation and not by a list of wrong names, because the next sweep brings a name no list has:
 *  - a `__<name>.js` file that is not the shim file;
 *  - `Name.<method>(`, a capitalised name calling a method the shim defines, in any skill. It reads `Player One.reply(`
 *    too, the global spelled with a space;
 *  - in a skill that names a shim file: `Name.<method>` without the call (the keywords, the prose), `Name.*` in inline
 *    code, and `window.Name`. A named shim file is the sign that the skill is about the shim, so `Intl.*` and
 *    `Error.message` in some other skill are left alone.
 * A line that shows a wrong spelling on purpose carries the repo's counter-example marker, as in
 * skill-config-write-examples.test.ts. Only Markdown is read, as in skill-tool-names.test.ts.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  buildPlayerOneShim,
  HOST_SITE_SHIM_FILE,
  HOST_SITE_SHIM_GLOBAL,
  HOST_SITE_SHIMS,
} from "../../runtime/src/agents/tools/host-site.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const runtimeRoot = path.join(repoRoot, "runtime");

/** Every place a skill ships from: the bundled trees, the agent packs, and the skills a bundled extension carries. */
function skillRoots(): string[] {
  const assets = ["skills", "skill-data", "skills-agent", "templates"].map((dir) =>
    path.join(runtimeRoot, "assets", dir),
  );
  const extensions = path.join(runtimeRoot, "extensions");
  const own = existsSync(extensions)
    ? readdirSync(extensions, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(extensions, entry.name, "skills"))
    : [];
  return [...assets, ...own].filter((dir) => existsSync(dir));
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : markdownFiles(full);
    return entry.name.endsWith(".md") ? [full] : [];
  });
}

const FILES = skillRoots().flatMap(markdownFiles);

/** The shim's methods, from the shim the runtime serves: run it against a fake page and read what it defines. */
function shimMethods(): string[] {
  const mount: Parameters<typeof buildPlayerOneShim>[0] = {
    id: "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
    workspaceId: "ws-1",
    dirPath: "site",
    createdAt: 0,
    postToken: "token-for-the-methods-read", // secret-scan-ok -- fixture
  };
  const window: Record<string, Record<string, unknown>> = {};
  vm.runInNewContext(buildPlayerOneShim(mount), { window, fetch: async () => ({}) });
  return Object.keys(window[HOST_SITE_SHIM_GLOBAL] ?? {});
}

const METHODS = shimMethods();
/** The pairs ruling 45 keeps served for older pages: every shim the table holds besides the current one. */
const LEGACY = [...HOST_SITE_SHIMS].filter(([file]) => file !== HOST_SITE_SHIM_FILE);
const LEGACY_FILES = new Set(LEGACY.map(([file]) => file));
const LEGACY_GLOBALS = new Set(LEGACY.map(([, legacyGlobal]) => legacyGlobal));

/** One capitalised word, or two with a space, which reads `Player One`. */
const NAME = String.raw`[A-Z][A-Za-z0-9]*(?: [A-Z][A-Za-z0-9]*)?`;
const BEFORE_METHOD = String.raw`(?<![\w$/-])(${NAME})\.(?:${METHODS.join("|")})`;
const SHIM_FILE_NAME = /(?<![\w-])__[A-Za-z0-9][\w-]*\.js\b/g;
/** `Name.reply(`: a call, read in every skill. */
const METHOD_CALL = new RegExp(`${BEFORE_METHOD}\\(`, "g");
/** `Name.reply`, with or without the call. */
const METHOD_REF = new RegExp(`${BEFORE_METHOD}\\b`, "g");
const WILDCARD_REF = new RegExp("`(" + NAME + ")\\.\\*`", "g");
const WINDOW_REF = /\bwindow\.([A-Z][A-Za-z0-9]*)/g;

type Scan = { problems: string[]; refs: number; files: number };

/** What the text names the shim, and what is wrong with it. A line is reported as `<where>:<line>`. */
function scanShimNames(where: string, text: string): Scan {
  const scan: Scan = { problems: [], refs: 0, files: 0 };
  const namesShimFile = new RegExp(SHIM_FILE_NAME.source).test(text);
  const refs = namesShimFile ? [METHOD_REF, WILDCARD_REF, WINDOW_REF] : [METHOD_CALL];
  text.split("\n").forEach((line, index) => {
    if (line.includes("❌")) return;
    const legacyNote = /legacy/i.test(line);
    const at = `${where}:${index + 1}`;
    for (const found of line.matchAll(SHIM_FILE_NAME)) {
      if (found[0] === HOST_SITE_SHIM_FILE) scan.files += 1;
      else if (!(legacyNote && LEGACY_FILES.has(found[0]))) {
        scan.problems.push(`${at} names the shim file \`${found[0]}\`, the runtime serves \`${HOST_SITE_SHIM_FILE}\``);
      }
    }
    for (const found of refs.flatMap((pattern) => [...line.matchAll(pattern)])) {
      if (found[1] === HOST_SITE_SHIM_GLOBAL) scan.refs += 1;
      else if (!(legacyNote && LEGACY_GLOBALS.has(found[1]))) {
        scan.problems.push(
          `${at} names the shim global \`${found[1]}\`, the shim defines \`${HOST_SITE_SHIM_GLOBAL}\``,
        );
      }
    }
  });
  return scan;
}

describe("shipped skills name the hosted-page shim as the runtime serves it", () => {
  const shipped = FILES.map((file) => ({
    file,
    scan: scanShimNames(path.relative(repoRoot, file), readFileSync(file, "utf8")),
  }));

  it("flags each wrong spelling by its notation, and lets the right ones and the legacy note through", () => {
    // The shim file in the text is what makes a skill one about the shim.
    const aboutTheShim = (text: string) => `<script src="${HOST_SITE_SHIM_FILE}"></script>\n${text}`;
    const wrong = [
      "Arc.reply(label, { choice: key })",
      "send it with Player One.reply(text)",
      "window.Arc.message(text)",
      '<script src="__arc.js"></script>',
      "load `/__easy.js`",
      aboutTheShim("receives `Arc.*` calls"),
      aboutTheShim('keywords: ["Arc.message"]'),
      aboutTheShim("### Page-side API (`window.Arc`)"),
      aboutTheShim("the page calls `Easy.message`"),
    ];
    for (const text of wrong) expect(scanShimNames("sample", text).problems, text).not.toEqual([]);

    const right = [
      `${HOST_SITE_SHIM_GLOBAL}.${METHODS[0]}(text)`,
      `window.${HOST_SITE_SHIM_GLOBAL}.${METHODS[0]}(text)`,
      aboutTheShim(`receives \`${HOST_SITE_SHIM_GLOBAL}.*\` calls`),
      aboutTheShim(`keywords: ["${HOST_SITE_SHIM_GLOBAL}.${METHODS[0]}"]`),
      aboutTheShim(`### Page-side API (\`window.${HOST_SITE_SHIM_GLOBAL}\`)`),
      aboutTheShim("❌ Arc.reply(text) is wrong"),
      "Pull from a formatter (`Intl.*`), and show Error.message to the person",
      "window.Telegram.WebApp.ready(), in a skill that names no shim file",
    ];
    for (const text of right) expect(scanShimNames("sample", text), text).toMatchObject({ problems: [] });

    // Ruling 45's pair is allowed only where the line says it is legacy.
    expect(LEGACY).not.toHaveLength(0);
    for (const [file, legacyGlobal] of LEGACY) {
      const page = `loads ${file} and calls ${legacyGlobal}.${METHODS[0]}(text).`;
      expect(scanShimNames("sample", `The legacy page ${page}`).problems).toEqual([]);
      expect(scanShimNames("sample", `The page ${page}`).problems).toHaveLength(2);
    }
  });

  it("names the shim file and its global as the runtime serves them in every skill that names them", () => {
    expect(shipped.flatMap(({ scan }) => scan.problems)).toEqual([]);
  });

  it("finds the references it exists to read", () => {
    // An empty method list would match nothing, and a changed notation would pass for the wrong reason too.
    expect(METHODS).toEqual(expect.arrayContaining(["message", "reply"]));
    expect(FILES.length).toBeGreaterThan(300);
    const own = shipped.find(({ file }) => file.endsWith(path.join("skills", "interactive-page", "SKILL.md")));
    expect(own?.scan.refs).toBeGreaterThan(10);
    expect(own?.scan.files).toBeGreaterThan(2);
    expect(shipped.reduce((sum, { scan }) => sum + scan.refs, 0)).toBeGreaterThan(15);
    expect(shipped.filter(({ scan }) => scan.files > 0).length).toBeGreaterThanOrEqual(3);
  });
});
