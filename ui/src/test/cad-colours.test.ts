import { describe, expect, it } from "vitest";
import { colourUnsetCadBlack } from "@/components/workspace/viewers/model/cad-colours";

// Autodesk Inventor's IGES colours every face 0, 0, 0 ("Cube 10x10", the mai test project's cube.igs), which drew as
// a black shape with no shading (operator, 2026-10-27). A CAD file's unset black takes the viewer's own colour; a
// mesh format's black is the author's.

function colour(r: number, g: number, b: number) {
  return {
    r,
    g,
    b,
    setRGB(nr: number, ng: number, nb: number) {
      this.r = nr;
      this.g = ng;
      this.b = nb;
    },
  };
}

function scene(materials: object[]) {
  const nodes = materials.map((material) => ({ material }));
  return { traverse: (visit: (node: object) => void) => [{}, ...nodes].forEach(visit) };
}

describe("a CAD part with no colour of its own", () => {
  it.each(["cube.igs", "CUBE.IGES", "part.step", "part.stp", "solid.brep", "solid.brp", "box.FCStd"])("is drawn grey, not black: %s", (name) => {
    const black = { color: colour(0, 0, 0) };
    expect(colourUnsetCadBlack(scene([black, black]), name)).toBe(1);
    expect(black.color.r).toBeCloseTo(200 / 255);
    expect([black.color.g, black.color.b]).toEqual([black.color.r, black.color.r]);
  });

  it("keeps every other colour, and black that is textured or per vertex", () => {
    const red = { color: colour(1, 0, 0) };
    const nearBlack = { color: colour(0.01, 0.01, 0.01) };
    const textured = { color: colour(0, 0, 0), map: {} };
    const perVertex = { color: colour(0, 0, 0), vertexColors: true };
    expect(colourUnsetCadBlack(scene([red, nearBlack, textured, perVertex, [{ color: colour(0, 0, 0) }]].flat()), "part.step")).toBe(1);
    expect([red.color.r, nearBlack.color.r, textured.color.r, perVertex.color.r]).toEqual([1, 0.01, 0, 0]);
  });

  it("reads a node's list of materials", () => {
    const black = { color: colour(0, 0, 0) };
    const root = { traverse: (visit: (node: object) => void) => visit({ material: [black, { color: colour(0, 1, 0) }] }) };
    expect(colourUnsetCadBlack(root, "part.igs")).toBe(1);
  });

  it("leaves a mesh format's black alone", () => {
    for (const name of ["tyre.obj", "tyre.glb", "tyre.stl", "tyre.fbx", "tyre.3mf"]) {
      const black = { color: colour(0, 0, 0) };
      expect(colourUnsetCadBlack(scene([black]), name), name).toBe(0);
      expect(black.color.r).toBe(0);
    }
  });

  it("does nothing with something that is not a drawn object", () => {
    expect(colourUnsetCadBlack(null, "part.step")).toBe(0);
    expect(colourUnsetCadBlack({}, "part.step")).toBe(0);
  });
});
