---
created: 2026-09-30
updated: 2026-09-30
---

# Video production: make-video and visual verification

`runtime/assets/skills/make-video` replaces the retired HyperFrames/GSAP skill stack for ordinary authored video. The media-production router sends video requests there unless realistic footage or a named AI-video model calls for the video-generation route. The current method is one program: Pillow frames as a function of time, numpy audio where useful, and ffmpeg output.

Use existing context for the brief and make a draft; do not resurrect the old mandatory questionnaire or design-file gate. Render scene stills into one contact sheet and inspect the pixels before the full render. Text lint and animation maps are not visual verification. Deliver a broadly playable yuv420p/faststart file through workspace_preview. Audio level checks do not prove sound quality, and stills do not prove motion or pacing.

Pillow/numpy are not guaranteed on the agent's python3: document-service dependencies in a private virtualenv do not make them available globally, and bare metal does not consume the Dockerfile. The skill checks imports and installs through the persistent tools environment as needed. Bare-metal externally-managed-environment refusal remained a verification gap.

[Decision, retirement and checking rationale](../../events/2026/09/2026-09-24-make-video-replaces-hyperframes.md). See an internal note for the separate document-service environment.
