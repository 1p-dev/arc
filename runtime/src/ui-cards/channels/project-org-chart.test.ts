import { describe, expect, it } from "vitest";
import { orgChartLines } from "./project-org-chart.js";

describe("orgChartLines (Telegram projection for OrgChart)", () => {
  it("projects a 3-level asymmetric tree with language-neutral box-drawing connectors, bold root, badge, subtitle, note and caption", () => {
    const lines = orgChartLines(
      {
        id: "org",
        component: "OrgChart",
        root: { path: "/org" },
        caption: { path: "/caption" },
      },
      {
        org: {
          title: "Elena Vance",
          subtitle: "VP Engineering",
          badge: "24",
          children: [
            {
              title: "Platform",
              subtitle: "Marcus Cole",
              tone: "info",
              children: [
                { title: "Runtime", subtitle: "4 engineers", note: "Gateway & tools" },
                { title: "Storage", subtitle: "3 engineers", note: "SQLite & sync" },
              ],
            },
            {
              title: "Product UI",
              subtitle: "Priya Nair",
              children: [{ title: "Web Chat", subtitle: "4 engineers" }],
            },
            {
              title: "Reliability",
              subtitle: "Tomasz Nowak",
              note: "Infra, CI & on-call",
            },
          ],
        },
        caption: "Direct reporting lines effective January 2027.",
      },
    );

    expect(lines).toEqual([
      "**Elena Vance** (24) — VP Engineering",
      "├─ Platform — Marcus Cole",
      "│  ├─ Runtime — 4 engineers · Gateway & tools",
      "│  └─ Storage — 3 engineers · SQLite & sync",
      "├─ Product UI — Priya Nair",
      "│  └─ Web Chat — 4 engineers",
      "└─ Reliability — Tomasz Nowak · Infra, CI & on-call",
      "Direct reporting lines effective January 2027.",
    ]);
  });

  it("uses blank indentation under a last-child branch with grandchildren", () => {
    const lines = orgChartLines(
      { id: "org", component: "OrgChart", root: { path: "/org" } },
      {
        org: {
          title: "CEO",
          children: [
            { title: "Ops" },
            {
              title: "Product",
              children: [{ title: "Design" }, { title: "Mobile" }],
            },
          ],
        },
      },
    );

    expect(lines).toEqual([
      "**CEO**",
      "├─ Ops",
      "└─ Product",
      "   ├─ Design",
      "   └─ Mobile",
    ]);
  });

  it("supports literal root/caption props and relative scope bindings", () => {
    const literal = orgChartLines(
      {
        id: "org",
        component: "OrgChart",
        root: { title: "Acme Holdings", badge: "Holding", note: "Malta" },
        caption: "  Registry   2026  ",
      },
      {},
    );
    expect(literal).toEqual(["**Acme Holdings** (Holding) · Malta", "Registry 2026"]);

    const scoped = orgChartLines(
      {
        id: "org",
        component: "OrgChart",
        root: { path: "tree" },
        caption: { path: "source" },
      },
      {},
      {
        tree: { title: "Division A", children: [{ title: "Squad 1" }] },
        source: "Live roster",
      },
    );
    expect(scoped).toEqual(["**Division A**", "└─ Squad 1", "Live roster"]);
  });

  it("returns an empty array when root is missing, empty, or invalid (zero invented words)", () => {
    expect(orgChartLines({ id: "org", component: "OrgChart", root: { path: "/missing" } }, {})).toEqual([]);
    expect(orgChartLines({ id: "org", component: "OrgChart", root: {} }, {})).toEqual([]);
    expect(orgChartLines({ id: "org", component: "OrgChart", root: { title: "   " } }, {})).toEqual([]);
    expect(orgChartLines({ id: "org", component: "OrgChart" }, {})).toEqual([]);
  });
});
