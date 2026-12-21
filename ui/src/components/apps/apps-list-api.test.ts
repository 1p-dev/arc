import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { AppsRequestError, projectIdsToRead, readAppListRows, readMenuKeys, setAppOnMenu } from "./apps-list-api";

/** The Apps page reads the runtime's answers once, here: a row it cannot read is left out, never drawn half-formed. */

describe("the apps list answer", () => {
  it("reads an app that reads and one that does not, keeping the runtime's order", () => {
    const rows = readAppListRows({
      apps: [
        { ref: { source: "arc", name: "arc-live" }, key: "arc/arc-live", ok: true, manifest: { title: "Live arc", description: "An arc.", places: ["page", 4] }, trust: "arc" },
        { ref: { source: "project", projectId: "p1", name: "oops" }, key: "project/p1/oops", ok: false, problems: ["app.json is missing", 7] },
      ],
    });
    expect(rows).toEqual([
      {
        ok: true,
        key: "arc/arc-live",
        ref: { source: "arc", name: "arc-live" },
        title: "Live arc",
        description: "An arc.",
        places: ["page"],
        views: [],
        problems: [],
        trust: "arc",
      },
      {
        ok: false,
        key: "project/p1/oops",
        ref: { source: "project", projectId: "p1", name: "oops" },
        title: "oops",
        description: "",
        places: [],
        views: [],
        problems: ["app.json is missing"],
      },
    ]);
  });

  it("falls back to the folder name when a manifest has no title", () => {
    const [row] = readAppListRows({ apps: [{ ref: { source: "arc", name: "plain" }, key: "arc/plain", ok: true, manifest: {} }] });
    expect(row).toMatchObject({ ok: true, title: "plain", description: "", places: [] });
  });

  it("leaves out rows with no readable ref or key, and reads anything that is not a list as none", () => {
    const rows = readAppListRows({
      apps: [
        null,
        "arc-live",
        { ref: { source: "arc" }, key: "arc/x", ok: true },
        { ref: { source: "elsewhere", name: "x" }, key: "elsewhere/x", ok: true },
        { ref: { source: "project", name: "x" }, key: "project/x", ok: true },
        { ref: { source: "arc", name: "x" }, ok: true },
      ],
    });
    expect(rows).toEqual([]);
    for (const payload of [null, undefined, {}, { apps: "arc-live" }, []]) expect(readAppListRows(payload)).toEqual([]);
  });
});

describe("the menu's keys", () => {
  const answer = (page: unknown) => ({ placements: { page, panel: [], tile: [], window: [] } });

  it("takes the apps placed as Pages and leaves out one that has gone", () => {
    expect(
      readMenuKeys(answer([{ key: "arc/a", missing: false }, { key: "arc/gone", missing: true }, { key: "project/p/b" }, { key: "" }, null])),
    ).toEqual(["arc/a", "project/p/b"]);
  });

  it("reads the places other than the page as no part of the menu", () => {
    expect(readMenuKeys({ placements: { page: [], tile: [{ key: "arc/a" }] } })).toEqual([]);
  });

  it("reads an answer with no page list as an empty menu", () => {
    for (const payload of [null, {}, { placements: {} }, { placements: { page: "arc/a" } }]) expect(readMenuKeys(payload)).toEqual([]);
  });
});

describe("which projects' apps the page reads", () => {
  const projects = [{ id: "a" }, { id: "b" }];

  it("reads the project on screen", () => {
    expect(projectIdsToRead({ enabled: true, allProjects: false, scopeProjectId: "b", projects })).toEqual(["b"]);
  });

  it("reads every project in All projects, but never more than the runtime takes", () => {
    expect(projectIdsToRead({ enabled: true, allProjects: true, scopeProjectId: undefined, projects })).toEqual(["a", "b"]);
    const many = Array.from({ length: 80 }, (_, index) => ({ id: `p${index}` }));
    expect(projectIdsToRead({ enabled: true, allProjects: true, scopeProjectId: undefined, projects: many })).toHaveLength(50);
  });

  it("reads the Default Project, where an agent keeps its apps, when Projects is off", () => {
    expect(projectIdsToRead({ enabled: false, allProjects: false, scopeProjectId: undefined, projects: [] })).toEqual([DEFAULT_PROJECT_ID]);
  });
});

describe("the switch's calls", () => {
  const ref = { source: "arc", name: "arc-live" } as const;
  const frame = (payload: unknown, ok = true, error?: { code: string; message: string }) => ({ type: "res" as const, id: "1", ok, payload, error });

  it("asks for the page place only, and answers the menu as it now stands", async () => {
    const request = vi.fn(async () => frame({ ok: true, placements: { page: [{ key: "arc/arc-live", missing: false }] } }));
    expect(await setAppOnMenu({ request }, ref, true)).toEqual(["arc/arc-live"]);
    expect(request).toHaveBeenCalledWith("apps.place", { ref, place: "page" });
    await setAppOnMenu({ request }, ref, false);
    expect(request).toHaveBeenLastCalledWith("apps.unplace", { ref, place: "page" });
  });

  it("throws the runtime's own sentence for a refusal and for a failed frame", async () => {
    const refused = vi.fn(async () => frame({ ok: false, code: "place_full", message: "At most 20 apps fit in one place." }));
    await expect(setAppOnMenu({ request: refused }, ref, true)).rejects.toThrow(new AppsRequestError("At most 20 apps fit in one place."));
    const failed = vi.fn(async () => frame(undefined, false, { code: "UNAVAILABLE", message: "The apps service could not finish apps.place." }));
    await expect(setAppOnMenu({ request: failed }, ref, true)).rejects.toThrow("The apps service could not finish apps.place.");
  });
});
