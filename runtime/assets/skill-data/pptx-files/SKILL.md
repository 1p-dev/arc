---
name: pptx-files
description: "Create, inspect and patch editable local PowerPoint (.pptx) files with the image-baked player-one-docs and PptxGenJS toolchain. Supports script-built decks, controlled text replacement, package inspection, conversion and render-led iteration."
parent: presentations
tier: deferred
tags: [pptx, powerpoint, slides, create, edit, inspect, render]
metadata:
  player-one:
    emoji: "🖥️"
disable-model-invocation: true
---

# Local PowerPoint files

For a new deck, load `document-design`, author a small JavaScript module, and build it with the baked runtime:

```js
export default async ({ PptxGenJS }) => {
  const deck = new PptxGenJS();
  deck.layout = "LAYOUT_WIDE";
  deck.author = "Customer name";
  const slide = deck.addSlide();
  slide.background = { color: "F7F4EF" };
  slide.addText("A clear, specific headline", {
    x: 0.8, y: 0.7, w: 11.7, h: 0.8, fontFace: "Aptos Display", fontSize: 28,
    color: "17212B", margin: 0, breakLine: false,
  });
  return deck;
};
```

```bash
player-one-docs pptx build deck.mjs output.pptx
player-one-docs pptx inspect output.pptx --json
```

Use inches consistently and define reusable helpers for typography, grids, footers, images and charts. Set author, subject, title and language metadata. Add speaker notes where the meaning should not be forced onto the slide.

For an existing deck:

- Preserve it and work on a copy.
- Use `player-one-docs pptx replace-text input.pptx replacements.json output.pptx` for exact text substitutions that fit the existing geometry.
- Use Python `python-pptx` for shape-level scripted edits when necessary.
- A supplied template is the authority. Controlled substitutions preserve it best; major structural changes may need a deliberate reconstruction of its masters, grid, typography and components.

Do not flatten editable text, tables or charts into images unless the operator asks. Load `presentation-qa` after every material change.
