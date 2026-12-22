> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# make-video replaces HyperFrames: a video is one program, checked by looking

Branch `lane/make-video`, 2026-09-24. Operator ruling: go with the method claude.ai uses, remove HyperFrames.

## Why

On claude.ai, Claude made good short videos with no video skill at all: one Python script that draws every frame with Pillow, synthesises the music with numpy (and SciPy for filters) and pipes both into ffmpeg. Player One's HyperFrames stack (HeyGen's HTML-plus-GSAP framework, vendored in April 2026: a router, five child skills, about 900 lines, an npx CLI) did worse with far more. Three causes:

- Instructions. HyperFrames carried a hard gate (read a DESIGN.md or ask three questions before any HTML), a block of "non-negotiable" rules, and the media router told agents that "make me a video" is ambiguous and to ask. A video request got questions back instead of a video.
- Checking. HyperFrames checked by lint, a contrast audit and an animation-map JSON: text proxies for looking. Claude renders stills at each scene's fully-visible moment, tiles them into one grid with ffmpeg `xstack`, reads the grid as an image, fixes with small `sed` edits and re-renders. One image per check keeps it cheap; current models read screenshots precisely.
- Familiarity. Pillow, numpy and ffmpeg are all over the training data; a niche framework has to be learned from its skill files, and that is where mistakes come from.

Upstream HyperFrames had meanwhile grown to 21 skills and about 19 MB (music-to-video alone 6.6 MB). Refreshing it was the alternative and was dropped.

## What shipped

- `runtime/assets/skills/make-video/SKILL.md` (universal, deferred). Written to skill-first-principles: it does not teach video craft (the model knows it, as its own eight-step account showed); it states what is available, the loop, and the Player One-specific ways: gather the brief with `context_search` and the workspace before deciding, state it in one line, ask only for what cannot be found or invented, let the draft be the question; frames as a pure function of t; look at a still grid before the full render; the default look to steer away from (cream, serif, orange accent, drifting dots); yuv420p plus faststart; `volumedetect` because the agent cannot hear; deliver with `workspace_preview` (the preview pane infers `video/mp4` from the file name and uses its video player).
- `media-production-router`: "make a video" means `make-video` unless the operator wants realistic footage or names an AI video model (`video-production-router`).
- Removed `skill-data/{hyperframes, hyperframes-cli, hyperframes-registry, hyperframes-router, gsap, website-to-hyperframes}`. They were skill-data children, so skills-sync's full-set prune deletes the synced copies on every tenant; no retired-list entry needed.
- `things-we-can-do` and `creative-path` point at `media-production-router`; dossiers and the telemetry decision updated.

## Pillow and numpy are installed by the agent, not baked

Neither is on the `python3` agents run. In the Docker image they exist only inside `/opt/player-one-docs/.venv` as transitive document dependencies. Bare-metal hosts (dev-host, second-dev-host) never read the Dockerfile and `scripts/deploy/remote/build-on-host.sh` installs no Python packages. So the skill checks `import PIL, numpy` and runs `pip3 install pillow numpy` when it fails: on Docker and k8s `PIP_TARGET` points at the persistent toolbox directory, so it happens once per tenant (about 25 MB download, seconds). Baking them into the image (about 90 MB) is an optional speed-up only. Agreed with the orchestrator `{a80}`. Not yet verified: the operator was testing the install on a tenant; watch for pip's `externally-managed-environment` on bare metal.

## Known gaps

Stills catch layout, not motion (jerky easing, pacing) or sound quality. The skill covers sound only by levels. A frame strip across each transition is the cheap next step if motion bugs show up.

## Current retrieval

- [media video production](../../../concepts/projects/media-video-production.md)
- an internal note
