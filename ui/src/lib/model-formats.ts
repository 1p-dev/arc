/**
 * The 3D model and CAD formats the preview draws (ModelViewer, through Online 3D Viewer), by extension, with the MIME
 * the UI files each under. The `model/` type routes a file to the viewer the way `image/` and `video/` route theirs.
 * Registered types where IANA has one, `model/x-*` otherwise: the `mime` library knows only some of these and files
 * `.3ds` under `image/` and `.fbx` under `application/`, which would send them to the wrong viewer.
 *
 * Native formats of commercial CAD tools (SolidWorks, Inventor, Fusion, Creo, CATIA) and DWG have no open reader that
 * runs in a browser, so they are not here: the platform skill `3d-models` tells the agent to ask for a STEP export.
 */
export const MODEL_FORMAT_MIME: Readonly<Record<string, string>> = {
  // Meshes
  stl: "model/stl",
  obj: "model/obj",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  "3mf": "model/3mf",
  ply: "model/x-ply",
  off: "model/x-off",
  fbx: "model/x-fbx",
  dae: "model/vnd.collada+xml",
  "3ds": "model/x-3ds",
  amf: "model/x-amf",
  wrl: "model/vrml",
  // CAD, parsed by OpenCascade in a worker the UI serves itself (viewers/model/o3dv-libs.ts)
  step: "model/step",
  stp: "model/step",
  iges: "model/iges",
  igs: "model/iges",
  brep: "model/x-brep",
  brp: "model/x-brep",
  fcstd: "model/x-fcstd",
  // Not Rhino (.3dm) or IFC: their parsers write code at run time on the page itself, which its CSP refuses
  // (operator, 2026-10-27: OpenCascade's worker only).
};

const MODEL_MIMES: ReadonlySet<string> = new Set(Object.values(MODEL_FORMAT_MIME));

/** The model MIME for a file name, or null when the 3D viewer does not open it. */
export function modelMimeForName(fileName: string): string | null {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0) return null;
  return MODEL_FORMAT_MIME[fileName.slice(dot + 1).toLowerCase()] ?? null;
}

/** True for a MIME the 3D viewer draws: one of the table's, not any `model/` type (USDZ, X3D and the rest are not). */
export function isModelMime(mimeType: string): boolean {
  return MODEL_MIMES.has(mimeType.split(";")[0].trim().toLowerCase());
}
