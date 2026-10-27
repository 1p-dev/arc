---
name: blender
description: "Blender on the person's own computer, through Sidekick and Blender's Python: open, change, convert or render a .blend headless, preview one beside the chat as GLB, script the scene open on their screen without clicking, and bring a model made here into Blender. Triggers: Blender, .blend, bpy, Blender Python, render in Blender, put it in Blender, Blender scene."
tier: deferred
tags: [blender, blend, bpy, python, 3d, render, scene, sidekick, glb, gltf, import, export, headless]
metadata:
  player-one:
    emoji: "🟠"
disable-model-invocation: true
---

# Blender

Blender runs on the person's computer, which you reach through Sidekick (`sidekick-router`, then `sidekick-use`). Full access runs commands there (`exec` with `host: "node"`), and Blender's own Python does the work. Drive Blender with `bpy`, never with clicks, shortcuts or screenshots of its window: one script call replaces a dozen unverifiable clicks. Take a screenshot only to show the person the result.

Blender is at `C:\Program Files\Blender Foundation\Blender <version>\blender.exe` on Windows and `/Applications/Blender.app/Contents/MacOS/Blender` on a Mac; ask when it is elsewhere.

## A file, headless

`blender -b <file.blend> --python <script.py>` opens the file with no window, runs the script and exits; leave out the file to start from Blender's default scene. Write the script onto their computer first (`oc_nodes` `fs_write`, or a here-string in the shell), and save to a new file (`bpy.ops.wm.save_as_mainfile(filepath=...)`) unless they asked for theirs to change.

- **Preview a .blend beside the chat:** export it, `bpy.ops.export_scene.gltf(filepath="<name>.glb", export_format="GLB")`, bring the GLB back (`oc_nodes` `fs_read` hands a binary over as a file here), copy it into the workspace and open it in a tab (`3d-models`).
- **A still:** `blender -b <file.blend> -o <folder>/preview_ -F PNG -f 1` renders frame 1.
- **A model made here into Blender:** copy the GLB to their computer and `bpy.ops.import_scene.gltf(filepath=...)` it into a new or existing file. Make it with `3d-editing`.

## The scene open on their screen

A running Blender takes no commands from outside, so its unsaved scene cannot be scripted where it stands. Ask them to save it. Then either work on the saved file headless and have them reopen it, or relaunch Blender with a runner that executes any script dropped into a folder inside the live session:

```python
import bpy, pathlib, runpy, traceback

INBOX = pathlib.Path.home() / "blender-inbox"
INBOX.mkdir(exist_ok=True)

def run_inbox():
    for script in sorted(INBOX.glob("*.py")):
        try:
            runpy.run_path(str(script), run_name="__main__")
            script.rename(script.with_suffix(".done"))
        except Exception:
            script.with_suffix(".error").write_text(traceback.format_exc())
            script.unlink()
    return 1.0

bpy.app.timers.register(run_inbox, persistent=True)
```

Start it with `blender <file.blend> --python <runner.py>` (on Windows through `Start-Process`, so the shell returns), then write each change as a `.py` into the inbox and read back its `.done` or `.error`. From a timer there is no window context, so work through `bpy.data` and `bpy.context.scene`; an operator that needs a 3D view fails there.
