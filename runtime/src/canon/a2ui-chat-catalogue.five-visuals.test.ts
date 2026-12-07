import { describe, expect, it } from "vitest";
import {
  CHART_KINDS,
  CHART_MAX_POINTS,
  CHART_MAX_SERIES,
  chartInData,
  checkBoundLists,
  CHOICE_COMPONENT_NAMES,
  COLLECTION_COMPONENT_NAMES,
  COMPONENTS,
  countRenderedNodes,
  FLOW_DIRECTIONS,
  FLOW_EDGE_LABEL_MAX_CHARS,
  FLOW_EDGE_STYLES,
  FLOW_MAX_EDGES,
  FLOW_MAX_NODES,
  FLOW_NODE_ID_PATTERN,
  FLOW_NODE_LABEL_MAX_CHARS,
  FLOW_NODE_STATUSES,
  FLOW_NODE_SUBLABEL_MAX_CHARS,
  flowInData,
  INPUT_COMPONENT_NAMES,
  LIMITS,
  meterInData,
  ORG_CHART_BADGE_MAX_CHARS,
  ORG_CHART_MAX_CHILDREN,
  ORG_CHART_MAX_DEPTH,
  ORG_CHART_MAX_NODES,
  orgChartInData,
  readChart,
  readFlow,
  readMeter,
  readOrgChart,
  readTimeline,
  RECORD_FIELDS,
  TIMELINE_GROUP_MAX_CHARS,
  TIMELINE_LABEL_MAX_CHARS,
  TIMELINE_MAX_MILESTONES,
  TIMELINE_MAX_ROWS,
  TIMELINE_MILESTONE_LABEL_MAX_CHARS,
  TIMELINE_SUBLABEL_MAX_CHARS,
  TIMELINE_TODAY_LABEL_MAX_CHARS,
  TIMELINE_UNIT_MAX_CHARS,
  timelineInData,
  validateCardStructure,
} from "./a2ui-chat-catalogue.mjs";

type Component = Record<string, unknown> & { id: string; component: string };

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

// ── Visual 1: OrgChart ────────────────────────────────────────────────────

describe("Visual 1: OrgChart", () => {
  const orgCard = (props: Record<string, unknown>, data?: Record<string, unknown>) => ({
    components: [{ id: "root", component: "OrgChart", ...props }],
    ...(data ? { data } : {}),
  });

  it("publishes canon constants, component spec, and is not a choice/input/collection", () => {
    expect(ORG_CHART_MAX_DEPTH).toBe(4);
    expect(ORG_CHART_MAX_NODES).toBe(30);
    expect(ORG_CHART_MAX_CHILDREN).toBe(12);
    expect(ORG_CHART_BADGE_MAX_CHARS).toBe(24);
    expect(COMPONENTS.OrgChart.children).toBe("none");
    expect(COMPONENTS.OrgChart.props.root).toMatchObject({ kind: "object", required: true, bindable: true });
    expect(COMPONENTS.OrgChart.props.caption).toMatchObject({
      kind: "string",
      bindable: true,
      max: LIMITS.maxFieldLabelChars,
    });
    for (const list of [CHOICE_COMPONENT_NAMES, INPUT_COMPONENT_NAMES, COLLECTION_COMPONENT_NAMES]) {
      expect(list).not.toContain("OrgChart");
    }
  });

  it("accepts a valid 4-level tree literal and bound, and counts every node in countRenderedNodes", () => {
    const tree = {
      title: "Elena Vance",
      subtitle: "VP Engineering",
      note: "HQ",
      badge: "24",
      tone: "brand",
      children: [
        {
          title: "Platform",
          children: [
            {
              title: "Core",
              children: [{ title: "Runtime", badge: "DRI", tone: "info" }],
            },
          ],
        },
        { title: "Product", tone: "neutral" },
      ],
    };
    expect(stored(orgCard({ root: tree, caption: "Q4 org" })).root).toEqual(tree);
    expect(stored(orgCard({ root: { path: "/org" } }, { org: tree })).root).toEqual({ path: "/org" });
    expect(countRenderedNodes(orgCard({ root: tree }), {})).toBe(1 + 5);
    expect(countRenderedNodes(orgCard({ root: { path: "/org" } }), { org: tree })).toBe(1 + 5);
  });

  it("refuses depth > 4, total nodes > 30, direct children > 12, long badge, unknown/prototype keys, and empty title", () => {
    const deep = {
      title: "L1",
      children: [
        { title: "L2", children: [{ title: "L3", children: [{ title: "L4", children: [{ title: "L5" }] }] }] },
      ],
    };
    expect(refusal(orgCard({ root: deep }))).toMatchObject({
      path: "/components/0/root/children/0/children/0/children/0/children",
      message: expect.stringContaining("4 levels"),
    });
    expect(orgChartInData(orgCard({ root: { path: "/org" } }), { org: deep })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/org/children/0/children/0/children/0/children" }],
    });

    // 31 nodes across 3 levels (1 + 3 * 10 = 31)
    const tooManyNodes = {
      title: "CEO",
      children: Array.from({ length: 3 }, (_, g) => ({
        title: `VP ${g}`,
        children: Array.from({ length: 9 }, (_, i) => ({ title: `Lead ${g}-${i}` })),
      })),
    };
    expect(refusal(orgCard({ root: tooManyNodes }))).toMatchObject({
      path: "/components/0/root",
      message: expect.stringContaining("30 nodes"),
    });

    // 13 direct children
    const tooWide = {
      title: "CEO",
      children: Array.from({ length: 13 }, (_, i) => ({ title: `Team ${i}` })),
    };
    expect(refusal(orgCard({ root: tooWide }))).toMatchObject({
      path: "/components/0/root/children",
      message: expect.stringContaining("12 direct children"),
    });

    // Badge > 24 chars
    expect(refusal(orgCard({ root: { title: "CEO", badge: "x".repeat(25) } }))).toMatchObject({
      path: "/components/0/root/badge",
      message: expect.stringContaining("24"),
    });

    // Strict allow-list in both literal and bound data
    expect(refusal(orgCard({ root: { title: "CEO", role: "Lead" } }))).toMatchObject({
      path: "/components/0/root/role",
      message: "an OrgChart node has no role",
    });
    expect(orgChartInData(orgCard({ root: { path: "/org" } }), { org: { title: "CEO", extra: 1 } })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/org/extra", message: "an OrgChart node has no extra" }],
    });

    // Prototype key
    const hostile = JSON.parse('{ "title": "CEO", "__proto__": { "polluted": true } }');
    expect(refusal(orgCard({ root: hostile }))).toMatchObject({ path: "/components/0/root/__proto__" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Empty title
    expect(refusal(orgCard({ root: { title: "   " } }))).toMatchObject({ path: "/components/0/root/title" });
    expect(refusal(orgCard({ root: { path: "/org" } }, { org: { title: "" } }))).toMatchObject({
      path: "/data/org/title",
    });
  });

  it("readOrgChart normalises whitespace, validates tone, drops empty optionals, and guards cycles", () => {
    expect(readOrgChart(null)).toBeNull();
    expect(readOrgChart({ title: "   " })).toBeNull();
    expect(
      readOrgChart({
        title: "  Elena\nVance ",
        subtitle: " VP   Eng ",
        note: "   ",
        badge: " 24 ",
        tone: "loud",
        children: [{ title: "  " }, { title: "Platform", tone: "success", children: [] }],
      }),
    ).toEqual({
      title: "Elena Vance",
      subtitle: "VP Eng",
      badge: "24",
      children: [{ title: "Platform", tone: "success" }],
    });

    // Cyclic JS object never throws or loops
    const cyclic: Record<string, unknown> = { title: "Loop" };
    cyclic.children = [cyclic];
    expect(readOrgChart(cyclic)).toEqual({ title: "Loop" });
  });
});

// ── Visual 2: Flow ────────────────────────────────────────────────────────

describe("Visual 2: Flow", () => {
  const NODES = [
    {
      id: "submit",
      label: "Submit claim",
      sublabel: "Receipt & category",
      tone: "brand",
      status: "done",
      icon: "file-text",
    },
    { id: "review", label: "Manager review", status: "active", icon: "user" },
    { id: "payout", label: "Payout", tone: "success", status: "todo" },
  ];
  const EDGES = [
    { from: "submit", to: "review", label: ">= £500", tone: "warning", style: "solid" },
    { from: "review", to: "payout", label: "Approve", tone: "success", style: "solid" },
    { from: "review", to: "submit", label: "Revise", style: "dashed" },
  ];
  const flowCard = (props: Record<string, unknown>, data?: Record<string, unknown>) => ({
    components: [{ id: "root", component: "Flow", ...props }],
    ...(data ? { data } : {}),
  });

  it("publishes canon constants, RECORD_FIELDS, and accepts linear/branched/cyclic/empty flows", () => {
    expect(FLOW_MAX_NODES).toBe(16);
    expect(FLOW_MAX_EDGES).toBe(28);
    expect(FLOW_NODE_LABEL_MAX_CHARS).toBe(48);
    expect(FLOW_NODE_SUBLABEL_MAX_CHARS).toBe(72);
    expect(FLOW_EDGE_LABEL_MAX_CHARS).toBe(32);
    expect(FLOW_NODE_STATUSES).toEqual(["todo", "active", "done", "error", "skipped"]);
    expect(FLOW_EDGE_STYLES).toEqual(["solid", "dashed"]);
    expect(FLOW_DIRECTIONS).toEqual(["lr", "tb"]);
    expect(FLOW_NODE_ID_PATTERN.test("step_1-a")).toBe(true);
    expect(FLOW_NODE_ID_PATTERN.test("has space")).toBe(false);
    expect(Object.keys(RECORD_FIELDS["Flow.nodes"])).toEqual(["id", "label", "sublabel", "tone", "status", "icon"]);
    expect(Object.keys(RECORD_FIELDS["Flow.edges"])).toEqual(["from", "to", "label", "tone", "style"]);

    expect(stored(flowCard({ nodes: NODES, edges: EDGES, direction: "lr", caption: "Expenses" }))).toMatchObject({
      component: "Flow",
      direction: "lr",
    });
    // Empty flow is valid (supports bound/live updates)
    expect(stored(flowCard({ nodes: [], edges: [] })).nodes).toEqual([]);
    // Bound flow
    expect(
      stored(flowCard({ nodes: { path: "/nodes" }, edges: { path: "/edges" } }, { nodes: NODES, edges: EDGES })),
    ).toMatchObject({ nodes: { path: "/nodes" } });
    expect(countRenderedNodes(flowCard({ nodes: NODES, edges: EDGES }), {})).toBe(1 + 3 + 3);
  });

  it("refuses duplicate node ids, unknown edge targets with nearest hint, self-loops, duplicate edges, reserved icons, and caps", () => {
    // Duplicate node id
    expect(
      refusal(
        flowCard({
          nodes: [
            { id: "a", label: "One" },
            { id: "a", label: "Two" },
          ],
          edges: [],
        }),
      ),
    ).toMatchObject({ path: "/components/0/nodes/1/id", message: expect.stringContaining('duplicate node id "a"') });

    // Unknown edge target with nearest hint
    expect(refusal(flowCard({ nodes: NODES, edges: [{ from: "submit", to: "reveiw" }] }))).toEqual({
      path: "/components/0/edges/0/to",
      message: 'no node has id "reveiw"',
      hint: 'did you mean "review"?',
    });

    // Self-loop
    expect(refusal(flowCard({ nodes: NODES, edges: [{ from: "submit", to: "submit" }] }))).toMatchObject({
      path: "/components/0/edges/0/to",
      message: "a step cannot arrow to itself",
    });

    // Duplicate edge (same from, to, normalised label)
    expect(
      refusal(
        flowCard({
          nodes: NODES,
          edges: [
            { from: "submit", to: "review", label: " Go " },
            { from: "submit", to: "review", label: "Go" },
          ],
        }),
      ),
    ).toMatchObject({ path: "/components/0/edges/1", message: expect.stringContaining("duplicate edge") });

    // Reserved icon blocked
    expect(refusal(flowCard({ nodes: [{ id: "a", label: "Auth", icon: "lock" }], edges: [] }))).toMatchObject({
      path: "/components/0/nodes/0/icon",
      message: 'icon "lock" is reserved',
    });

    // Over cap (17 nodes, 29 edges)
    const manyNodes = Array.from({ length: 17 }, (_, i) => ({ id: `n${i}`, label: `Node ${i}` }));
    expect(refusal(flowCard({ nodes: manyNodes, edges: [] }))).toMatchObject({ path: "/components/0/nodes" });
    expect(
      checkBoundLists(flowCard({ nodes: { path: "/nodes" }, edges: { path: "/edges" } }), {
        nodes: manyNodes,
        edges: [],
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/nodes" }] });

    const sixteen = manyNodes.slice(0, 16);
    const manyEdges = Array.from({ length: 29 }, (_, i) => ({
      from: `n${i % 15}`,
      to: `n${(i % 15) + 1}`,
      label: `e${i}`,
    }));
    expect(refusal(flowCard({ nodes: sixteen, edges: manyEdges }))).toMatchObject({ path: "/components/0/edges" });
    expect(
      flowInData(flowCard({ nodes: { path: "/nodes" }, edges: { path: "/edges" } }), {
        nodes: NODES,
        edges: [{ from: "submit", to: "payot" }],
      }),
    ).toMatchObject({
      ok: false,
      errors: [{ path: "/data/edges/0/to", hint: 'did you mean "payout"?' }],
    });
  });

  it("readFlow classifies cycle back-edges, resolves tone from status, and computes forward layers & topological order", () => {
    const read = readFlow({ nodes: NODES, edges: EDGES, direction: "tb" });
    expect(read.direction).toBe("tb");
    expect(read.nodes.map((n) => [n.id, n.resolvedTone])).toEqual([
      ["submit", "brand"], // explicit tone wins over status "done"
      ["review", "info"], // derived from status "active"
      ["payout", "success"],
    ]);
    expect(read.edges.map((e) => [e.from, e.to, e.backEdge])).toEqual([
      ["submit", "review", false],
      ["review", "payout", false],
      ["review", "submit", true],
    ]);
    expect(read.layers).toEqual({ submit: 0, review: 1, payout: 2 });
    expect(read.order).toEqual(["submit", "review", "payout"]);
  });
});

// ── Visual 3 & 5: Chart extensions (`groupedBar`, `stackedBar`, `sparkline`) ─

describe("Visual 3 & 5: Chart extensions", () => {
  const chartCard = (props: Record<string, unknown>, data?: Record<string, unknown>) => ({
    components: [{ id: "root", component: "Chart", ...props }],
    ...(data ? { data } : {}),
  });

  it("publishes extended CHART_KINDS, CHART_MAX_POINTS, CHART_MAX_SERIES", () => {
    expect(CHART_KINDS).toEqual(["bar", "line", "groupedBar", "stackedBar", "sparkline"]);
    expect(CHART_MAX_POINTS).toEqual({ bar: 12, line: 60, groupedBar: 8, stackedBar: 12, sparkline: 30 });
    expect(CHART_MAX_SERIES).toEqual({ line: 2, groupedBar: 4, stackedBar: 5 });
  });

  it("validates groupedBar (2-4 series, null gaps, negatives, cap 8) and refuses invalid shapes", () => {
    const valid = {
      kind: "groupedBar",
      series: ["Direct", "Partner", "Self-serve"],
      points: [
        { label: "Q1", values: [42, null, -5] },
        { label: "Q2", values: [48, 31, 24] },
      ],
      unit: "£",
      highlight: "Q2",
    };
    expect(stored(chartCard(valid))).toMatchObject({ kind: "groupedBar", highlight: "Q2" });
    expect(
      stored(
        chartCard(
          { kind: "groupedBar", series: { path: "/series" }, points: { path: "/points" } },
          { series: valid.series, points: valid.points },
        ),
      ),
    ).toMatchObject({ series: { path: "/series" } });

    // Refuses 1 series
    expect(
      refusal(chartCard({ kind: "groupedBar", series: ["Only"], points: [{ label: "Q1", values: [1] }] })),
    ).toMatchObject({ path: "/components/0/series", hint: expect.stringContaining('kind: "bar"') });

    // Refuses 5 series on groupedBar (cap 4)
    expect(
      refusal(
        chartCard({
          kind: "groupedBar",
          series: ["A", "B", "C", "D", "E"],
          points: [{ label: "Q1", values: [1, 2, 3, 4, 5] }],
        }),
      ),
    ).toMatchObject({ path: "/components/0/series" });

    // Refuses mismatched values length, all-null row, compare, and tone
    expect(
      refusal(chartCard({ kind: "groupedBar", series: ["A", "B"], points: [{ label: "Q1", values: [1, 2, 3] }] })),
    ).toMatchObject({ path: "/components/0/points/0/values" });
    expect(
      refusal(chartCard({ kind: "groupedBar", series: ["A", "B"], points: [{ label: "Q1", values: [null, null] }] })),
    ).toMatchObject({ path: "/components/0/points/0/values" });
    expect(refusal(chartCard({ ...valid, compare: [{ label: "Q1", value: 1 }] }))).toMatchObject({
      path: "/components/0/compare",
    });
    expect(refusal(chartCard({ ...valid, tone: "success" }))).toMatchObject({ path: "/components/0/tone" });
    // Refuses bare { label, value }
    expect(
      refusal(chartCard({ kind: "groupedBar", series: ["A", "B"], points: [{ label: "Q1", value: 10 }] })),
    ).toMatchObject({ path: "/components/0/points/0/value", hint: expect.stringContaining("values:") });
    // Cap 9 categories refused
    const nine = Array.from({ length: 9 }, (_, i) => ({ label: `C${i}`, values: [1, 2] }));
    expect(refusal(chartCard({ kind: "groupedBar", series: ["A", "B"], points: nine }))).toMatchObject({
      path: "/components/0/points",
    });
  });

  it("validates stackedBar (2-5 series, cap 12, refuses negatives, nulls, all-zero rows) and computes 100%-summing shares", () => {
    const valid = {
      kind: "stackedBar",
      series: ["Web", "Telegram", "Email", "Voice", "Other"],
      points: [
        { label: "Q1", values: [1, 1, 1, 0, 0] },
        { label: "Q2", values: [40, 30, 20, 5, 5] },
      ],
    };
    expect(stored(chartCard(valid))).toMatchObject({ kind: "stackedBar" });

    // Negative refused
    expect(
      refusal(chartCard({ kind: "stackedBar", series: ["A", "B"], points: [{ label: "Q1", values: [10, -2] }] })),
    ).toMatchObject({
      path: "/components/0/points/0/values/1",
      hint: expect.stringContaining("use groupedBar instead"),
    });

    // Null refused
    expect(
      refusal(chartCard({ kind: "stackedBar", series: ["A", "B"], points: [{ label: "Q1", values: [10, null] }] })),
    ).toMatchObject({ path: "/components/0/points/0/values/1" });

    // All-zero row refused
    expect(
      refusal(chartCard({ kind: "stackedBar", series: ["A", "B"], points: [{ label: "Q1", values: [0, 0] }] })),
    ).toMatchObject({ path: "/components/0/points/0/values" });

    // Bound validation via chartInData
    expect(
      chartInData(chartCard({ kind: "stackedBar", series: { path: "/s" }, points: { path: "/p" } }), {
        s: ["A", "B"],
        p: [{ label: "Q1", values: [10, -1] }],
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/p/0/values/1" }] });

    // Largest-remainder rounding sums to exact 100
    const reading = readChart({ ...valid, highlight: "Q2" });
    expect(reading.kind).toBe("stackedBar");
    expect(reading.mark).toBe(1);
    expect(reading.series).toEqual(valid.series);
    expect(reading.groups?.[0]?.shares).toEqual([34, 33, 33, 0, 0]);
    expect(reading.groups?.[0]?.shares?.reduce((a, b) => a + b, 0)).toBe(100);
    expect(reading.groups?.[1]?.shares).toEqual([40, 30, 20, 5, 5]);
  });

  it("validates sparkline (number[] or { label, value }[], cap 30, bindable tone, refuses compare/series/highlight)", () => {
    expect(
      stored(chartCard({ kind: "sparkline", points: [9800, 10250, 12480], tone: "success", unit: "£" })),
    ).toMatchObject({
      kind: "sparkline",
      tone: "success",
    });
    expect(
      stored(
        chartCard({
          kind: "sparkline",
          points: [
            { label: "Mon", value: 1 },
            { label: "Tue", value: 2 },
          ],
          tone: { path: "/t" },
        }),
      ),
    ).toMatchObject({ kind: "sparkline" });

    // Refuses compare, series, highlight, and > 30 points
    expect(
      refusal(chartCard({ kind: "sparkline", points: [1, 2], compare: [{ label: "a", value: 1 }] })),
    ).toMatchObject({
      path: "/components/0/compare",
    });
    expect(refusal(chartCard({ kind: "sparkline", points: [1, 2], series: ["A", "B"] }))).toMatchObject({
      path: "/components/0/series",
    });
    expect(refusal(chartCard({ kind: "sparkline", points: [1, 2], highlight: "a" }))).toMatchObject({
      path: "/components/0/highlight",
    });
    expect(refusal(chartCard({ kind: "sparkline", points: Array.from({ length: 31 }, (_, i) => i) }))).toMatchObject({
      path: "/components/0/points",
    });

    // Optional empty/omitted bound sparkline passes cleanly
    expect(
      checkBoundLists(chartCard({ kind: "sparkline", points: { path: "/spark" }, tone: { path: "/tone" } }), {}),
    ).toEqual({ ok: true });
    expect(
      checkBoundLists(chartCard({ kind: "sparkline", points: { path: "/spark" }, tone: { path: "/tone" } }), {
        spark: [1, 2, 3],
        tone: "invalid-tone",
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/tone" }] });

    // readChart sparkline
    expect(readChart({ kind: "sparkline", points: [10, 20, 15], tone: "danger" })).toEqual({
      kind: "sparkline",
      points: [
        { label: "", value: 10 },
        { label: "", value: 20 },
        { label: "", value: 15 },
      ],
      mark: -1,
      names: null,
      tone: "danger",
    });
    expect(readChart({ kind: "sparkline", points: [{ label: "W1", value: 5 }] })).toEqual({
      kind: "sparkline",
      points: [{ label: "W1", value: 5 }],
      mark: -1,
      names: null,
      tone: "brand",
    });
  });
});

// ── Visual 4: Timeline ────────────────────────────────────────────────────

describe("Visual 4: Timeline", () => {
  const tlCard = (props: Record<string, unknown>, data?: Record<string, unknown>) => ({
    components: [{ id: "root", component: "Timeline", ...props }],
    ...(data ? { data } : {}),
  });

  const DATE_ROWS = [
    { group: "Phase 1", label: "Design", start: "2026-12-04", end: "2026-12-07", progress: 1, tone: "success" },
    { group: "Phase 1", label: "Sign-off", start: "2026-12-08", milestone: true, tone: "brand" },
    { group: "Phase 2", label: "Build", start: "2026-12-09", end: "2026-12-13", progress: 0.4, tone: "info" },
  ];
  const DATE_MS = [{ label: "Launch", at: "2026-12-16", tone: "success" }];

  it("publishes canon constants, RECORD_FIELDS, and accepts both ISO date/datetime and numeric timelines", () => {
    expect(TIMELINE_MAX_ROWS).toBe(24);
    expect(TIMELINE_MAX_MILESTONES).toBe(8);
    expect(TIMELINE_LABEL_MAX_CHARS).toBe(48);
    expect(TIMELINE_SUBLABEL_MAX_CHARS).toBe(48);
    expect(TIMELINE_GROUP_MAX_CHARS).toBe(32);
    expect(TIMELINE_MILESTONE_LABEL_MAX_CHARS).toBe(32);
    expect(TIMELINE_TODAY_LABEL_MAX_CHARS).toBe(24);
    expect(TIMELINE_UNIT_MAX_CHARS).toBe(16);
    expect(Object.keys(RECORD_FIELDS["Timeline.rows"])).toContain("start");
    expect(Object.keys(RECORD_FIELDS["Timeline.milestones"])).toEqual(["label", "at", "tone"]);

    expect(
      stored(tlCard({ rows: DATE_ROWS, milestones: DATE_MS, today: "2026-12-08", todayLabel: "Today" })),
    ).toMatchObject({ component: "Timeline", today: "2026-12-08" });

    // Numeric mode with numeric literal `today` normalised to decimal string
    const numeric = stored(
      tlCard({
        rows: [
          { label: "Onboarding", start: 1, end: 3, progress: 0.5 },
          { label: "Go live", start: 4, milestone: true },
        ],
        milestones: [{ label: "Gate", at: 3 }],
        today: 2.5,
        unit: "Week",
      }),
    );
    expect(numeric.today).toBe("2.5");
    expect(countRenderedNodes(tlCard({ rows: DATE_ROWS, milestones: DATE_MS }), {})).toBe(1 + 3 + 1);
  });

  it("refuses impossible UTC calendar dates, prose dates, mixed coordinate modes, end < start, missing end, bad progress, and caps", () => {
    // Impossible calendar date 2026-02-30
    expect(refusal(tlCard({ rows: [{ label: "Bad", start: "2026-02-30", end: "2026-03-02" }] }))).toMatchObject({
      path: "/components/0/rows/0/start",
    });

    // Prose date
    expect(refusal(tlCard({ rows: [{ label: "Bad", start: "next Friday", end: "2026-12-12" }] }))).toMatchObject({
      path: "/components/0/rows/0/start",
    });

    // Mixed date + numeric
    expect(
      refusal(
        tlCard({
          rows: [{ label: "A", start: "2026-12-04", end: "2026-12-08" }],
          today: 2,
        }),
      ),
    ).toMatchObject({ path: "/components/0/today", message: expect.stringContaining("mix") });

    // end < start
    expect(refusal(tlCard({ rows: [{ label: "A", start: "2026-12-10", end: "2026-12-08" }] }))).toMatchObject({
      path: "/components/0/rows/0/end",
      message: "end must be on or after start",
    });

    // Missing end on non-milestone
    expect(refusal(tlCard({ rows: [{ label: "A", start: "2026-12-10" }] }))).toMatchObject({
      path: "/components/0/rows/0/end",
    });

    // Progress out of [0, 1]
    expect(
      refusal(tlCard({ rows: [{ label: "A", start: "2026-12-04", end: "2026-12-08", progress: 60 }] })),
    ).toMatchObject({ path: "/components/0/rows/0/progress", hint: expect.stringContaining("0.6") });

    // Over caps (25 rows, 9 milestones)
    const rows25 = Array.from({ length: 25 }, (_, i) => ({ label: `R${i}`, start: i, end: i + 1 }));
    expect(refusal(tlCard({ rows: rows25 }))).toMatchObject({ path: "/components/0/rows" });
    const ms9 = Array.from({ length: 9 }, (_, i) => ({ label: `M${i}`, at: i }));
    expect(refusal(tlCard({ rows: [], milestones: ms9 }))).toMatchObject({ path: "/components/0/milestones" });

    // Bound validation via timelineInData
    expect(
      timelineInData(tlCard({ rows: { path: "/rows" }, today: { path: "/today" } }), {
        rows: [{ label: "A", start: "2026-02-29", end: "2026-03-01" }],
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/rows/0/start" }] });
    expect(
      timelineInData(tlCard({ rows: { path: "/rows" }, today: { path: "/today" } }), {
        rows: [{ label: "A", start: 1, end: 3 }],
        today: "2026-12-08",
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/today" }] });
  });

  it("readTimeline parses pure UTC dates with inclusive day span, datetime mode, numeric mode, and todayPosition", () => {
    const read = readTimeline({
      rows: [
        { label: "One day", start: "2026-12-04", end: "2026-12-04" },
        { label: "Milestone", start: "2026-12-08", milestone: true },
      ],
      milestones: DATE_MS,
      today: "2026-12-08",
      todayLabel: "Today",
    });
    expect(read.mode).toBe("date");
    expect(read.hasTime).toBe(false);
    expect(read.rows[0]?.rawStart).toBe(Date.UTC(2026, 11, 4));
    expect(read.rows[0]?.rawEnd).toBe(Date.UTC(2026, 11, 4));
    // Inclusive calendar day span: 1 full day = 86_400_000 ms
    expect(read.rows[0].end - read.rows[0].start).toBe(86_400_000);
    expect(read.today).toBe(Date.UTC(2026, 11, 8));
    expect(read.todayPosition).toBe("in");

    // Far-future today reports "after" without distorting axis
    const far = readTimeline({
      rows: [{ label: "Sprint", start: 1, end: 4 }],
      today: "20",
      unit: "Week",
    });
    expect(far.mode).toBe("numeric");
    expect(far.today).toBe(20);
    expect(far.todayPosition).toBe("after");
    expect(far.min).toBe(1);
    expect(far.max).toBe(4);
  });
});

// ── Visual 5: Meter ───────────────────────────────────────────────────────

describe("Visual 5: Meter", () => {
  const meterCard = (props: Record<string, unknown>, data?: Record<string, unknown>) => ({
    components: [{ id: "root", component: "Meter", ...props }],
    ...(data ? { data } : {}),
  });

  it("validates literal and bound Meters, allows value > max (over-quota), and supports optional paired omit in tiles", () => {
    // Normal and over-quota allowed
    expect(
      stored(
        meterCard({
          value: 8420,
          max: 10000,
          target: 8000,
          tone: "warning",
          label: "£8.4k / £10k",
          targetLabel: "Plan £8k",
        }),
      ),
    ).toMatchObject({
      component: "Meter",
      value: 8420,
      max: 10000,
    });
    expect(stored(meterCard({ value: 11.8, max: 10, tone: "danger" }))).toMatchObject({ value: 11.8, max: 10 });
    expect(stored(meterCard({ value: 0, max: 100 }))).toMatchObject({ value: 0, max: 100 });

    // Refuses negative value, max <= 0, target <= 0
    expect(refusal(meterCard({ value: -1, max: 100 }))).toMatchObject({
      path: "/components/0/value",
      hint: expect.stringContaining("0 or more"),
    });
    expect(refusal(meterCard({ value: 10, max: 0 }))).toMatchObject({
      path: "/components/0/max",
      message: expect.stringContaining("greater than 0"),
    });
    expect(refusal(meterCard({ value: 10, max: 100, target: 0 }))).toMatchObject({
      path: "/components/0/target",
      message: expect.stringContaining("greater than 0"),
    });

    // Optional paired omit inside repeated tile template
    const tileCard = {
      components: [
        { id: "root", component: "Grid", children: { componentId: "tile", path: "/stats" } },
        { id: "tile", component: "Card", child: "m" },
        {
          id: "m",
          component: "Meter",
          value: { path: "meter/value" },
          max: { path: "meter/max" },
          target: { path: "meter/target" },
          tone: { path: "meter/tone" },
        },
      ],
    };
    expect(
      meterInData(tileCard, {
        stats: [
          { label: "Revenue" }, // no meter -> paired omit allowed
          { label: "Storage", meter: { value: 11.8, max: 10, tone: "danger" } },
        ],
      }),
    ).toEqual({ ok: true });

    // Half-supplied meter refused
    expect(
      meterInData(tileCard, {
        stats: [{ label: "Broken", meter: { value: 50 } }],
      }),
    ).toMatchObject({
      ok: false,
      errors: [{ path: "/data/stats/0/meter/max", message: "a Meter needs both value and max" }],
    });
    expect(
      meterInData(tileCard, {
        stats: [{ label: "Broken", meter: { value: -5, max: 100 } }],
      }),
    ).toMatchObject({
      ok: false,
      errors: [{ path: "/data/stats/0/meter/value" }],
    });
  });

  it("readMeter computes percent, scaleMax, fillRatio, tickRatio (target vs auto over-quota), and exceeded", () => {
    expect(readMeter(null)).toBeNull();
    expect(readMeter({ value: -1, max: 10 })).toBeNull();
    expect(readMeter({ value: 5, max: 0 })).toBeNull();

    // Under-max with explicit target
    expect(
      readMeter({ value: 82, max: 100, target: 90, tone: "info", label: "82 / 100", targetLabel: "SLA 90%" }),
    ).toEqual({
      value: 82,
      max: 100,
      target: 90,
      percent: 82,
      scaleMax: 100,
      fillRatio: 0.82,
      tickRatio: 0.9,
      exceeded: false,
      tone: "info",
      label: "82 / 100",
      targetLabel: "SLA 90%",
    });

    // Over-quota without explicit target -> auto quota tick at max / value
    const over = readMeter({ value: 11.8, max: 10, tone: "danger" })!;
    expect(over.percent).toBe(118);
    expect(over.scaleMax).toBe(11.8);
    expect(over.fillRatio).toBe(1);
    expect(over.tickRatio).toBeCloseTo(10 / 11.8, 6);
    expect(over.exceeded).toBe(true);

    // Under-max without target -> no tick
    expect(readMeter({ value: 40, max: 100 })?.tickRatio).toBeNull();
  });
});
