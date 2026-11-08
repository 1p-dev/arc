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
- **Motion**: Smart and conservative: interactive elements ease cleanly between their states, a page reveals itself once at most, and `prefers-reduced-motion` is honoured. Use the Motion library in React when it is available.
- **Spatial composition**: Unexpected layouts. Asymmetry. Overlap. Diagonal flow. Grid-breaking elements. Generous negative space OR controlled density.
- **Backgrounds and visual details**: Create atmosphere and depth where the direction calls for it (gradient meshes, noise and grain, geometric patterns, layered transparencies), kept behind the content and never at the cost of legibility.

## Anti-Patterns (NEVER do these)

- Generic AI aesthetics: the default AI fonts (see Typography), purple gradients on white, predictable layouts, cookie-cutter components
- Form without function: decorative elements that harm usability or performance
- Inaccessible designs: missing keyboard navigation, insufficient contrast, no screen reader support
- Converging on the same choices across designs

## Polish pass

The bar is a page that reads as professionally made. Before presenting one, make a separate pass at phone and desktop widths, once it works, and fix what you find: margins and the mobile viewport, consistent gaps on one spacing scale, a small managed type scale with few sizes, buttons and inputs of consistent size with all their states, and the common beginner UI mistakes.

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
