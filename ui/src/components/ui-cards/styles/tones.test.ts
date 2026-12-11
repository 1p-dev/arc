/**
 * The cards' surface and tone colours inside the shell's neutrals (private-repo/1p/plans/ui-cards/details/live-check-2026-10-12.md, "Shell
 * check (UI f32b25c1b)", faults 1, 4, 5 and 6; lane cards-tones). The shell moved the app's `--background` to the page
 * tone and lightened the dark card and the dark `--destructive`; the cards' tokens were derived from the old neutrals,
 * so in light every card was the page colour and three tone badges and the answered Done fell under 4.5:1. Every
 * number here is computed from the stylesheets themselves, in both themes: the cards' tokens (tokens.css) over the
 * app's (index.css, figma-tokens.css), and every rule in the card sheets that sets a text colour on a fill. The
 * gallery's readings in real Chrome (private-repo/1p/plans/ui-cards/) are the other half: these are the computed
 * colours, not the pixels.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "");
const read = (file: string) => strip(readFileSync(path.join(__dirname, file), "utf8"));
const tokens = read("tokens.css");
const app = strip(readFileSync(path.resolve(__dirname, "../../../index.css"), "utf8"));
const palette = strip(readFileSync(path.resolve(__dirname, "../../../styles/figma-tokens.css"), "utf8"));
const SHEETS = ["components.css", "surfaces.css", "chat.css"] as const;

type Rule = { file: string; context: string; selector: string; body: string; declarations: Map<string, string> };
function rules(text: string, file = "", context = ""): Rule[] {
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
    if (/^@(media|container|supports|layer)/.test(head)) out.push(...rules(body, file, head));
    else if (!head.startsWith("@keyframes")) out.push({ file, context, selector: head, body, declarations: declarations(body) });
    index = cursor;
  }
}
function declarations(body: string): Map<string, string> {
  return new Map([...body.matchAll(/(?:^|;|\s)(--[a-z0-9-]+|[a-z-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim().replace(/\s+/g, " ")]));
}
const block = (text: string, selector: string) => {
  const found = rules(text).find((rule) => rule.selector === selector);
  expect(found, selector).toBeTruthy();
  return found!.declarations;
};
const LIGHT = ".ui-card";
const DARK = '.dark .ui-card, .ui-card.dark, [data-theme="dark"] .ui-card';
const ALL = SHEETS.flatMap((file) => rules(read(file), file));
const ruleFor = (selector: string) => {
  const found = ALL.find((rule) => rule.context === "" && rule.selector === selector);
  expect(found, selector).toBeTruthy();
  return found!.declarations;
};

type RGB = [number, number, number];
/** "H S% L%" as sRGB 0..255. */
function hsl(value: string): RGB {
  const [h, s, l] = value.replace(/%/g, "").trim().split(/\s+/).map(Number);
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
const same = (a: RGB, b: RGB) => a.every((v, i) => Math.abs(v - b[i]) < 0.5);

/** A theme: the app's values (the palette, the light `:root`, the `.dark` block over it) and the cards' tokens over them. */
function theme(dark: boolean) {
  const values = new Map([...block(palette, ":root"), ...block(app, ":root"), ...(dark ? block(app, ".dark") : [])]);
  const appVar = (name: string): string => {
    const value = values.get(name);
    expect(value, name).toBeTruthy();
    const ref = /^var\((--[a-z0-9-]+)\)$/.exec(value!);
    return ref ? appVar(ref[1]) : value!;
  };
  const light = block(tokens, LIGHT);
  const over = dark ? block(tokens, DARK) : new Map<string, string>();
  const token = (name: string) => over.get(name) ?? light.get(name);
  /** A colour value as opaque sRGB; null when it is translucent, a keyword or not drawn from the tokens. */
  const colour = (value: string): RGB | null => {
    let m: RegExpExecArray | null;
    if ((m = /^var\((--uc-[a-z0-9-]+)\)$/.exec(value))) {
      const named = token(m[1]);
      return named ? colour(named) : null;
    }
    if ((m = /^hsl\(var\((--[a-z0-9-]+)\)\)$/.exec(value))) return hsl(appVar(m[1]));
    if ((m = /^rgb\((\d+) (\d+) (\d+)\)$/.exec(value))) return [Number(m[1]), Number(m[2]), Number(m[3])];
    if (value === "white") return [255, 255, 255];
    if ((m = /^color-mix\(in srgb, (.+) (\d+(?:\.\d+)?)%, (.+)\)$/.exec(value))) {
      const a = colour(m[1]);
      const b = colour(m[3]);
      return a && b ? mix(a, b, Number(m[2]) / 100) : null;
    }
    return null;
  };
  const named = (name: string) => {
    const value = colour(`var(${name})`);
    expect(value, name).toBeTruthy();
    return value!;
  };
  return { token, colour, named, app: (name: string) => hsl(appVar(name)) };
}
const THEMES = [
  ["light", theme(false)],
  ["dark", theme(true)],
] as const;
const fmt = (n: number) => n.toFixed(2);

describe("the card's surface (shell check, fault 1)", () => {
  it("is the shell's own surface, the composer's --card, on the page tone, one mapping for both themes", () => {
    expect(block(tokens, LIGHT).get("--uc-surface")).toBe("hsl(var(--card))");
    expect(block(tokens, LIGHT).get("--uc-bg")).toBe("hsl(var(--background))");
    // The dark block does not restate it: the app's own tokens carry the theme.
    expect(block(tokens, DARK).has("--uc-surface")).toBe(false);
    expect(block(tokens, DARK).has("--uc-bg")).toBe(false);
  });

  it("is white on the off-white page in light, and one step lighter than the page in dark", () => {
    for (const [name, { named, app }] of THEMES) {
      const surface = named("--uc-surface");
      const page = named("--uc-bg");
      expect(same(surface, app("--card")), name).toBe(true);
      expect(same(page, app("--background")), name).toBe(true);
      expect(same(page, app("--page")), name).toBe(true);
      expect(same(surface, page), `${name}: the card is not the page colour`).toBe(false);
      expect(luminance(surface), `${name}: the card sits above the page`).toBeGreaterThan(luminance(page));
    }
    expect(theme(false).named("--uc-surface").map(Math.round)).toEqual([255, 255, 255]);
  });
});

describe("every text and mark on a fill (shell check, faults 4, 5 and 6)", () => {
  /** Each rule that sets a text colour and a fill, both opaque card colours: a badge's backing, a button, a mark, a tick. */
  const pairs = ALL.flatMap((rule) => {
    const ink = rule.declarations.get("color");
    const fill = rule.declarations.get("--uc-backing") ?? rule.declarations.get("background");
    return ink && fill && /var\(--uc-/.test(ink) ? [{ rule, ink, fill }] : [];
  });

  it("finds the tinted badges, the tone buttons, the marks and the ticks in the sheets", () => {
    const selectors = pairs.map((pair) => pair.rule.selector).join("\n");
    for (const tone of ["success", "info", "warning", "danger", "brand"]) expect(selectors).toContain(`.ui-card .uc-badge[data-tone="${tone}"]`);
    for (const tone of ["success", "info", "warning", "danger", "brand"]) expect(selectors).toContain(`.ui-card .uc-mark[data-tone="${tone}"]`);
    for (const tone of ["danger", "brand"]) expect(selectors).toContain(`.ui-card .uc-btn[data-tone="${tone}"][data-variant="primary"]`);
    expect(selectors).toContain('.ui-card .uc-btn[data-done="true"][data-variant="primary"]');
    expect(selectors).toContain('.ui-card .uc-btn[data-done="true"]:disabled');
    expect(selectors).toContain('.ui-card .uc-choice[data-checked] .uc-choice-tick');
    expect(selectors).toContain(".ui-card .uc-response-tick");
    expect(pairs.length).toBeGreaterThanOrEqual(40);
  });

  it("reads at 4.5:1 or more on its fill, in light and in dark", () => {
    const low: string[] = [];
    for (const [name, { colour }] of THEMES) {
      for (const { rule, ink, fill } of pairs) {
        const text = colour(ink);
        const under = colour(fill);
        if (!text || !under) continue;
        const ratio = contrast(text, under);
        if (ratio < 4.5) low.push(`${name} ${fmt(ratio)} ${rule.selector} (${ink} on ${fill})`);
      }
    }
    expect(low).toEqual([]);
  });

  it("reads a tone's text at 4.5:1 or more on the surface and on the page where it has no fill of its own, in light and in dark", () => {
    const text = ALL.filter((rule) => {
      const ink = rule.declarations.get("color");
      return ink && /^var\(--uc-((success|warning|info|danger)-fg|brand)\)$/.test(ink) && !rule.declarations.has("background") && !rule.declarations.has("--uc-backing");
    });
    // Text, a fact's value, a tone button's words, a link, an error step, the saved line, the answered tag.
    expect(text.length).toBeGreaterThanOrEqual(20);
    const low: string[] = [];
    for (const [name, { colour, named }] of THEMES) {
      for (const rule of text) {
        for (const [where, under] of [
          ["surface", named("--uc-surface")],
          ["page", named("--uc-bg")],
        ] as const) {
          const ratio = contrast(colour(rule.declarations.get("color")!)!, under);
          if (ratio < 4.5) low.push(`${name} ${where} ${fmt(ratio)} ${rule.selector}`);
        }
      }
    }
    expect(low).toEqual([]);
  });

  it("puts a tinted badge's words at 4.5:1 or more on the dark card, where Last room was 3.7:1 and Breakfast included 4.1:1", () => {
    const { named } = theme(true);
    for (const tone of ["success", "info", "warning", "danger"]) {
      const ratio = contrast(named(`--uc-${tone}-fg`), named(`--uc-${tone}-soft`));
      expect(ratio, `${tone} ${fmt(ratio)}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("puts the warning badge's words at 4.5:1 or more on the light card, where it was 4.37:1, with every light fill at 12% of its hue", () => {
    const { named, token } = theme(false);
    const ratio = contrast(named("--uc-warning-fg"), named("--uc-warning-soft"));
    expect(ratio, fmt(ratio)).toBeGreaterThanOrEqual(4.55);
    for (const tone of ["success", "info", "warning", "danger"]) expect(token(`--uc-${tone}-soft`), tone).toMatch(/^color-mix\(in srgb, hsl\(var\(--[a-z-]+\)\) 12%, var\(--uc-surface\)\)$/);
  });
});

describe("the answered button's Done (shell check, fault 6)", () => {
  it("keeps the design's green and writes its tick and word in a dark ink at 4.5:1 or more, where white was 2.59:1", () => {
    const done = ruleFor('.ui-card .uc-btn[data-tone="success"][data-variant="primary"], .ui-card .uc-btn[data-done="true"][data-variant="primary"]');
    expect(done.get("background")).toBe("var(--uc-success)");
    expect(done.get("color")).toBe("var(--uc-on-success)");
    for (const [name, { named, app, token }] of THEMES) {
      expect(token("--uc-success"), name).toBe("hsl(var(--status-done))");
      const green = named("--uc-success");
      expect(same(green, app("--status-done")), name).toBe(true);
      const ratio = contrast(named("--uc-on-success"), green);
      expect(ratio, `${name} ${fmt(ratio)}`).toBeGreaterThanOrEqual(4.5);
      // White, for the record: no reading on this green.
      expect(contrast(named("--uc-on-tone"), green)).toBeLessThan(3);
    }
  });

  it("gives every mark on the success fill the same ink: a ticked choice, a done step, the quiz's tick and the answer bubble's", () => {
    for (const selector of [
      '.ui-card .uc-choice[data-checked] .uc-choice-tick',
      '.ui-card .uc-steplist-item[data-state="done"] .uc-steplist-mark',
      ".ui-card .uc-reveal-mark",
      ".ui-card .uc-response-tick",
    ]) {
      const rule = ruleFor(selector);
      expect(rule.get("background"), selector).toBe("var(--uc-success)");
      expect(rule.get("color"), selector).toBe("var(--uc-on-success)");
    }
    // A wrong pick's mark turns red and white again, the danger fill's ink.
    for (const selector of ['.ui-card .uc-reveal-mark[data-reveal="wrong"]', '.ui-card.uc-response[data-verdict="wrong"] .uc-response-tick']) {
      const rule = ruleFor(selector);
      expect(rule.get("background"), selector).toBe("var(--uc-danger)");
      expect(rule.get("color"), selector).toBe("var(--uc-on-tone)");
    }
    // Nothing else draws the success fill under white.
    const white = ALL.filter((rule) => rule.declarations.get("background") === "var(--uc-success)" && rule.declarations.get("color") === "var(--uc-on-tone)");
    expect(white.map((rule) => rule.selector)).toEqual([]);
  });

  it("draws a pressed danger button's words at 4.5:1 or more on its darker red", () => {
    const ink = ruleFor('.ui-card .uc-btn[data-tone="danger"][data-variant="primary"]').get("color")!;
    const pressed = ruleFor('.ui-card .uc-btn[data-tone="danger"][data-variant="primary"]:where(:hover, :active):not(:disabled)').get("background")!;
    for (const [name, { colour }] of THEMES) expect(contrast(colour(ink)!, colour(pressed)!), name).toBeGreaterThanOrEqual(4.5);
  });
});

describe("the five-slot chart series palette (T-1204 / D-1204)", () => {
  const SLOTS = [1, 2, 3, 4, 5] as const;

  it("defines all five series fill and ink tokens under .ui-card and overrides dark contrast pairs", () => {
    const light = block(tokens, LIGHT);
    const dark = block(tokens, DARK);
    for (const slot of SLOTS) {
      expect(light.has(`--uc-series-${slot}`), `light --uc-series-${slot}`).toBe(true);
      expect(light.has(`--uc-series-${slot}-fg`), `light --uc-series-${slot}-fg`).toBe(true);
      expect(dark.has(`--uc-series-${slot}-fg`), `dark --uc-series-${slot}-fg`).toBe(true);
    }
  });

  it("clears WCAG 1.4.11 (>= 3:1) against both the card surface and page in light and dark", () => {
    for (const [name, { named }] of THEMES) {
      const surface = named("--uc-surface");
      const page = named("--uc-bg");
      for (const slot of SLOTS) {
        const fill = named(`--uc-series-${slot}`);
        const onSurface = contrast(fill, surface);
        const onPage = contrast(fill, page);
        expect(onSurface, `${name} --uc-series-${slot} on surface (${fmt(onSurface)})`).toBeGreaterThanOrEqual(3);
        expect(onPage, `${name} --uc-series-${slot} on page (${fmt(onPage)})`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("reads each stacked segment's paired -fg ink at WCAG AA (>= 4.5:1) on its fill in light and dark", () => {
    for (const [name, { named }] of THEMES) {
      for (const slot of SLOTS) {
        const fill = named(`--uc-series-${slot}`);
        const ink = named(`--uc-series-${slot}-fg`);
        const ratio = contrast(ink, fill);
        expect(ratio, `${name} --uc-series-${slot}-fg on --uc-series-${slot} (${fmt(ratio)})`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
