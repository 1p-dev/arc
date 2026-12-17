import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARC_FILE_MAX_BYTES, ARC_RECORD_REPOS_MAX, parseArcRecordRepos } from "./arc-repos.js";
import { __testing as cacheTesting } from "./cache.js";
import { __testing as listTesting, listRecords, type RecordsAnswer } from "./list.js";
import { fakeSources, makeCheckout, PROJECT, scpOrigin, tempDir, write } from "./records.test-helpers.js";

/**
 * A-1125-60 (Frank, 26 Nov 2026 01:33: "6 ok, but can we group them please (tabs)"): Live arc's Decisions reads every
 * records repo the arc names in its map (`arc/ARC.md`, a marked list), not one per project. Each item says which repo
 * it came from, for the page's tabs; a repo named but not there is named as missing, and the rest are answered.
 */

const ARC_MD = [
  "# 1p arc: the map",
  "",
  "**Decisions on Live arc (Frank, 26 Nov 01:33):** the Decisions page reads every records repo with decisions.",
  "",
  "<!-- records-repos -->",
  "- Arc: `example-org/arc-records`",
  "- Company: `example-org/company-records` `acme-abcdef012345`",
  "",
  "## Workers",
].join("\n");

const COMPANY = "acme-abcdef012345";
const decision = (title: string, day: string) => `# ${title}\n\n**Date:** ${day}\n**Decided by:** Frank\n`;

let workspace = "";

function arcMd(text: string) {
  write(path.join(workspace, "arc", "ARC.md"), text);
}

function companyCheckout() {
  makeCheckout(path.join(workspace, "arc", "arc-repos", "example-other-repo"), {
    url: scpOrigin("example-org/company-records.git"),
    files: {
      [`${COMPANY}/decisions/D-1126-company-newest.md`]: decision("The company's newest", "2026-11-26"),
      [`${COMPANY}/decisions/D-aaaaaaaaaaaa-company-older.md`]: decision("The company's older", "2026-10-01"),
      // A folder the list does not name for this repo: not read.
      ["media-0000aaaa1111/decisions/D-bbbbbbbbbbbb-not-listed.md"]: decision("Not listed", "2026-11-26"),
      // The repo's own top decisions/: read with the line's folders.
      ["decisions/D-cccccccccccc-company-wide.md"]: decision("Company-wide", "2026-11-25"),
    },
  });
}

beforeEach(() => {
  listTesting.clearCache();
  workspace = tempDir("arc-records-repos-");
  makeCheckout(path.join(workspace, "arc", "arc-repos", "example-plan-repo"), {
    url: scpOrigin("example-org/arc-records.git"),
  });
  companyCheckout();
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const ask = (extra: Partial<Parameters<typeof listRecords>[0]> = {}, sourcesOptions = {}) =>
  listRecords(
    { projectId: PROJECT, kind: "decision", limit: 1000, offset: 0, ...extra },
    fakeSources({
      workspaces: { [PROJECT]: [workspace] },
      repositories: { [PROJECT]: [{ owner: "example-org", repo: "arc-records", branch: "main" }] },
      ...sourcesOptions,
    }),
  );

const okOf = (answer: RecordsAnswer) => {
  if (!answer.ok) {
    throw new Error(`refused: ${answer.code}`);
  }
  return answer;
};

describe("arc.records.list over every records repo the arc names", () => {
  it("answers both repos' decisions newest first, each with its source and its own repo's link", async () => {
    arcMd(ARC_MD);
    const answer = okOf(await ask());
    expect(answer.items.map((item) => [item.id, item.source])).toEqual([
      ["D-1126-company-newest", { repo: "example-org/company-records", name: "Company" }],
      ["D-cccccccccccc", { repo: "example-org/company-records", name: "Company" }],
      ["D-004d51d6b7c2", { repo: "example-org/arc-records", name: "Arc" }],
      ["D-aaaaaaaaaaaa", { repo: "example-org/company-records", name: "Company" }],
    ]);
    expect(answer.items[0]?.url).toMatch(/^https:\/\/github\.com\/example-org\/company-records\/blob\//);
    expect(answer.items[2]?.url).toMatch(/^https:\/\/github\.com\/example-org\/arc-records\/blob\//);
    expect(answer).toMatchObject({
      total: 4,
      totals: { "example-org/arc-records": 1, "example-org/company-records": 3 },
      truncated: false,
    });
    expect(answer).not.toHaveProperty("missing");
  });

  it("answers one repo alone when asked, with its own total, so a page can read past the newest of all", async () => {
    arcMd(ARC_MD);
    const company = okOf(await ask({ repo: "example-org/company-records", limit: 1 }));
    expect(company.items.map((item) => item.id)).toEqual(["D-1126-company-newest"]);
    expect(company).toMatchObject({ total: 3, totals: { "example-org/company-records": 3 }, truncated: true });
    // A repo the map does not name is no repo of this arc's: nothing, never another repo's records.
    expect(okOf(await ask({ repo: "example-org/private-arc" }))).toMatchObject({ items: [], total: 0 });
  });

  it("reads only the folders a line names for its repo, and its top decisions/ with them", async () => {
    arcMd(ARC_MD);
    const ids = okOf(await ask()).items.map((item) => item.id);
    expect(ids).not.toContain("D-bbbbbbbbbbbb");
    expect(ids).toContain("D-cccccccccccc");
  });

  // 5d06abdb's look at #370: with four parses kept and five or more repos read in turn, every call parsed every one again.
  it("keeps one parse per repo the map names, so a second call parses none again", async () => {
    const lines = ["<!-- records-repos -->"];
    for (let i = 0; i < 6; i += 1) {
      makeCheckout(path.join(workspace, "arc", "arc-repos", `extra-${i}`), {
        url: scpOrigin(`1p-dev/extra-${i}.git`),
        files: { [`div-${i}/decisions/D-${String(i).repeat(12)}-x.md`]: decision(`Extra ${i}`, "2026-11-20") },
      });
      lines.push(`- Extra ${i}: \`1p-dev/extra-${i}\``);
    }
    arcMd(lines.join("\n"));
    cacheTesting.clear();
    expect(okOf(await ask()).total).toBe(6);
    expect(cacheTesting.parsedSize()).toBe(6);
    await ask({ kind: "task" });
    await ask();
    // Still the same six lists: none was pushed out and parsed again.
    expect(cacheTesting.parsedSize()).toBe(6);
  });

  it("pages across the repos together", async () => {
    arcMd(ARC_MD);
    const second = okOf(await ask({ limit: 1, offset: 1 }));
    expect(second.items.map((item) => item.id)).toEqual(["D-cccccccccccc"]);
    expect(second).toMatchObject({ total: 4, truncated: true });
  });

  it("answers the others and names a repo it cannot find, never failing for it", async () => {
    arcMd(
      "<!-- records-repos -->\n- Arc: `example-org/arc-records`\n- Gone: `example-org/private-arc`\n- Company: `example-org/company-records` `acme-abcdef012345`\n",
    );
    const answer = okOf(await ask());
    expect(answer.missing).toEqual([{ repo: "example-org/private-arc", name: "Gone", code: "not_found" }]);
    expect(answer.total).toBe(4);
  });

  it("names a repo whose checkout is in a protected path as missing, and answers the rest", async () => {
    arcMd(ARC_MD);
    const answer = okOf(
      await ask({}, { protectedPaths: [path.join(workspace, "arc", "arc-repos", "example-other-repo")] }),
    );
    expect(answer.missing).toEqual([{ repo: "example-org/company-records", name: "Company", code: "protected_path" }]);
    expect(answer.items.map((item) => item.id)).toEqual(["D-004d51d6b7c2"]);
  });

  it("refuses as one repo is refused when no named repo can be read", async () => {
    arcMd("<!-- records-repos -->\n- Gone: `example-org/private-arc`\n");
    expect(await ask()).toMatchObject({ ok: false, code: "no_record_repo" });
  });

  it("reads as before without a list: the project's memory's repo, its items saying so", async () => {
    const answer = okOf(await ask());
    expect(answer.items.map((item) => [item.id, item.source])).toEqual([
      ["D-004d51d6b7c2", { repo: "example-org/arc-records", name: "arc-records" }],
    ]);
    expect(answer.totals).toEqual({ "example-org/arc-records": 1 });
  });

  // The map is a file an agent can write: read as a record file is, or not at all.
  it("does not read a map that is a link, or one past its cap, and reads as before", async () => {
    const elsewhere = tempDir("arc-records-map-");
    write(path.join(elsewhere, "ARC.md"), ARC_MD);
    fs.symlinkSync(path.join(elsewhere, "ARC.md"), path.join(workspace, "arc", "ARC.md"));
    expect(okOf(await ask()).totals).toEqual({ "example-org/arc-records": 1 });
    fs.rmSync(path.join(workspace, "arc", "ARC.md"));
    arcMd(`${ARC_MD}\n${"x".repeat(ARC_FILE_MAX_BYTES)}`);
    listTesting.clearCache();
    expect(okOf(await ask()).totals).toEqual({ "example-org/arc-records": 1 });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });
});

describe("the marked list in an arc's map", () => {
  it("reads each line's name, repo and folders, in order, each repo once", () => {
    expect(
      parseArcRecordRepos(
        [
          "<!-- records-repos -->",
          "- Arc: `example-org/arc-records`",
          "- Company: `example-org/company-records` `acme-abcdef012345` `brand-0000aaaa1111`",
          "- Again: `example-org/arc-records`",
          "- `example-org/media-records`",
        ].join("\n"),
      ),
    ).toEqual([
      { name: "Arc", owner: "example-org", repo: "arc-records", divisions: null },
      {
        name: "Company",
        owner: "example-org",
        repo: "company-records",
        divisions: ["acme-abcdef012345", "brand-0000aaaa1111"],
      },
      { name: "media-records", owner: "example-org", repo: "media-records", divisions: null },
    ]);
  });

  it("is none without its mark, and ends at the first line that is not a list line", () => {
    expect(parseArcRecordRepos("- Arc: `example-org/arc-records`")).toBeNull();
    expect(
      parseArcRecordRepos(
        "<!-- records-repos -->\n- Arc: `example-org/arc-records`\n\n- Later: `example-org/company-records`",
      )?.map((repo) => repo.repo),
    ).toEqual(["arc-records"]);
  });

  it("names no repo that could step out of its owner or name, and no folder that is not a division's", () => {
    const parsed = parseArcRecordRepos(
      [
        "<!-- records-repos -->",
        "- Up: `../etc`",
        "- Deep: `1p-dev/arc/arc`",
        "- Bare: `example-plan-repo`",
        "- Open: `example-org/arc-records",
        "- Dots: `1p-dev/..`",
        "- Dot: `1p-dev/.`",
        "- Folders: `example-org/company-records` `../x` `a/b` `__proto__` `ok-division`",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      { name: "Folders", owner: "example-org", repo: "company-records", divisions: ["ok-division"] },
    ]);
  });

  it("keeps a shown name printable and short, and reads at most its cap of repos", () => {
    const [one] =
      parseArcRecordRepos(
        `<!-- records-repos -->\n- Co\u0007mp‮any ${"x".repeat(100)}: \`example-org/company-records\``,
      ) ?? [];
    let printable = true;
    for (const ch of one?.name ?? "") {
      printable &&= (ch.codePointAt(0) ?? 0) >= 0x20 && ch !== "\u202e";
    }
    expect(printable).toBe(true);
    expect(one?.name.length).toBeLessThanOrEqual(60);
    const many = Array.from({ length: 30 }, (_, i) => `- R${i}: \`1p-dev/repo-${i}\``).join("\n");
    expect(parseArcRecordRepos(`<!-- records-repos -->\n${many}`)).toHaveLength(ARC_RECORD_REPOS_MAX);
  });

  it("reads a long line of backticks in linear time", () => {
    const start = performance.now();
    parseArcRecordRepos(`<!-- records-repos -->\n- X: ${"`a".repeat(30_000)}`);
    expect(performance.now() - start).toBeLessThan(200);
  });
});
