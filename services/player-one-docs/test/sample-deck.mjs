export default async ({ PptxGenJS }) => {
  const deck = new PptxGenJS();
  deck.layout = "LAYOUT_WIDE";
  deck.author = "Player One document toolchain smoke test";
  deck.company = "Player One";
  deck.subject = "Editable PowerPoint generation and rendering";
  deck.title = "Evidence before decoration";
  deck.lang = "en-GB";
  deck.theme = {
    headFontFace: "Aptos Display",
    bodyFontFace: "Aptos",
    lang: "en-GB",
  };
  deck.defineSlideMaster({
    title: "PLAYER_ONE_DOCS_TEST",
    background: { color: "F4F1EA" },
    objects: [
      { rect: { x: 0, y: 0, w: 0.18, h: 7.5, fill: { color: "D1603D" }, line: { color: "D1603D" } } },
      { text: { text: "PLAYER_ONE DOCS • RENDER TEST", options: { x: 0.65, y: 7.08, w: 5.6, h: 0.18, fontFace: "Aptos", fontSize: 8, color: "66717A", margin: 0, charSpacing: 1.1 } } },
    ],
    slideNumber: { x: 12.2, y: 7.02, w: 0.45, h: 0.22, fontFace: "Aptos", fontSize: 9, color: "66717A", align: "right", margin: 0 },
  });

  const title = deck.addSlide("PLAYER_ONE_DOCS_TEST");
  title.addText("Evidence before decoration", {
    x: 0.85, y: 1.1, w: 8.7, h: 1.25, fontFace: "Aptos Display", fontSize: 34,
    bold: true, color: "18252E", margin: 0, breakLine: false, fit: "shrink",
  });
  title.addText("An editable PowerPoint generated, validated and rendered inside the Player One image.", {
    x: 0.88, y: 2.65, w: 7.5, h: 0.8, fontFace: "Aptos", fontSize: 18,
    color: "46545E", margin: 0, breakLine: false, fit: "shrink",
  });
  title.addShape(deck.ShapeType.roundRect, {
    x: 9.8, y: 1.05, w: 2.35, h: 2.35, rectRadius: 0.08,
    fill: { color: "183B4E" }, line: { color: "183B4E" },
  });
  title.addText("PPTX\n→ PDF\n→ PNG", {
    x: 10.17, y: 1.48, w: 1.6, h: 1.48, fontFace: "Aptos Display", fontSize: 21,
    bold: true, color: "FFFFFF", align: "center", valign: "mid", margin: 0.02,
  });

  const system = deck.addSlide("PLAYER_ONE_DOCS_TEST");
  system.addText("One system, three release gates", {
    x: 0.85, y: 0.72, w: 10.8, h: 0.62, fontFace: "Aptos Display", fontSize: 27,
    bold: true, color: "18252E", margin: 0,
  });
  const cards = [
    ["01", "Package", "OOXML parts, relationships and XML are checked before rendering."],
    ["02", "Render", "LibreOffice uses an isolated profile, then every slide becomes a PNG."],
    ["03", "Review", "A montage exposes clipping, font substitution and inconsistent hierarchy."],
  ];
  cards.forEach(([number, heading, body], index) => {
    const x = 0.85 + index * 4.05;
    system.addShape(deck.ShapeType.roundRect, {
      x, y: 1.72, w: 3.58, h: 3.95,
      fill: { color: index === 1 ? "E4ECEC" : "FFFFFF" },
      line: { color: index === 1 ? "91A9A8" : "D5D7D7", width: 1 },
      radius: 0.08,
    });
    system.addText(number, { x: x + 0.28, y: 2.02, w: 0.7, h: 0.35, fontSize: 11, bold: true, color: "D1603D", margin: 0, charSpacing: 1.2 });
    system.addText(heading, { x: x + 0.28, y: 2.55, w: 2.85, h: 0.48, fontFace: "Aptos Display", fontSize: 22, bold: true, color: "183B4E", margin: 0 });
    system.addText(body, { x: x + 0.28, y: 3.34, w: 2.86, h: 1.55, fontFace: "Aptos", fontSize: 15, color: "46545E", margin: 0, breakLine: false, fit: "shrink", valign: "top" });
  });

  return deck;
};
