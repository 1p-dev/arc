/**
 * CAD exporters write pure black for a part that has no colour of its own: Autodesk Inventor's IGES gives every face
 * a colour definition of 0, 0, 0, and OpenCascade hands that on. Drawn as is, the part is a black shape with no
 * shading, which reads as broken (operator, 2026-10-27: "the cube one is black"). In the CAD formats only, an
 * untextured material that is exactly black takes the colour the viewer gives a mesh with none. A mesh format's
 * black (an OBJ's Kd 0 0 0, a glTF's base colour) is the author's and is kept.
 */

const CAD_FILE = /\.(step|stp|iges|igs|brep|brp|fcstd)$/i;

/** The viewer's colour for a part with none: Online 3D Viewer's ImportSettings default, 200, 200, 200. */
const UNCOLOURED = 200 / 255;

interface ColourLike {
  r: number;
  g: number;
  b: number;
  setRGB(r: number, g: number, b: number): unknown;
}

interface MaterialLike {
  color?: ColourLike;
  map?: unknown;
  vertexColors?: boolean;
}

interface NodeLike {
  material?: MaterialLike | MaterialLike[];
  traverse?(visit: (node: NodeLike) => void): void;
}

/** Recolour a CAD model's unset black materials in the drawn object; returns how many it changed. */
export function colourUnsetCadBlack(object: unknown, fileName: string): number {
  const root = object as NodeLike | null;
  if (!CAD_FILE.test(fileName) || typeof root?.traverse !== "function") return 0;
  const visited = new Set<MaterialLike>();
  let changed = 0;
  root.traverse((node) => {
    const materials = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
    for (const material of materials) {
      if (visited.has(material)) continue;
      visited.add(material);
      const colour = material.color;
      if (!colour || material.map || material.vertexColors) continue;
      if (colour.r !== 0 || colour.g !== 0 || colour.b !== 0) continue;
      colour.setRGB(UNCOLOURED, UNCOLOURED, UNCOLOURED);
      changed += 1;
    }
  });
  return changed;
}
