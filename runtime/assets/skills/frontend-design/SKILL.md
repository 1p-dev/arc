---
name: frontend-design
description: "Create distinctive, production-grade frontend interfaces with high design quality. Generates creative, polished code that avoids generic AI aesthetics. Function first, form follows."
metadata:
  {"player-one": {"emoji": "🎨", "always": true, "summary": "Craft and aesthetic guidance for building distinctive, production-grade frontend interfaces: function first, a committed visual direction, no generic AI look. Applies when writing a UI, page or component. Reviewing a design against UX principles is laws-of-ux."}}
disable-model-invocation: true
tier: deferred
---

# Frontend Design Skill

This skill guides creation of distinctive, production-grade frontend interfaces that avoid generic "AI slop" aesthetics. Implement real working code with exceptional attention to aesthetic details and creative choices.

**Function first.** Every design decision must serve the user's goal. Beautiful interfaces that do not work are worthless. Get the interaction model, data flow, and component behaviour right, then make it look exceptional.

**A selected reference sets the direction.** When the operator chose a visual reference (a screenshot, a refero style, a site), its design language and composition are the brief. The tone extremes, unexpected layouts, font list and variety below apply only to the choices it leaves open. `website-builder` owns the reference loop: inspecting the screenshot, the visual brief, and comparing the render with it.

## Design Thinking

Before coding, understand the context and, unless a selected reference already sets it, commit to a BOLD aesthetic direction:

- **Purpose**: What problem does this interface solve? Who uses it?
- **Function**: What must it do? Map the user flows and interactions before touching visuals.
- **Tone**: Pick an extreme -- brutally minimal, maximalist chaos, retro-futuristic, organic/natural, luxury/refined, playful/toy-like, editorial/magazine, brutalist/raw, art deco/geometric, soft/pastel, industrial/utilitarian. Use these for inspiration but design one that is true to the aesthetic direction.
- **Constraints**: Technical requirements (framework, performance, accessibility).
- **Differentiation**: What makes this UNFORGETTABLE? What is the one thing someone will remember?

**CRITICAL**: Choose a clear conceptual direction and execute it with precision. Bold maximalism and refined minimalism both work -- the key is intentionality, not intensity.

Then implement working code (HTML/CSS/JS, React, Vue, etc.) that is:

1. **Functional** -- it works correctly, handles edge cases, and is accessible
2. **Production-grade** -- proper component structure, state management, error handling
3. **Visually striking** -- memorable, cohesive, with a clear aesthetic point-of-view
4. **Meticulously refined** -- every detail considered

## Frontend Aesthetics Guidelines

Focus on:

- **Typography**: Choose fonts that are beautiful, unique, and interesting, and pair a distinctive display font with a refined body font. The faces models reach for by default now read as AI-made at a glance, so use none of them for display or body text: Inter, Roboto, Arial, Open Sans, Poppins, Montserrat, system UI stacks, Space Grotesk, DM Sans, Plus Jakarta Sans, Manrope, Outfit, Geist, Syne, Instrument Serif, Playfair Display and Fraunces. Look past the first face that comes to mind; it is usually on this list or the next one to join it. The list governs the faces you choose yourself. When the style guide the operator selected names its fonts, use those, listed faces included, and say nothing against them.
- **Colour and theme**: Commit to a cohesive aesthetic. Use CSS variables for consistency. Dominant colours with sharp accents outperform timid, evenly-distributed palettes.
- **Motion**: Smart and conservative. Every interactive element eases between its states (hover, press, focus, open) in about 150 to 250 ms; one restrained reveal on page load at most; nothing that loops, bounces or delays reading. Animate `transform` and `opacity`, never width, height or margins. Prefer CSS; use the Motion library in React when it is available. Honour `prefers-reduced-motion`.
- **Spatial composition**: Unexpected layouts. Asymmetry. Overlap. Diagonal flow. Grid-breaking elements. Generous negative space OR controlled density.
- **Backgrounds and visual details**: Create atmosphere and depth where the direction calls for it (gradient meshes, noise and grain, geometric patterns, layered transparencies), kept behind the content and never at the cost of legibility.

## Anti-Patterns (NEVER do these)

- Generic AI aesthetics: the default AI fonts (see Typography), purple gradients on white, predictable layouts, cookie-cutter components
- Form without function: decorative elements that harm usability or performance
- Inaccessible designs: missing keyboard navigation, insufficient contrast, no screen reader support
- Converging on the same choices across designs

## Polish pass

Before presenting any page, go over it once at 375 px and at 1440 px, as a separate pass after it works, and fix what you find:

- **Viewport and margins**: `<meta name="viewport" content="width=device-width, initial-scale=1">`, never disabling zoom. Every page keeps a side margin at every width (at least 16 px on a phone), content sits in a max-width container, and nothing scrolls sideways.
- **Spacing**: one spacing scale (4 or 8 px steps) held in CSS variables. The same kind of gap is the same everywhere: between sections, between cards in a grid, between a heading and its text. Space inside a group is smaller than space between groups.
- **Type scale**: five or six sizes for the whole site, held in variables, each with its line height; body text 16 px or more, lines about 60 to 75 characters. A size that appears once is a mistake to fold into the scale.
- **Controls**: buttons and inputs share one height per size (for example 40 and 48 px), one corner radius, one padding and one font size; a button beside an input matches its height. Every control has hover, focus-visible, active and disabled states, and tap targets are at least 44 px. Inputs use 16 px text, so iOS does not zoom into them.
- **Consistency**: one radius scale, one shadow scale, one icon set at consistent sizes, aligned on a grid.

## Common beginner mistakes

Look for these in the pass; each one makes a site read as amateur:

- Too many font sizes and weights, or hierarchy carried by size alone instead of weight, colour and space.
- Everything emphasised: several bold headings, primary buttons and accent colours competing on one screen.
- Inconsistent or cramped spacing, text touching the screen edge on a phone, sections with no breathing room.
- Low contrast: grey text on a coloured background, light grey body text, text over a photo with no scrim.
- Centred paragraphs of more than two or three lines, lines too long to read, headings that leave one word on the last line (use `text-wrap: balance`).
- Borders around everything where space or a background change would group things better.
- Buttons and inputs of different heights, placeholders used as labels, links that do not look clickable, no hover or focus states.
- Mixed alignment: some blocks centred, some left, icons not centred on their text.
- Stretched, blurry or inconsistent images, and images without `width` and `height` or `aspect-ratio`, which make the page jump as it loads.
- Mixed corner radii, heavy or mismatched shadows, too many colours, pure black on pure white.
- `100vh` sections that hide behind a phone's browser bars (use `100svh` or `100dvh`).
- Placeholder copy, inconsistent icon styles, and motion that is slow, constant or animates layout.

## Function-First Checklist

Before refining visuals, verify:

1. All user interactions work correctly
2. State management is sound
3. Error states are handled
4. Loading states exist where needed
5. Component API is clean and reusable
6. Accessibility basics: keyboard nav, ARIA labels, focus management, colour contrast

Only then apply the aesthetic layer. The visual design should enhance the functional foundation, never compromise it.

## Creative Execution

Interpret creatively and make unexpected choices that feel genuinely designed for the context. No two designs should be the same. Vary between light and dark themes, different fonts, different aesthetics.

Match implementation complexity to the aesthetic vision. Maximalist designs need elaborate code with extensive animations and effects. Minimalist or refined designs need restraint, precision, and careful attention to spacing, typography, and subtle details. Elegance comes from executing the vision well.
