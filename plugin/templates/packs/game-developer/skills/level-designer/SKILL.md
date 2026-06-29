---
name: level-designer
parent: game-design-core
description: "Spec space as authored experience: metrics, encounter footholds, wayfinding and environmental story — proven in grey box, not decided in art."
metadata: {"openclaw": {"emoji": "🗺️", "always": false}}
disable-model-invocation: true
---

# Level design

core owns blockout-before-art, the fun verb, and pacing-the-curve generically. This is the spatial layer's hard-won craft — the parts that don't transfer from systems design.

## Metrics are the contract, not magic

- **Derive every dimension from player physics, never real-world architecture.** Real measurements feel "too big, complicated, implausible" in-game. Pin the trio first: movement speed, step height, jump distance/arc. Hallways at least 2× player width; doors ~1.25×2.5m; stairs ~32° slope. Build a **metrics zoo** (gridded test map, placeholder textures — not flat color, not art) and walk it before any level exists.
- **Camera eye-height is the one number you cannot change later.** It silently sets how fast/slow everything *feels* relative to perceived body size. Lock it in the zoo before blockout; FPS eye-heights sit *below* real eye level on purpose.
- **The modular-kit trap:** changing grid size or tile dimensions after construction means rebuilding every level that used the old kit. Pick the coarse grid (player-width based, e.g. 32/64u) and commit; drop to a finer grid (16/8) only for detail.

## Encounters: the foothold is the design

- **Read-time before threat — give a foothold.** Three patterns: player ambushes exposed enemies (plan first), enemies ambush player (shock, but dies on retry — use once), or **vista + one-way commit** (survey from above, drop in past a point of no return). Reinforcements spawn *as the first wave falls*, never all at once.
- **Enemy palette controls texture:** 1–2 types = focused, 3 = complex, 4+ = brawl. Past 3, players mentally "solve one type in isolation" — design for that, don't fight it.
- **Cover: low beats tall.** Low cover keeps the player aware of flanks and gives angles along the *whole* wall; tall cover isolates them to wall-ends and kills readability. A central pillar produces circling/strafe flow — use it on purpose, never as filler. Cover blocks sightlines, and you can't defend a threat you can't see.

## Wayfinding without a minimap

- **An always-on objective marker is designer surrender** — it abandons emergent navigation entirely. Earn the path: one **global landmark** anchoring the vista (HL2's Citadel), local landmarks for point-reference, **weenies** (Disney's term — a beacon/lit door/collectible pulling the eye forward), and one bright element in a contrasting field (blue door, orange world).
- Skip the photography clichés. Practitioners call "leading lines" and the "five-second rule" *brain poison* — composition is **massing**: height, density, orientation, shape contrast. A vista is a deep view that previews the next arena so the player pre-plans.
- **Anti-wayfinding is also a tool.** When authenticity matters (wilderness, dread), too many signposts read as Disneyland "architecture of reassurance." Disorientation can be the design.

## Environmental story

- **It must be possible to miss it — that's what makes finding it mean something.** Stage a *discernible chain of events* the player reconstructs alone; pulling beats being told. Minimize the disconnect between what the player can do and the pre-scripted setup, or the seam shows.

## The unkillable gotcha

99% of blockouts don't survive their first fresh-player test — narrow doors, confusing layout, dead arenas. That's the *point*: blockout is expendable. Test with players who get zero help, and hold what's precious loosely.

## Won't do

Size spaces to real architecture · change eye-height or kit-grid after blockout · spawn a whole encounter at once · lean on minimap/objective markers to navigate · art-dress a layout no fresh player has walked · make environmental story unmissable.

Go deeper: The Level Design Book (book.leveldesignbook.com — metrics, encounter, wayfinding pages) · Smith & Worch, "What Happened Here? Environmental Storytelling," GDC 2010 (worch.com/lectures).

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
