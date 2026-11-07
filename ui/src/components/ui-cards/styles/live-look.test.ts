/**
 * The look faults of the live check on mai of 2026-10-12 (private-repo/1p/plans/ui-cards/details/live-check-2026-10-12.md, lane cards-live-
 * look), held in the stylesheets: the ring of a picture that opens drawn inside its clipping box (fault 7), an unticked
 * box's edge at 3:1 in both themes, computed from the app's own colour values (fault 8), a press of 44 by 44 px on a
 * touch screen with nothing drawn differently, and the focus rings on the scrim at 3:1 (fault 9), and the smaller ones:
 * a viewer caption on two lines, a fare's stops that wrap, a picture flashcard drawn at the card's width. The gallery's
 * readings in real Chrome (ui/dev-cards/gallery-live-look.shoot.mjs) are the other half: jsdom draws no pixels and has
 * no pointer.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const read = (file: string) => readFileSync(path.join(__dirname, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = read("tokens.css");
const components = read("components.css");
const surfaces = read("surfaces.css");
const app = readFileSync(path.resolve(__dirname, "../../../index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const palette = readFileSync(path.resolve(__dirname, "../../../styles/figma-tokens.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

type Rule = { context: string; selector: string; body: string };
function rules(text: string, context = ""): Rule[] {
  const out: Rule[] = [];
  let index = 0;
  for (;;) {
    const open = text.indexOf("{", index);
    if (open < 0) return out;
    const head = text.slice(index, open).trim().replace(/\s+/g, " ");
    let depth = 1;
    let cursor = open + 1;
    for (; depth > 0; cursor += 1) {
      if (text[cursor] === "{") depth += 1;
      if (text[cursor] === "}") depth -= 1;
    }
    const body = text.slice(open + 1, cursor - 1);
    if (/^@(media|container|supports|layer)/.test(head)) out.push(...rules(body, head));
    else if (!head.startsWith("@keyframes")) out.push({ context, selector: head, body });
    index = cursor;
  }
}
const ALL = rules(components);
const ruleFor = (selector: string, context = "") => {
  const found = ALL.find((rule) => rule.context === context && rule.selector === selector);
  expect(found, `${context} ${selector}`).toBeTruthy();
  return found!.body;
};
const declared = (body: string, prop: string) => new RegExp(`(^|;|\\s)${prop}:\\s*([^;]+);`).exec(body)?.[2]?.trim().replace(/\s+/g, " ");

/** The declarations of a block, `--name: value`, from the first block whose selector is `selector`. */
function block(text: string, selector: string): Map<string, string> {
  const found = rules(text).find((rule) => rule.selector === selector);
  expect(found, selector).toBeTruthy();
  return new Map([...found!.body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

type RGB = [number, number, number];
/** "H S% L%" as sRGB 0..255. */
function hsl(value: string): RGB {
  const [h, s, l] = value.replace(/%/g, "").split(/\s+/).map(Number);
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
  };
  return [f(0), f(8), f(4)];
}
const luminance = ([r, g, b]: RGB) => {
  const c = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
};
const contrast = (a: RGB, b: RGB) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const mix = (a: RGB, b: RGB, share: number): RGB => [0, 1, 2].map((i) => a[i] * share + b[i] * (1 - share)) as RGB;

/** The app's colour values in a theme: the palette, then the light `:root` block, then the `.dark` block over it. */
function theme(dark: boolean) {
  const values = new Map([...block(palette, ":root"), ...block(app, ":root"), ...(dark ? block(app, ".dark") : [])]);
  const resolve = (name: string): string => {
    const value = values.get(name);
    expect(value, name).toBeTruthy();
    const ref = /^var\((--[a-z0-9-]+)\)$/.exec(value!);
    return ref ? resolve(ref[1]) : value!;
  };
  const card = dark ? block(tokens, ".dark .ui-card, .ui-card.dark, [data-theme=\"dark\"] .ui-card") : new Map<string, string>();
  const light = block(tokens, ".ui-card");
  const token = (name: string) => card.get(name) ?? light.get(name)!;
  /** A card token that is `hsl(var(--x))`, as sRGB. */
  const colour = (name: string): RGB => {
    const m = /^hsl\(var\((--[a-z0-9-]+)\)\)$/.exec(token(name));
    expect(m, `${name}: ${token(name)}`).toBeTruthy();
    return hsl(resolve(m![1]));
  };
  return { token, colour };
}

describe("a picture that opens, focused by the keyboard (fault 7)", () => {
  it("draws its ring inside the box that clips it: a layer over the picture, the theme's ring with a light edge, no outline to be cut", () => {
    expect(declared(ruleFor(".ui-card .uc-img-box"), "overflow")).toBe("hidden");
    expect(declared(ruleFor(".ui-card .uc-img-open:focus-visible"), "outline")).toBe("0");
    const ring = ruleFor(".ui-card .uc-img-open:focus-visible::after");
    expect(declared(ring, "position")).toBe("absolute");
    expect(declared(ring, "inset")).toBe("0");
    expect(declared(ring, "box-shadow")).toBe("inset 0 0 0 2px var(--uc-ring), inset 0 0 0 4px var(--uc-on-tone)");
  });
});

describe("an unticked box's edge (fault 8)", () => {
  it("is the edge token on the box, the radio and an upcoming step, never the 1.2:1 hairline", () => {
    expect(declared(ruleFor(".ui-card :is(.uc-checkbox, .uc-radio)"), "box-shadow")).toBe("inset 0 0 0 1px var(--uc-edge)");
    expect(declared(ruleFor(".ui-card .uc-checkbox:focus-visible"), "box-shadow")).toBe("inset 0 0 0 1px var(--uc-edge)");
    expect(declared(ruleFor(".ui-card .uc-step-node"), "box-shadow")).toBe("inset 0 0 0 1.5px var(--uc-edge)");
    expect(declared(ruleFor(".ui-card .uc-steplist-mark"), "box-shadow")).toBe("inset 0 0 0 1.5px var(--uc-edge)");
  });

  it("is 3:1 or more against the card and the page, in light and in dark, from the app's own colour values", () => {
    for (const dark of [false, true]) {
      const { token, colour } = theme(dark);
      const m = /^color-mix\(in srgb, var\(--uc-muted-fg\) (\d+)%, var\(--uc-surface\)\)$/.exec(token("--uc-edge"));
      expect(m, token("--uc-edge")).toBeTruthy();
      const surface = colour("--uc-surface");
      const page = colour("--uc-bg");
      const edge = mix(colour("--uc-muted-fg"), surface, Number(m![1]) / 100);
      expect(contrast(edge, surface), dark ? "dark surface" : "light surface").toBeGreaterThanOrEqual(3);
      expect(contrast(edge, page), dark ? "dark page" : "light page").toBeGreaterThanOrEqual(3);
      // The hairline it replaces, for the record: under 1.5:1 in both themes.
      const hair = dark ? mix([255, 255, 255], surface, 0.1) : mix([0, 0, 0], surface, 0.08);
      expect(contrast(hair, surface)).toBeLessThan(1.5);
    }
  });
});

describe("a press on a touch screen (fault 9)", () => {
  const COARSE = "@media (pointer: coarse)";
  const coarse = ALL.filter((rule) => rule.context === COARSE);

  it("gives every control an invisible layer, 44 by 44 px centred on it until hit-areas.ts fits it, only under a coarse pointer", () => {
    const layer = coarse.find((rule) => rule.selector.endsWith("::before"));
    expect(layer).toBeTruthy();
    for (const control of [".uc-btn", ".uc-link", ".uc-chip", ".uc-disc-btn", ".uc-kv-remove", "button.uc-file-open", ".uc-file-remove", ".uc-field-link", ".uc-audio-play", ".uc-answered-change", ".uc-track-item", ".uc-checkbox", ".uc-radio"]) {
      expect(layer!.selector, control).toContain(control);
    }
    expect(declared(layer!.body, "content")).toBe('""');
    expect(declared(layer!.body, "position")).toBe("absolute");
    // Each side min(0, half the side less 22 px): out to 44 px where the control is smaller, never inside it. The fitted
    // insets (recheck R13, components/hit-areas.ts) replace it once measured.
    expect(declared(layer!.body, "inset")).toBe("var(--uc-hit, min(0px, 50% - 22px))");
    expect(declared(layer!.body, "transform")).toBeUndefined();
    // Nothing outside the media query grows a press: the desktop is drawn and pressed as before.
    expect(ALL.filter((rule) => rule.context === "" && /--uc-hit|50% - 22px/.test(rule.body))).toEqual([]);
  });

  it("lets a measured pill's layer out above and below while its label stays clipped sideways", () => {
    const pill = coarse.find((rule) => rule.selector === ".ui-card .uc-btn-measured");
    expect(declared(pill!.body, "overflow-x")).toBe("clip");
    expect(declared(pill!.body, "overflow")).toBe("visible");
  });

  it("draws a segmented track where it was: the row's added padding is given back, and its thumb keeps its inset", () => {
    const track = rules(surfaces);
    const rest = track.find((rule) => rule.context === "" && rule.selector === ".ui-card .uc-track-row")!.body;
    const restPad = Number(/^(\d+)px$/.exec(declared(rest, "padding")!)![1]);
    const row = track.find((rule) => rule.context === COARSE && rule.selector === ".ui-card .uc-track-row")!.body;
    const pad = Number(/^(\d+)px$/.exec(declared(row, "padding-block")!)![1]);
    expect(declared(row, "margin-block")).toBe(`-${pad - restPad}px`);
    expect(28 + 2 * pad).toBeGreaterThanOrEqual(44);
    expect(declared(track.find((rule) => rule.context === "" && rule.selector === ".ui-card .uc-track-item")!.body, "height")).toBe("28px");
    const thumb = track.find((rule) => rule.context === COARSE && rule.selector === ".ui-card .uc-track-thumb")!.body;
    expect(declared(thumb, "top")).toBe(`${pad}px`);
    expect(declared(thumb, "bottom")).toBe(`${pad}px`);
  });

  it("makes a tick row 44 px tall through its label, which ticks the box, and keeps a strip and a table from scrolling up and down", () => {
    const label = coarse.find((rule) => rule.selector === ".ui-card .uc-check > .uc-check-label")!.body;
    expect(declared(label, "padding-block")).toBe("calc((44px - 1.4em) / 2)");
    expect(declared(ruleFor(".ui-card .uc-check-label"), "line-height")).toBe("1.4");
    expect(declared(coarse.find((rule) => rule.selector === ".ui-card .uc-options")!.body, "gap")).toBe("0");
    const scrollers = coarse.find((rule) => rule.selector.includes(".uc-table"))!;
    expect(scrollers.selector).toContain('.uc-list[data-direction="horizontal"]');
    expect(declared(scrollers.body, "overflow-y")).toBe("hidden");
  });

  it("rings focus on the scrim in the scrim's light colour, 3:1 or more over the page in both themes", () => {
    const ring = ALL.find((rule) => rule.selector.startsWith(".ui-card:is(.uc-overlay, .uc-lightbox) :focus-visible"));
    expect(ring?.selector).toContain(".ui-card.uc-overlay .uc-track:has(.uc-track-item:focus-visible)");
    expect(declared(ring!.body, "outline-color")).toBe("var(--uc-scrim-fg)");
    for (const dark of [false, true]) {
      const { token, colour } = theme(dark);
      const scrim = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/.exec(token("--uc-scrim"))!;
      const tint: RGB = [Number(scrim[1]), Number(scrim[2]), Number(scrim[3])];
      const behind = mix(tint, colour("--uc-surface"), Number(scrim[4]));
      expect(token("--uc-scrim-fg")).toBe("hsl(var(--base-white))");
      expect(contrast([255, 255, 255], behind), dark ? "dark" : "light").toBeGreaterThanOrEqual(3);
    }
  });
});

describe("a focus ring on an opened card in the fan (fault 9, the skeptic's light-theme finding)", () => {
  const SCRIM = ".ui-card:is(.uc-overlay, .uc-lightbox) :focus-visible";
  const FACE = ".ui-card.uc-overlay .uc-rcard :focus-visible";

  it("is the theme's full ring on the card's own surface, 3:1 or more in both themes, where the scrim's white was 1:1 in light", () => {
    const scrim = ALL.find((rule) => rule.context === "" && rule.selector.startsWith(SCRIM))!;
    const face = ALL.find((rule) => rule.context === "" && rule.selector.startsWith(FACE));
    expect(face?.selector).toBe(`${FACE}, .ui-card.uc-overlay .uc-rcard .uc-track:has(.uc-track-item:focus-visible)`);
    expect(declared(face!.body, "outline-color")).toBe("var(--uc-ring)");
    // It wins over the scrim's ring: later in the sheet and one class more specific.
    expect(ALL.indexOf(face!)).toBeGreaterThan(ALL.indexOf(scrim));
    for (const dark of [false, true]) {
      const { colour } = theme(dark);
      const surface = colour("--uc-surface");
      expect(contrast(colour("--uc-ring"), surface), dark ? "dark" : "light").toBeGreaterThanOrEqual(3);
    }
    // The scrim's white on the light card, for the record: no ring at all.
    expect(contrast([255, 255, 255], theme(false).colour("--uc-surface"))).toBeLessThan(1.05);
  });

  it("is drawn at 3:1 or more where it sits in both themes: white on the scrim (the bar, a card in the fan, the viewer), the full ring on the opened card", () => {
    /** A selector list's first selector: jsdom's selector engine cannot read the :has() half, so the plain half is read. */
    const first = (list: string) => {
      let depth = 0;
      for (let i = 0; i < list.length; i += 1) {
        if (list[i] === "(") depth += 1;
        else if (list[i] === ")") depth -= 1;
        else if (list[i] === "," && depth === 0) return list.slice(0, i);
      }
      return list;
    };
    const rings = ALL.filter((r) => r.context === "" && (r.selector.startsWith(SCRIM) || r.selector.startsWith(FACE)));
    document.body.innerHTML = `
      <div class="ui-card uc-overlay">
        <div class="uc-overlay-bar"><button class="uc-btn" id="close">Close</button></div>
        <div class="uc-rcard uc-fan-card" tabindex="0" id="card">
          <div class="uc-rcard-turn"><div class="uc-rcard-actions">
            <button class="uc-btn" id="not-yet">Not yet</button><a class="uc-link" href="https://example.com" id="link">Page</a>
          </div></div>
        </div>
      </div>
      <div class="ui-card uc-lightbox"><div class="uc-lightbox-tools"><button class="uc-btn" id="next">Next</button></div></div>`;
    for (const dark of [false, true]) {
      const { token, colour } = theme(dark);
      // jsdom computes no var() in a colour, so the theme's values go in as written colours.
      const style = document.createElement("style");
      document.head.appendChild(style);
      for (const rule of rings) {
        const body = rule.body.replace(/var\((--uc-[a-z-]+)\)/g, (_, name: string) => `rgb(${colour(name).map(Math.round).join(", ")})`);
        style.sheet!.insertRule(`${first(rule.selector)} {${body}}`, style.sheet!.cssRules.length);
      }
      const ringOf = (id: string): RGB => {
        const el = document.getElementById(id)!;
        el.focus();
        expect(document.activeElement, id).toBe(el);
        const m = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(getComputedStyle(el).outlineColor);
        expect(m, `${id}: ${getComputedStyle(el).outlineColor}`).toBeTruthy();
        return [Number(m![1]), Number(m![2]), Number(m![3])];
      };
      const surface = colour("--uc-surface");
      const scrim = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/.exec(token("--uc-scrim"))!;
      const onScrim = mix([Number(scrim[1]), Number(scrim[2]), Number(scrim[3])], surface, Number(scrim[4]));
      const where = dark ? "dark" : "light";
      for (const id of ["close", "card", "next"]) expect(contrast(ringOf(id), onScrim), `${id} ${where}`).toBeGreaterThanOrEqual(3);
      for (const id of ["not-yet", "link"]) expect(contrast(ringOf(id), surface), `${id} ${where}`).toBeGreaterThanOrEqual(3);
      style.remove();
    }
    document.body.innerHTML = "";
  });
});

describe("the smaller look faults", () => {
  it("draws the viewer's caption on up to two lines, not one cut short", () => {
    const caption = ruleFor(".ui-card .uc-lightbox-caption");
    expect(declared(caption, "white-space")).toBeUndefined();
    expect(declared(caption, "-webkit-line-clamp")).toBe("2");
  });

  it("lets a flashcard side that opens with a picture take the card's width, its words still centred", () => {
    expect(declared(ruleFor(".ui-card .uc-rcard-side .uc-rcard-face"), "align-items")).toBe("center");
    expect(declared(ruleFor(".ui-card .uc-rcard-side .uc-rcard-face > .uc-column:has(> .uc-figure)"), "align-self")).toBe("stretch");
  });

  it("wraps a fare's stops under its line rather than cutting them", () => {
    const stops = ruleFor(".ui-card .uc-route-track + .uc-route-note");
    expect(declared(stops, "white-space")).toBe("normal");
  });
});

/**
 * The recheck of 2026-10-12 (private-repo/1p/plans/ui-cards/details/live-check-2026-10-12.md, "Recheck after the fixes"; lane
 * cards-live-fixes-2): the checklist recipe's unticked circles (R12), the deck's ring once the fan closes (R15) and the
 * dash under a day with no slots (R18). The gallery's readings in Chrome (ui/dev-cards/gallery-live-fixes-2.shoot.mjs)
 * are the pixels.
 */
describe("the recheck's look faults (lane cards-live-fixes-2)", () => {
  it("rings a checklist's unticked circle in the edge colour, as the tick boxes are, and fills it once ticked (R12)", () => {
    expect(declared(ruleFor(".ui-card .uc-choice-tick"), "box-shadow")).toBe("inset 0 0 0 1.5px var(--uc-edge)");
    const ticked = ruleFor('.ui-card .uc-choice[data-checked] .uc-choice-tick');
    expect(declared(ticked, "box-shadow")).toBe("none");
    expect(declared(ticked, "background")).toBe("var(--uc-success)");
    // The row it sits on is the surface the edge is measured against (above: 3:1 or more in both themes).
    expect(declared(rules(surfaces).find((rule) => rule.selector.includes(".uc-choice,"))!.body, "background")).toBe("var(--uc-surface)");
  });

  it("rings the deck's whole stage in the theme's ring, on a layer over the turned cards, 3:1 or more on the page and the card in both themes (R15)", () => {
    // The deck's focus is its open control's (lane cards-deck-a11y: the cards are no longer inside a button).
    expect(declared(ruleFor(".ui-card .uc-deck-open:focus-visible"), "outline")).toBe("0");
    expect(declared(ruleFor(".ui-card .uc-deck-stage"), "position")).toBe("relative");
    const layer = ruleFor(".ui-card .uc-deck-stage:has(> .uc-deck > .uc-deck-open:focus-visible)::after");
    expect(declared(layer, "content")).toBe('""');
    expect(declared(layer, "position")).toBe("absolute");
    expect(declared(layer, "border")).toBe("2px solid var(--uc-ring)");
    // Off the stage, so clear of every turned card; over them all (a deck holds at most a hundred), never in a press's way.
    expect(Number.parseFloat(declared(layer, "inset")!)).toBeLessThanOrEqual(-4);
    expect(Number(declared(layer, "z-index"))).toBeGreaterThanOrEqual(100);
    expect(declared(layer, "pointer-events")).toBe("none");
    for (const dark of [false, true]) {
      const { colour } = theme(dark);
      for (const under of ["--uc-surface", "--uc-bg"]) expect(contrast(colour("--uc-ring"), colour(under)), `${dark ? "dark" : "light"} ${under}`).toBeGreaterThanOrEqual(3);
    }
    // The soft 30% ring it replaced read under 2:1 on the page with the old cyan and navy rings; with the neutral
    // ring (private-repo/1p/plans/ui-shell/, ruling 7) it reads about 2.4:1, still short of the 3:1 the solid ring gives above.
    for (const dark of [false, true]) {
      const { colour } = theme(dark);
      expect(contrast(mix(colour("--uc-ring"), colour("--uc-bg"), 0.3), colour("--uc-bg"))).toBeLessThan(3);
    }
  });

  it("draws a dash, silent to a screen reader, under a day's name when its pick closes the day with nothing in it (R18)", () => {
    const dash = '.ui-card .uc-text[data-variant="overline"] + .uc-choices-wrap:empty:last-child';
    expect(declared(ruleFor(dash), "display")).toBe("block");
    expect(declared(ruleFor(dash), "color")).toBe("var(--uc-muted-fg)");
    expect(declared(ruleFor(`${dash}::before`), "content")).toBe('"\\2014" / ""');
  });
});
