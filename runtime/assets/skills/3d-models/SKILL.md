---
name: 3d-models
description: "3D models and CAD files: which formats the preview draws in 3D (STL, OBJ, GLB/glTF, 3MF, PLY, FBX, DAE, STEP, IGES, BREP, FreeCAD and more), how to show one in a tab, what the person can do with it there (turn, zoom, lighting, edges, views, export to STL/GLB/OBJ/PLY), which formats to ask for instead of DWG, Rhino, IFC or a CAD tool's native files, and where making or changing a model goes (`3d-editing`) or a Blender file (`blender`). Triggers: 3D model, CAD, STL, STEP, IGES, OBJ, glTF, GLB, 3MF, mesh, 3D print, show me the part, convert to STL."
tier: deferred
tags: [3d, cad, model, mesh, stl, step, stp, iges, igs, obj, gltf, glb, 3mf, ply, fbx, dae, brep, fcstd, freecad, 3d-print, convert, preview, viewer]
metadata:
  player-one:
    summary: "Show, view or preview a 3D model or CAD file in a tab (STL, STEP, IGES, OBJ, glTF/GLB, 3MF, PLY, FBX, FreeCAD and more), what the person can do in the viewer (turn, zoom, lighting, edges, views), converting through its Export to STL, GLB, OBJ or PLY (a STEP part to STL for a 3D print), and which format to ask for instead of DWG, Rhino, IFC or SolidWorks files. Not for making or changing a model (`3d-editing`) or a Blender file (`blender`)."
    emoji: "🧊"
disable-model-invocation: true
---

# 3D models and CAD

The preview draws 3D files with WebGL. Open the workspace file in a tab (`panels`, kind `file`) and the person can drag to turn it, right-drag or use two fingers to move it, and scroll or pinch to zoom. The tab's band carries the viewer's own controls: Lighting (environment map, show it behind the model, brightness), Edges, View (fit, front, back, left, right, top, bottom, isometric, perspective or orthographic) and Export. The person's lighting, edges and projection carry over to the next model.

## Formats

- **Drawn in 3D:** STL, OBJ, GLB and glTF, 3MF, PLY, OFF, FBX, DAE (Collada), 3DS, AMF, WRL (VRML), STEP (`.step`, `.stp`), IGES (`.iges`, `.igs`), BREP (`.brep`, `.brp`) and FreeCAD (`.fcstd`). STEP and IGES keep their part colours and assemblies. A STEP file is read in millimetres.
- **Not drawn:** Rhino (`.3dm`), IFC, DWG and DXF, SketchUp, USDZ, and the native files of commercial CAD tools (SolidWorks `.sldprt`/`.sldasm`, Inventor `.ipt`/`.iam`, Fusion `.f3d`, Creo, CATIA, NX). These open as a download. Ask the person to export from their tool: STEP for a CAD part or assembly, GLB for a model with colours and textures, STL for a print. A Blender `.blend` previews as the GLB its own Blender exports (`blender`).
- **One file at a time.** An OBJ's `.mtl` and textures and a glTF's separate `.bin` are not read, so an OBJ shows grey and a split glTF fails. Hand over a GLB when materials matter.
- **Limits:** 200 MB per file; a zip-based file (3MF, FreeCAD, compressed AMF) may unpack to at most 1 GB.

## Converting

The viewer converts what it can draw: open the file in a tab and the person picks Export, then STL, GLB, OBJ (a zip with its `.mtl`) or PLY. That is the way to turn a STEP or IGES part into an STL for a slicer. The export is written from the tessellated model, so it is a mesh: a STEP exported as STL loses its exact surfaces. Point the person at Export rather than converting by hand when they only need the file.

## Making or changing a model

Load `3d-editing`.
