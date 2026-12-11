import { COMPONENTS } from "../host/canon";
import { VIEW_COMPONENTS, buildViews } from "../host/registry";
import REGISTRY_A, { registryA } from "./registry-a";

const NAMES = [
  "Text",
  "Icon",
  "Row",
  "Column",
  "List",
  "Card",
  "Divider",
  "Button",
  "TextField",
  "CheckBox",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
  "Badge",
  "Link",
  "Grid",
  "FactList",
  "Tabs",
  "Disclosure",
  "Segmented",
  // DECISIONS 61 (lane cards-components-3)
  "Route",
  "Rating",
  // DECISIONS 67 (lane cards-canon-4b)
  "Mark",
  // DECISIONS 86 (lane cards-table)
  "Table",
  // DECISIONS 92 (lane cards-chart)
  "Chart",
  // T-1204 / D-1204 (five visualisations)
  "OrgChart",
  "Meter",
];

describe("registry-a", () => {
  it("maps exactly the twenty components-a names, and the ruling-61, ruling-67, ruling-86 and ruling-92 primitives, to components", () => {
    expect(Object.keys(REGISTRY_A).sort()).toEqual([...NAMES].sort());
    for (const name of NAMES) {
      const component = REGISTRY_A[name];
      expect(typeof component === "function" || typeof component === "object", name).toBe(true);
    }
  });

  it("is frozen, so the host merges it rather than editing it", () => {
    expect(Object.isFrozen(REGISTRY_A)).toBe(true);
  });

  it("is also the named export the host's import slot names", () => {
    expect(registryA).toBe(REGISTRY_A);
  });

  it("names only catalogue components, so the host's slot can take it as it is", () => {
    for (const name of NAMES) expect(COMPONENTS, name).toHaveProperty(name);
    const views = buildViews(COMPONENTS, { ...VIEW_COMPONENTS, ...registryA });
    expect(views.map((view) => view.name).sort()).toEqual(Object.keys(COMPONENTS).sort());
    for (const name of NAMES) {
      const view = views.find((candidate) => candidate.name === name);
      expect(view?.view, name).toBe(registryA[name]);
    }
  });
});
