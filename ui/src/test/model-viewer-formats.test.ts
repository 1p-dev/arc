import { describe, expect, it } from "vitest";
import { decodeDownloadedFile, inferMimeType } from "@/lib/file-mime";
import { isModelMime, MODEL_FORMAT_MIME, modelMimeForName } from "@/lib/model-formats";
import { sidekickPreviewKind, sidekickPreviewStreamsFromUrl } from "@/lib/sidekick-preview";

// The 3D viewer opens a file by its extension (model-formats.ts): the `model/` MIME routes it the way `image/` and
// `video/` route theirs, whatever the mime library would have called it.

describe("which files the 3D viewer opens", () => {
  it.each(["stl", "obj", "glb", "gltf", "3mf", "ply", "off", "fbx", "dae", "3ds", "amf", "wrl", "step", "stp", "iges", "igs", "brep", "brp", "fcstd"])(
    "opens .%s, in any case",
    (ext) => {
      for (const name of [`part.${ext}`, `PART.${ext.toUpperCase()}`, `a/b/part.${ext}`]) {
        expect(isModelMime(inferMimeType(name)), name).toBe(true);
      }
    },
  );

  it("keeps .3ds out of the image viewer and .fbx out of application/, where the mime library files them", () => {
    expect(inferMimeType("scene.3ds")).toBe("model/x-3ds");
    expect(inferMimeType("rig.fbx")).toBe("model/x-fbx");
  });

  it("does not open Rhino or IFC, whose parsers need eval on the page, nor a model/ type it cannot read", () => {
    for (const name of ["boat.3dm", "house.ifc"]) {
      expect(modelMimeForName(name), name).toBeNull();
      expect(isModelMime(inferMimeType(name)), name).toBe(false);
    }
    for (const mime of ["model/vnd.usdz+zip", "model/x3d+xml", "model/"]) {
      expect(isModelMime(mime), mime).toBe(false);
    }
    expect(modelMimeForName("Makefile")).toBeNull();
    expect(modelMimeForName("archive.step.zip")).toBeNull();
  });

  it("reads a MIME with parameters and in any case", () => {
    expect(isModelMime("Model/STL; charset=binary")).toBe(true);
  });

  it("every format in the table has a model/ MIME", () => {
    for (const [ext, mime] of Object.entries(MODEL_FORMAT_MIME)) {
      expect(mime.startsWith("model/"), ext).toBe(true);
    }
  });

  it("keeps a model whose bytes are text (ASCII STL, STEP, OBJ) for the viewer, not the text editor", () => {
    const ascii = btoa("solid cube\n facet normal 0 0 1\n endfacet\nendsolid cube\n");
    for (const name of ["cube.stl", "part.step", "mesh.obj"]) {
      const decoded = decodeDownloadedFile(ascii, inferMimeType(name));
      expect(decoded.format, name).toBeNull();
      expect(isModelMime(decoded.mimeType), name).toBe(true);
    }
  });

  it("is a viewer window kind of its own in Sidekick, streamed from its signed URL", () => {
    expect(sidekickPreviewKind("bracket.step")).toBe("model");
    expect(sidekickPreviewKind("bracket.step", "application/octet-stream")).toBe("model");
    expect(sidekickPreviewStreamsFromUrl("model")).toBe(true);
    expect(sidekickPreviewKind("boat.3dm")).toBe("unsupported");
  });
});
