import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARC_SERVES_MAX, parseArcServes, SERVES_ALL } from "./arc-repos.js";
import { __testing as listTesting, listRecords, type RecordsAnswer } from "./list.js";
import { fakeSources, makeCheckout, PROJECT, scpOrigin, tempDir, write } from "./records.test-helpers.js";

/**
 * A-1127-19 (Frank, 27 Nov 2026, 23:09: the map "should clearly show the arcs, and what divisions they in turn connect
 * to"): `arc.records.list` answers the arc's map beside its records, for Live arc's Organization diagram. `repos` says
 * which division folders each records-repos line names, so a division the map names that no session leads (Company) is
 * drawn as one with no lead yet; `serves` says which division serves which, from a second marked list.
 */

const OPS = "ops-abcdef012345";
const COMPANY = "acme-abcdef012345";
const ARC_MD = [
  "# 1p arc: the map",
  "",
  "<!-- records-repos -->",
  "- Arc: `example-org/arc-records`",
  `- Company: \`example-org/company-records\` \`${COMPANY}\``,
  "",
  "<!-- serves -->",
  `- Ops: \`${OPS}\` \`*\``,
  "",
  "## Workers",
].join("\n");

let workspace = "";

beforeEach(() => {
  listTesting.clearCache();
  workspace = tempDir("arc-records-map-");
  makeCheckout(path.join(workspace, "arc", "arc-repos", "example-plan-repo"), {
    url: scpOrigin("example-org/arc-records.git"),
  });
  makeCheckout(path.join(workspace, "arc", "arc-repos", "example-other-repo"), {
    url: scpOrigin("example-org/company-records.git"),
    files: { [`${COMPANY}/tasks/T-aaaaaaaaaaaa-plan.md`]: "# Plan the year\n\n**Status:** open\n" },
  });
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const ask = () =>
  listRecords(
    { projectId: PROJECT, kind: "task", limit: 1, offset: 0 },
    fakeSources({
      workspaces: { [PROJECT]: [workspace] },
      repositories: { [PROJECT]: [{ owner: "example-org", repo: "arc-records", branch: "main" }] },
    }),
  );

const okOf = (answer: RecordsAnswer) => {
  if (!answer.ok) {
    throw new Error(`refused: ${answer.code}`);
  }
  return answer;
};

describe("arc.records.list answers the arc's map", () => {
  it("names each repo the map lists with the folders its line names, and who serves whom", async () => {
    write(path.join(workspace, "arc", "ARC.md"), ARC_MD);
    const answer = okOf(await ask());
    expect(answer.repos).toEqual([
      { name: "Arc", repo: "example-org/arc-records", divisions: null },
      { name: "Company", repo: "example-org/company-records", divisions: [COMPANY] },
    ]);
    expect(answer.serves).toEqual([{ division: OPS, serves: [SERVES_ALL] }]);
    expect(answer.divisions).toMatchObject({ [COMPANY]: 1 });
  });

  it("answers neither without the lists, and the serves list alone without the repos list", async () => {
    write(path.join(workspace, "arc", "ARC.md"), "# A map\n\nNo lists here.\n");
    const plain = await ask();
    expect(plain).not.toHaveProperty("repos");
    expect(plain).not.toHaveProperty("serves");
    write(path.join(workspace, "arc", "ARC.md"), `<!-- serves -->\n- Ops: \`${OPS}\` \`arc-abcdef012345\`\n`);
    const serves = await ask();
    expect(serves).not.toHaveProperty("repos");
    expect(serves).toMatchObject({ serves: [{ division: OPS, serves: ["arc-abcdef012345"] }] });
  });
});

describe("the serves list in an arc's map", () => {
  it("reads each line's division and those it serves, `*` for every one, each division once", () => {
    expect(
      parseArcServes(
        [
          "<!-- serves -->",
          `- Ops: \`${OPS}\` \`*\``,
          "- Fold: `docs-abcdef012345` `media-abcdef012345` `media-abcdef012345` `arc-abcdef012345`",
          `- Ops again: \`${OPS}\` \`docs-abcdef012345\``,
          "- All and some: `brand-1` `media-abcdef012345` `*`",
        ].join("\n"),
      ),
    ).toEqual([
      { division: OPS, serves: ["*"] },
      { division: "docs-abcdef012345", serves: ["media-abcdef012345", "arc-abcdef012345"] },
      { division: "brand-1", serves: ["*"] },
    ]);
  });

  it("is none without its mark, and ends at the first line that is not a list line", () => {
    expect(parseArcServes(`- Ops: \`${OPS}\` \`*\``)).toEqual([]);
    expect(parseArcServes(`<!-- serves -->\n- Ops: \`${OPS}\` \`*\`\n\n- Later: \`fold-1\` \`*\``)).toEqual([
      { division: OPS, serves: ["*"] },
    ]);
  });

  it("names no division that is not a folder's name, serves no one with itself, and keeps a line that serves nobody out", () => {
    expect(
      parseArcServes(
        [
          "<!-- serves -->",
          "- Up: `../etc` `*`",
          "- Proto: `__proto__` `*`",
          "- Self: `ops-1` `ops-1`",
          "- Odd: `ops-2` `a/b` `../x` `constructor` `__proto__`",
          "- None: `ops-3`",
          "- Open: `ops-4 `*`",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("reads at most its cap of lines, and a long line of backticks in linear time", () => {
    const many = Array.from({ length: 30 }, (_, i) => `- D${i}: \`d-${i}\` \`*\``).join("\n");
    expect(parseArcServes(`<!-- serves -->\n${many}`)).toHaveLength(ARC_SERVES_MAX);
    const start = performance.now();
    parseArcServes(`<!-- serves -->\n- X: ${"`a".repeat(30_000)}`);
    expect(performance.now() - start).toBeLessThan(200);
  });
});
