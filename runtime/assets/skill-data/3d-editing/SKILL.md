---
name: 3d-editing
parent: 3d-models
description: "Make or change a 3D model or CAD part here: a three.js script run with Node as the default (its install line, booleans, exporting OBJ, STL and GLB from Node), build123d for exact dimensions and STEP, trimesh for changing a mesh someone gave you, and which file to hand over for printing, Blender, a game engine or a CAD tool. Load to make, model, design, edit, scale, combine or export a 3D model."
tier: deferred
tags: [3d, model, cad, make, design, edit, modify, three.js, threejs, node, glb, gltf, obj, stl, step, build123d, trimesh, csg, boolean, export, 3d-print]
metadata:
  player-one:
    emoji: "🛠️"
disable-model-invocation: true
---

# Making and changing 3D models

A model is the output of a script. Write the script, keep it beside the model as its source, run it, and open the result in a tab (`panels`, kind `file`). A change is a change to the script and a re-run. Look at the result before handing it over (render it from a few angles with `playwright`): a file that parses can still have parts floating or inside each other.

## three.js, the default

Node is on every instance. Give the models a folder in the workspace and install there once, about 27 MB in seconds; a script's imports resolve against that folder's `node_modules`, not the toolbox:

```bash
npm install three three-bvh-csg
```

Build from three.js's geometries (box, cylinder, sphere, torus, lathe, extrude, tube) and cut or join with `three-bvh-csg` (`Brush`, `Evaluator`, `SUBTRACTION`, `ADDITION`, `INTERSECTION`). Export with `three/examples/jsm/exporters/`: `OBJExporter` and `STLExporter` work in Node as they are. `GLTFExporter` reads its output through `FileReader`, which Node lacks, so define one first:

```js
globalThis.FileReader ??= class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((result) => {
      this.result = result;
      this.onloadend?.();
    });
  }
};
const glb = await new GLTFExporter().parseAsync(scene, { binary: true });
fs.writeFileSync("model.glb", Buffer.from(glb));
```

Write GLB when colour or several parts matter: the preview draws OBJ and STL in plain grey.

## build123d, for exact dimensions and STEP

For a part someone will machine, print to tolerance or open in a CAD tool: `pip3 install build123d`, once, into the toolbox (about 1 GB and five minutes). It writes STEP (`export_step`), STL (`export_stl`) and GLB (`export_gltf(part, path, binary=True)`).

## trimesh, for a mesh someone gave you

Scale, move, merge, repair or convert an existing mesh: `pip3 install trimesh scipy`. SciPy goes in with it because the image's own SciPy is built for an older numpy and fails to import beside the one trimesh brings.

Small edits to a text format (an OBJ's vertices or materials, a glTF's JSON scene, transforms and materials, an ASCII STL) can be made in the file itself; anything more goes through a script.

## What to hand over

- 3D printing: STL, or 3MF when colour matters.
- Blender, a game engine or the web: GLB. Work in the person's own Blender goes through `blender`.
- A CAD tool: STEP, from build123d.
- OBJ when it is asked for by name.

The viewer's Export menu converts what it draws (`3d-models`), so a person who only needs another format can do it there.
