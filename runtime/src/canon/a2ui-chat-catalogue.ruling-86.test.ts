import { describe, expect, it } from "vitest";
import {
  CHOICE_COMPONENT_NAMES,
  checkBoundLists,
  COLLECTION_COMPONENT_NAMES,
  COMPONENTS,
  countRenderedNodes,
  INPUT_COMPONENT_NAMES,
  LIMITS,
  readTable,
  readTableCell,
  RECORD_FIELDS,
  TONES,
  validateCardStructure,
} from "./a2ui-chat-catalogue.mjs";

/**
 * The Table (DECISIONS 86): records with a figure per column, which round 32 of the steering runs could only draw as
 * strings. Each rule with a card that is stored and a wrong use refused at its JSON pointer with a hint, written in
 * the card and bound to the data alike, since a cap or a shape held for one and not the other is a list that loses
 * its tail without a word (lanes/choice-cap.md).
 */

type Component = Record<string, unknown> & { id: string; component: string };

const COLUMNS = [
  { label: "Pos", key: "pos" },
  { label: "Team", key: "team" },
  { label: "P", key: "played" },
  { label: "Pts", key: "pts" },
];

const table = (props: Record<string, unknown>, data?: Record<string, unknown>) => ({
  components: [{ id: "root", component: "Table", columns: COLUMNS, ...props }],
  ...(data ? { data } : {}),
});

function stored(input: unknown): Component {
  const result = validateCardStructure(input);
  expect(result.ok, JSON.stringify(result, null, 1)).toBe(true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
  return result.card.components[0] as Component;
}

function refusal(input: unknown) {
  const result = validateCardStructure(input);
  expect(result.ok, JSON.stringify(result)).toBe(false);
  if (result.ok) {
    throw new Error("unreachable");
  }
  return result.errors[0];
}

const LEAGUE = [
  { pos: 1, team: { value: "Arsenal", mark: "ARS" }, played: 30, pts: 72 },
  { pos: 2, team: "Liverpool", played: 30, pts: 70 },
  { pos: 3, team: { value: "Aston Villa", tone: "success" }, played: 30, pts: 61 },
];

describe("Table: the canon entry", () => {
  it("takes columns written out, rows written or bound, and a caption; it is a collection, never an input or a choice", () => {
    expect(COMPONENTS.Table.children).toBe("none");
    expect(Object.keys(COMPONENTS.Table.props).toSorted()).toEqual([
      "accessibility",
      "caption",
      "columns",
      "rows",
      "weight",
    ]);
    expect(COMPONENTS.Table.props.columns).toMatchObject({ kind: "object", required: true, max: 8 });
    expect(COMPONENTS.Table.props.columns).not.toHaveProperty("bindable");
    expect(COMPONENTS.Table.props.rows).toMatchObject({
      kind: "object",
      required: true,
      bindable: true,
      max: LIMITS.maxListItems,
    });
    expect(COMPONENTS.Table.props.caption).toMatchObject({
      kind: "string",
      bindable: true,
      max: LIMITS.maxFieldLabelChars,
    });
    expect(COLLECTION_COMPONENT_NAMES).toContain("Table");
    for (const list of [CHOICE_COMPONENT_NAMES, INPUT_COMPONENT_NAMES]) {
      expect(list).not.toContain("Table");
    }
    // The skill prints a column's shape from here, its enums spelled out.
    expect(Object.keys(RECORD_FIELDS["Table.columns"])).toEqual(["label", "key", "align", "width"]);
    expect(RECORD_FIELDS["Table.columns"].align.enum).toEqual(["start", "end", "center"]);
    expect(RECORD_FIELDS["Table.columns"].width.enum).toEqual(["auto", "fill"]);
  });
});

describe("Table: written in the card", () => {
  it("stores a league table as written: a record per row, a mark and a pill in a cell, a caption", () => {
    const input = table({ rows: LEAGUE, caption: "After 30 games" });
    expect(stored(input)).toEqual(input.components[0]);
  });

  it("stores a column's alignment and width, and a null where nobody has the value", () => {
    const columns = [
      { label: "Home", key: "home", align: "end", width: "fill" },
      { label: "Score", key: "score", align: "center" },
      { label: "Away", key: "away", width: "fill" },
    ];
    const component = stored({
      components: [
        { id: "root", component: "Table", columns, rows: [{ home: "Spurs", score: null, away: "Chelsea" }] },
      ],
    });
    expect(component.columns).toEqual(columns);
    expect(component.rows).toEqual([{ home: "Spurs", score: null, away: "Chelsea" }]);
  });

  it("stores a row written as a list of cells in column order as the record it means (a small slip, ruling 16)", () => {
    const component = stored(
      table({
        rows: [
          [1, "Arsenal", 30, 72],
          [2, { value: "Liverpool", mark: " LIV " }, 30, null],
        ],
      }),
    );
    expect(component.rows).toEqual([
      { pos: 1, team: "Arsenal", played: 30, pts: 72 },
      { pos: 2, team: { value: "Liverpool", mark: "LIV" }, played: 30, pts: null },
    ]);
    // Stored once, it validates the same again.
    expect(stored({ components: [component] })).toEqual(component);
  });

  it("refuses a row written as a list with a cell too many or too few, saying how to write it", () => {
    expect(refusal(table({ rows: [[1, "Arsenal", 72]] }))).toMatchObject({
      path: "/components/0/rows/0",
      message: "a row written as a list has one cell per column: 4 columns, 3 cells",
      hint: expect.stringMatching(/leaving out what you do not have/),
    });
  });

  it("refuses a key no column reads, with the nearest column's key", () => {
    expect(refusal(table({ rows: [{ pos: 1, team: "Arsenal", playd: 30, pts: 72 }] }))).toMatchObject({
      path: "/components/0/rows/0/playd",
      message: "no column reads playd",
      hint: "did you mean played?",
    });
  });

  it("refuses a column whose key no row carries: it would draw an empty column", () => {
    expect(refusal(table({ rows: [{ pos: 1, team: "Arsenal", played: 30 }] }))).toMatchObject({
      path: "/components/0/columns/3/key",
      message: "no row has the key pts, so its column would be empty",
      hint: expect.stringMatching(/null where nobody has one/),
    });
  });

  it("refuses a cell it cannot draw, at the cell, saying what a cell is", () => {
    const at = (cell: unknown) => refusal(table({ rows: [{ pos: 1, team: cell, played: 30, pts: 72 }] }));
    expect(at(true)).toMatchObject({
      path: "/components/0/rows/0/team",
      message: "a cell is a short text or a number",
      hint: expect.stringMatching(/a pill/),
    });
    expect(at(["Arsenal"])).toMatchObject({
      path: "/components/0/rows/0/team",
      message: "a cell is a short text or a number",
    });
    expect(at({ value: "Arsenal", colour: "red" })).toMatchObject({
      path: "/components/0/rows/0/team/colour",
      message: "a cell has no colour",
    });
    expect(at({ value: "Arsenal", tone: "green" })).toMatchObject({
      path: "/components/0/rows/0/team/tone",
      message: expect.stringMatching(/^tone must be one of/),
    });
    expect(at({ value: "Arsenal", mark: "ARSE" })).toMatchObject({
      path: "/components/0/rows/0/team/mark",
      message: "a mark carries one to 3 characters",
    });
    expect(at({ value: "Arsenal", mark: "  " })).toMatchObject({ path: "/components/0/rows/0/team/mark" });
    expect(at({ tone: "success" })).toMatchObject({
      path: "/components/0/rows/0/team/value",
      message: "a cell's value is a short text or a number",
    });
    expect(at({ value: { nested: true } })).toMatchObject({ path: "/components/0/rows/0/team/value" });
  });

  it("refuses prose in a cell: a cell is held to a label's length", () => {
    expect(
      refusal(table({ rows: [{ pos: 1, team: "x".repeat(LIMITS.maxLabelChars + 1), played: 30, pts: 72 }] })),
    ).toMatchObject({
      path: "/components/0/rows/0/team",
      message: `at most ${LIMITS.maxLabelChars} characters (got ${LIMITS.maxLabelChars + 1})`,
      hint: "a cell holds a short value; a sentence goes in a list of rows, never a table",
    });
    expect(
      stored(table({ rows: [{ pos: 1, team: "x".repeat(LIMITS.maxLabelChars), played: 30, pts: 72 }] })).rows,
    ).toHaveLength(1);
  });

  it("refuses a binding inside a written cell or column, which the engine would draw as written", () => {
    expect(refusal(table({ rows: [{ pos: 1, team: { path: "/team" }, played: 30, pts: 72 }] }))).toMatchObject({
      path: "/components/0/rows/0/team",
      message: "a cell takes a literal here",
      hint: expect.stringMatching(/bind the whole rows/),
    });
    expect(
      refusal(table({ rows: [{ pos: 1, team: { value: { path: "name" } }, played: 30, pts: 72 }] })),
    ).toMatchObject({
      path: "/components/0/rows/0/team/value",
      message: "a cell takes a literal here",
    });
    expect(
      refusal({
        components: [
          { id: "root", component: "Table", columns: [{ label: { path: "/heading" }, key: "a" }], rows: [{ a: 1 }] },
        ],
      }),
    ).toMatchObject({ path: "/components/0/columns/0/label", message: "a column's label takes a literal here" });
    expect(
      refusal({ components: [{ id: "root", component: "Table", columns: { path: "/columns" }, rows: [{ a: 1 }] }] }),
    ).toMatchObject({
      path: "/components/0/columns",
      message: "columns takes a literal value, not a binding",
    });
  });

  it("refuses columns it cannot read: none, a key twice, a key that is no field name, an empty heading, a value off the list", () => {
    const columns = (value: unknown) =>
      refusal({ components: [{ id: "root", component: "Table", columns: value, rows: [{ a: 1 }] }] });
    expect(columns("Team, Pts")).toMatchObject({
      path: "/components/0/columns",
      message: "columns is a list of { label, key }, one per column",
    });
    expect(columns([])).toMatchObject({ path: "/components/0/columns", message: "between 1 and 8 items (got 0)" });
    expect(
      columns([
        { label: "A", key: "a" },
        { label: "B", key: "a" },
      ]),
    ).toMatchObject({
      path: "/components/0/columns/1/key",
      message: "two columns read the key a (also column 0)",
    });
    for (const key of ["", "goal difference", "stats/pts", "__proto__", "constructor", "x".repeat(41)]) {
      expect(columns([{ label: "A", key }]).path, key).toMatch(/^\/components\/0\/columns\/0\/key$/);
    }
    expect(columns([{ label: "  ", key: "a" }])).toMatchObject({
      path: "/components/0/columns/0/label",
      message: "a column needs a heading",
    });
    expect(columns([{ label: "A", key: "a", align: "right" }])).toMatchObject({
      path: "/components/0/columns/0/align",
      message: "align must be one of start, end, center",
    });
    expect(columns([{ label: "A", key: "a", width: 120 }])).toMatchObject({
      path: "/components/0/columns/0/width",
      message: "width must be one of auto, fill",
    });
    expect(columns([{ label: "A", key: "a", header: "x" }])).toMatchObject({
      path: "/components/0/columns/0/header",
      message: "a column has no header",
    });
    expect(columns([{ key: "a" }])).toMatchObject({
      path: "/components/0/columns/0/label",
      message: "a column needs label",
    });
    expect(columns([{ label: "A" }])).toMatchObject({
      path: "/components/0/columns/0/key",
      message: "a column needs key",
    });
  });

  it("holds the columns and the rows to their caps, refusing with what to do instead, never cutting", () => {
    const nine = Array.from({ length: 9 }, (_, i) => ({ label: `C${i}`, key: `c${i}` }));
    expect(
      refusal({ components: [{ id: "root", component: "Table", columns: nine, rows: [{ c0: 1 }] }] }),
    ).toMatchObject({
      path: "/components/0/columns",
      message: "between 1 and 8 items (got 9)",
      hint: expect.stringMatching(/keep the columns that decide/),
    });
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ pos: i + 1, team: `Team ${i + 1}`, played: 30, pts: 90 - i }));
    expect(stored(table({ rows: rows(LIMITS.maxListItems) })).rows).toHaveLength(LIMITS.maxListItems);
    expect(refusal(table({ rows: rows(LIMITS.maxListItems + 1) }))).toMatchObject({
      path: "/components/0/rows",
      message: `between 1 and ${LIMITS.maxListItems} rows (got ${LIMITS.maxListItems + 1})`,
      hint: expect.stringMatching(/a Table under each heading/),
    });
    expect(refusal(table({ rows: [] }))).toMatchObject({
      path: "/components/0/rows",
      message: `between 1 and ${LIMITS.maxListItems} rows (got 0)`,
    });
    expect(refusal(table({ rows: "Arsenal 72" }))).toMatchObject({
      path: "/components/0/rows",
      message: "rows is a list of records, one per row",
    });
  });

  it("needs its columns and its rows", () => {
    expect(refusal({ components: [{ id: "root", component: "Table", rows: [{ a: 1 }] }] })).toMatchObject({
      path: "/components/0/columns",
      message: "Table needs columns",
    });
    expect(refusal({ components: [{ id: "root", component: "Table", columns: COLUMNS }] })).toMatchObject({
      path: "/components/0/rows",
      message: "Table needs rows",
    });
  });
});

describe("Table: rows bound to the data", () => {
  it("takes records that carry more than the table shows (a link, an id), and data with no rows yet", () => {
    const rows = LEAGUE.map((row, i) => ({ ...row, href: `https://example.com/${i}`, id: i }));
    expect(stored(table({ rows: { path: "/standings" } }, { standings: rows })).rows).toEqual({ path: "/standings" });
    expect(stored(table({ rows: { path: "/standings" } }, { standings: [] })).rows).toEqual({ path: "/standings" });
    expect(stored(table({ rows: { path: "/standings" } }, {})).rows).toEqual({ path: "/standings" });
  });

  it("refuses rows of lists in the data at the row, with the record to write", () => {
    expect(refusal(table({ rows: { path: "/standings" } }, { standings: [[1, "Arsenal", 30, 72]] }))).toMatchObject({
      path: "/data/standings/0",
      message: "a row is a record of its cells, keyed by the columns' keys",
      hint: expect.stringMatching(/"team": "Arsenal"/),
    });
    expect(refusal(table({ rows: { path: "/standings" } }, { standings: { arsenal: 72 } }))).toMatchObject({
      path: "/data/standings",
      message: "a Table's rows are a list of records, one per row",
    });
  });

  it("refuses a column key the rows do not carry, naming the keys they carry that no column reads", () => {
    const rows = LEAGUE.map(({ pts, ...row }) => ({ ...row, points: pts }));
    expect(refusal(table({ rows: { path: "/standings" } }, { standings: rows }))).toMatchObject({
      path: "/data/standings",
      message: "no row has the key pts, so its column would be empty",
      hint: "leave the column out, or give its key as the rows carry it (points)",
    });
    const near = LEAGUE.map(({ pts, ...row }) => ({ ...row, ptss: pts }));
    expect(refusal(table({ rows: { path: "/standings" } }, { standings: near })).hint).toBe("did you mean ptss?");
  });

  it("holds a bound cell to what a written one is", () => {
    const rows = [{ pos: 1, team: "x".repeat(LIMITS.maxLabelChars + 1), played: 30, pts: 72 }];
    expect(refusal(table({ rows: { path: "/standings" } }, { standings: rows }))).toMatchObject({
      path: "/data/standings/0/team",
      hint: "a cell holds a short value; a sentence goes in a list of rows, never a table",
    });
    expect(
      refusal(
        table(
          { rows: { path: "/standings" } },
          { standings: [{ pos: 1, team: { value: "A", tone: "red" }, played: 1, pts: 1 }] },
        ),
      ),
    ).toMatchObject({
      path: "/data/standings/0/team/tone",
    });
  });

  it("refuses bound rows past the cap with the table's own way out", () => {
    const rows = Array.from({ length: LIMITS.maxListItems + 1 }, (_, i) => ({
      pos: i + 1,
      team: "T",
      played: 1,
      pts: 1,
    }));
    expect(refusal(table({ rows: { path: "/standings" } }, { standings: rows }))).toMatchObject({
      path: "/data/standings",
      message: `at most ${LIMITS.maxListItems} here, the most a Table.rows takes (got ${LIMITS.maxListItems + 1})`,
      hint: expect.stringMatching(/a Table under each heading/),
    });
  });

  it("reads a table per item of a list by relative path, and refuses only the group that is wrong", () => {
    const card = {
      components: [
        { id: "root", component: "List", children: { componentId: "division", path: "/divisions" } },
        { id: "division", component: "Column", children: ["name", "standings"] },
        { id: "name", component: "Text", text: { path: "name" }, variant: "h3" },
        { id: "standings", component: "Table", columns: COLUMNS, rows: { path: "rows" } },
      ],
    };
    const good = { name: "North", rows: LEAGUE };
    const bad = { name: "South", rows: [{ pos: 1, team: "A", played: 1, pts: 1, extra: "fine" }, [2, "B", 1, 1]] };
    expect(validateCardStructure({ ...card, data: { divisions: [good, good] } }).ok).toBe(true);
    expect(refusal({ ...card, data: { divisions: [good, bad] } })).toMatchObject({ path: "/data/divisions/1/rows/1" });
  });

  it("is what ui_update holds a patched card to: checkBoundLists on the stored spec and the new data", () => {
    const spec = stored(table({ rows: { path: "/standings" } }, { standings: LEAGUE }));
    expect(checkBoundLists({ components: [spec] }, { standings: LEAGUE })).toEqual({ ok: true });
    const patched = [
      ...LEAGUE,
      { pos: 4, team: "Spurs", played: 30, pts: "fifty" },
      { pos: 5, team: ["Chelsea"], played: 30, pts: 50 },
    ];
    expect(checkBoundLists({ components: [spec] }, { standings: patched })).toEqual({
      ok: false,
      errors: [
        {
          path: "/data/standings/4/team",
          message: "a cell is a short text or a number",
          hint: expect.stringMatching(/a pill/),
        },
      ],
    });
  });

  it("never throws on hostile input: broken columns, prototype keys, cycles of reference", () => {
    const hostile = [
      { components: [{ id: "root", component: "Table", columns: [null, 4, { key: 7 }], rows: { path: "/r" } }] },
      { components: [{ id: "root", component: "Table", columns: COLUMNS, rows: { path: "/__proto__" } }] },
    ];
    for (const card of hostile) {
      expect(() => checkBoundLists(card, { r: [{ pos: 1 }] })).not.toThrow();
    }
    // A row's own __proto__ key (JSON.parse makes one) is no column's and never reaches the prototype.
    const row = JSON.parse('{ "pos": 1, "team": "A", "played": 1, "pts": 1, "__proto__": { "polluted": true } }');
    expect(validateCardStructure(table({ rows: { path: "/r" } }, { r: [row] })).ok).toBe(false);
    expect(refusal(table({ rows: [row] }))).toMatchObject({
      path: "/components/0/rows/0/__proto__",
      message: "no column reads __proto__",
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(readTable(COLUMNS, [row]).rows[0]).toHaveLength(4);
  });
});

describe("Table: one reading for the card and the channels", () => {
  it("reads a cell: a text on one line, a number, a pill's tone, a mark, nothing for an empty or unreadable value", () => {
    expect(readTableCell("  Arsenal \n FC ")).toEqual({ text: "Arsenal FC", numeric: false });
    expect(readTableCell(72)).toEqual({ text: "72", numeric: true });
    expect(readTableCell(-3.5)).toEqual({ text: "-3.5", numeric: true });
    expect(readTableCell({ value: "Promoted", tone: "success" })).toEqual({
      text: "Promoted",
      numeric: false,
      tone: "success",
    });
    expect(readTableCell({ value: "Lufthansa", mark: "Lufthansa" })).toEqual({
      text: "Lufthansa",
      numeric: false,
      mark: "Luf",
    });
    expect(readTableCell({ value: "", mark: "LH" })).toEqual({ text: "", numeric: false, mark: "LH" });
    expect(readTableCell({ value: "A", tone: "chartreuse" })).toEqual({ text: "A", numeric: false });
    for (const nothing of [
      null,
      undefined,
      "",
      "   ",
      true,
      [],
      {},
      { value: { path: "/x" } },
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(readTableCell(nothing), JSON.stringify(nothing)).toBeNull();
    }
    for (const tone of TONES) {
      expect(readTableCell({ value: "x", tone })?.tone).toBe(tone);
    }
  });

  it("reads a table: figures to the end unless the column says, the row named by its first text column and the figures before it", () => {
    const read = readTable(
      [...COLUMNS.slice(0, 3), { label: "Pts", key: "pts", align: "center", width: "fill" }],
      [...LEAGUE, "not a row", { pos: 4, team: null, played: 30, pts: 58 }],
    );
    expect(read.columns).toEqual([
      { label: "Pos", key: "pos", align: "end", fill: false },
      { label: "Team", key: "team", align: "start", fill: false },
      { label: "P", key: "played", align: "end", fill: false },
      { label: "Pts", key: "pts", align: "center", fill: true },
    ]);
    expect(read.rows).toHaveLength(4);
    expect(read.rows[0][1]).toEqual({ text: "Arsenal", numeric: false, mark: "ARS" });
    expect(read.rows[3][1]).toBeNull();
    expect(read.lead).toBe(1);
    // A statement names its rows by its first column, the date; a table of figures alone by its first column.
    expect(
      readTable(
        [
          { label: "Date", key: "d" },
          { label: "Amount", key: "a" },
        ],
        [{ d: "3 Oct", a: -42.1 }],
      ).lead,
    ).toBe(0);
    expect(
      readTable(
        [
          { label: "Year", key: "y" },
          { label: "Sales", key: "s" },
        ],
        [{ y: 2024, s: 10 }],
      ).lead,
    ).toBe(0);
    // A column of text that is empty in every row does not name the row.
    expect(
      readTable(
        [
          { label: "#", key: "n" },
          { label: "Note", key: "x" },
          { label: "Team", key: "t" },
        ],
        [{ n: 1, x: null, t: "A" }],
      ).lead,
    ).toBe(2);
    expect(readTable(undefined, { path: "/rows" })).toEqual({ columns: [], rows: [], lead: 0 });
  });
});

describe("Table: rendered nodes", () => {
  it("counts the table and a node per row it draws, written or bound, up to the rows' cap", () => {
    expect(countRenderedNodes({ components: [stored(table({ rows: LEAGUE }))] }, {})).toBe(1 + LEAGUE.length);
    const bound = { components: [stored(table({ rows: { path: "/r" } }, { r: LEAGUE }))] };
    expect(countRenderedNodes(bound, { r: LEAGUE })).toBe(1 + LEAGUE.length);
    expect(countRenderedNodes(bound, {})).toBe(1);
    const many = Array.from({ length: LIMITS.maxListItems + 50 }, () => ({}));
    expect(countRenderedNodes(bound, { r: many })).toBe(1 + LIMITS.maxListItems);
  });
});
