---
name: blender
description: "Blender on the person's own computer through Sidekick and Blender's Python: build, change, animate and render scenes with a background Blender, change the scene open in their window through the Blender Lab add-on's bridge, run long renders without blocking, preview a .blend beside the chat, and show them the result. Triggers: Blender, .blend, bpy, Blender Python, put this model in my Blender, make a scene, render it, animate it, change what's open in Blender, Blender MCP."
tier: deferred
tags: [blender, blend, bpy, python, 3d, scene, render, animation, sidekick, bridge, mcp, glb, gltf, obj, import, export, headless, eevee]
metadata:
  player-one:
    emoji: "🟠"
    summary: "Blender on the operator's own computer through Sidekick and Blender's Python: create, change, animate and render 3D scenes and videos with a background Blender, edit or inspect the scene open in their window through the Blender Lab MCP bridge, run long renders and report progress, preview a .blend beside the chat as a GLB. For any Blender, .blend, bpy or Blender render request; viewing other 3D or CAD files is 3d-models."
disable-model-invocation: true
---

# Blender

Blender runs on the person's computer. Reach it with Sidekick (`sidekick-router`, then `sidekick-use`): a computer with a shell (Full access, or Change things with `shell` ticked) runs commands through `exec` with `host: "node"` and `node: "<computer>"`. Find Blender with `Get-Process blender | Select Path`, or under `C:\Program Files\Blender Foundation\Blender <version>\blender.exe`; it is not on `PATH`.

Drive Blender with Python, never with clicks or keys: a script is one call whose result you can read, while keys sent without focus are ignored. `oc_nodes screen_capture` is for looking at the result.

## Background Blender: new scenes, saved files, renders

A separate Blender process against a file. It needs nothing installed and cannot see the window they have open.

```powershell
Set-Content -Path $script -Value $py -Encoding UTF8
& $blender -b --factory-startup --python $script 2>&1 | Select-String 'RESULT|SAVED|Error|Traceback'
```

- Pass a file before `--python` to open it, and leave out `--factory-startup` for their own file. Print marker lines (`print("RESULT", ...)`) and filter on them: Blender's output is noisy.
- Save to a new file (`bpy.ops.wm.save_as_mainfile`) unless they asked for theirs to change, then show it with `Start-Process $blender -ArgumentList ('"' + $blend + '"')`.
- Blender 5 specifics: pick `BLENDER_EEVEE_NEXT` when it is in the engine enum, else `BLENDER_EEVEE`; wrap optional EEVEE settings in try/except, since their names move between versions; `view_transform = 'AgX'`. A Y-up OBJ imports with `bpy.ops.wm.obj_import(filepath=..., forward_axis='NEGATIVE_Z', up_axis='Y', use_split_groups=True)` and arrives without colour, so give each object a material. Video is `file_format = 'FFMPEG'` (and `media_type = 'VIDEO'` on Blender 5), `MPEG4` with `H264`.
- A .blend for the preview beside the chat: export GLB (`bpy.ops.export_scene.gltf(filepath=..., export_format='GLB')`), bring it back and open it in a tab (`3d-models`). A model made here goes the other way as a GLB (`3d-editing`).

## The open window: the Blender Lab bridge

To change or inspect what they have open (unsaved work, a live demo they are watching), use the bridge in Blender Lab's MCP add-on (https://www.blender.org/lab/mcp-server/, Blender 5.1 or later). It is a socket server inside their Blender; talk to it directly from their computer. No MCP server or AI client is involved. The person installs it by dragging the page's drag-and-drop link into Blender: the first drop adds the Blender Lab repository, and they drop it again, sometimes more than once, until Blender shows the add-on to install (it then offers its updates). Downloading it and using Install from Disk also works. Send them the page. Then they start it under Edit > Preferences > Add-ons > MCP > Start MCP Bridge Server (enabled is not listening; it has an auto-start option).

It listens on `localhost:9876`, one Blender at a time: `netstat -ano | Select-String ':9876'` gives the PID, and `Get-Process blender | Select Id,MainWindowTitle` names the window. Start every session by asking it which file answers. A request is `{"type":"execute","strict_json":true,"code":"<python>"}` followed by a NUL byte; the code must set `result` to a JSON-serialisable dict, and the reply is `{"status":"ok","result":{...}}` or `{"status":"error","message":...}`.

```powershell
function Send-Blender([string]$code) {
  $payload = @{ type = 'execute'; strict_json = $true; code = $code } | ConvertTo-Json -Compress
  $client = [System.Net.Sockets.TcpClient]::new(); $client.ReceiveTimeout = 15000; $client.Connect('localhost', 9876)
  $s = $client.GetStream(); $b = [Text.Encoding]::UTF8.GetBytes($payload + [char]0); $s.Write($b,0,$b.Length)
  $buf = New-Object byte[] 4096; $ms = [IO.MemoryStream]::new(); $done=$false
  while(-not $done){ $n=$s.Read($buf,0,$buf.Length); if($n -le 0){break}; $z=[Array]::IndexOf($buf,[byte]0,0,$n); if($z -ge 0){$ms.Write($buf,0,$z);$done=$true}else{$ms.Write($buf,0,$n)} }
  $client.Dispose(); [Text.Encoding]::UTF8.GetString($ms.ToArray())
}
Send-Blender 'import bpy; result = {"file": bpy.data.filepath, "objects": len(bpy.context.scene.objects)}'
```

The code runs on Blender's main thread and their window freezes until it returns, so keep each call short. Motion they should watch goes in a `bpy.app.timers` callback that changes a little each tick and returns `1/30` until done, with `area.tag_redraw()` on the 3D views. Renders never go through the bridge.

## Long renders

Start a detached background Blender and return at once:

```powershell
$p = Start-Process -FilePath $blender -ArgumentList @('-b', ('"' + $blend + '"'), '-a') -RedirectStandardOutput $log -RedirectStandardError $err -WindowStyle Hidden -PassThru
```

Render one mid-animation frame first for the look and the time per frame. Read progress from the log's last `Fra:` line, say when it should finish, and set one `timer` for then carrying the PID, log and output paths; when it fires, show the result or set one more for the time left. Never sleep or poll inside a command.

## Showing the result

- Put the render in the chat: they may not find it on their computer. `oc_nodes fs_read` returns a file as an attachment and reads 1 MiB unless `maxBytes` is larger; make a smaller preview of a video.
- An opened .blend shows in Solid view. Tell them Rendered view is the rightmost shading sphere at the top right of the 3D view.
- `oc_nodes screen_capture` with the window id from `oc_nodes windows` when two titles match.

## Before you change anything

- Say exactly what will be removed and get a yes before clearing an open or unsaved scene, and say so when it is in Edit Mode. Prefer a new file.
- A background Blender's change is in a saved file, not in their window, until they open it.
- A workspace file gets to their computer as text through `oc_nodes fs_write`, or by regenerating it there with a script; check its SHA-256 against the original either way.
