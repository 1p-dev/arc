/**
 * The card stylesheet family (private-repo/1p/plans/ui-cards/, BUILD.md S8
 * and its amendment): one token block per theme, every rule scoped under
 * `.ui-card`, the shared rules written once, no class a component does not draw,
 * and the motion rules that bite (no `transition: all`, no `will-change`, no
 * opacity dimming, two loops only and both stopped under reduced motion).
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const FAMILY = ["tokens.css", "surfaces.css", "chat.css", "components.css", "motion.css"];
const uiCardsDir = path.resolve(__dirname, "..");

const raw = Object.fromEntries(FAMILY.map((name) => [name, readFileSync(path.join(__dirname, name), "utf8")]));
const stripped = Object.fromEntries(FAMILY.map((name) => [name, raw[name].replace(/\/\*[\s\S]*?\*\//g, "")]));
const css = FAMILY.map((name) => stripped[name]).join("\n");

/** The body of the first block whose selector starts at `selector`. */
function block(text: string, selector: string): string {
  const start = text.indexOf(selector);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  const open = text.indexOf("{", start);
  const close = text.indexOf("}", open);
  return text.slice(open, close);
}

/** The app's semantic layer (ui/src/index.css): its light `:root` block and its `.dark` block. */
const appCss = readFileSync(path.resolve(uiCardsDir, "../../index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const appLight = block(appCss, ":root {");
const appDark = block(appCss, ".dark {");

type Rule = { file: string; context: string; selector: string; body: string };

/** Every style rule, with the at-rule it sits in; `@keyframes` bodies are left out. */
function rules(): Rule[] {
  const out: Rule[] = [];
  const walk = (file: string, text: string, context: string) => {
    let index = 0;
    for (;;) {
      const open = text.indexOf("{", index);
      if (open < 0) return;
      const head = text.slice(index, open).trim().replace(/\s+/g, " ");
      let depth = 1;
      let cursor = open + 1;
      for (; depth > 0; cursor += 1) {
        if (text[cursor] === "{") depth += 1;
        if (text[cursor] === "}") depth -= 1;
      }
      const body = text.slice(open + 1, cursor - 1);
      if (/^@(media|container|supports)/.test(head)) walk(file, body, head);
      else if (!head.startsWith("@keyframes")) out.push({ file, context, selector: head, body });
      index = cursor;
    }
  };
  for (const name of FAMILY) walk(name, stripped[name], "");
  return out;
}

/** The ui-cards source files a class can be drawn from: components, chat, host and the surface, tests left out. */
function sourceText(): string {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
    });
  return walk(uiCardsDir)
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

/** The names the S8 amendment lists, plus the tone, hairline and scrim tokens the family gained when the components-b names went. */
const SEAM = [
  "--uc-bg",
  "--uc-fg",
  "--uc-surface",
  "--uc-muted",
  "--uc-muted-fg",
  "--uc-primary",
  "--uc-primary-fg",
  "--uc-ring",
  "--uc-sh-surface",
  "--uc-sh-raised",
  "--uc-sh-floating",
  "--uc-sh-inner",
  "--uc-sh-chip",
  "--uc-sh-input",
  "--uc-sel-ring",
  "--uc-ease",
  "--uc-radius",
  "--uc-radius-sm",
];
const TONES = ["brand", "success", "warning", "info", "danger"];
const GAINED = [
  "--uc-hair",
  "--uc-hair-strong",
  ...TONES.flatMap((tone) => (tone === "brand" ? ["--uc-brand", "--uc-brand-soft"] : [`--uc-${tone}`, `--uc-${tone}-fg`, `--uc-${tone}-soft`])),
  "--uc-scrim",
  "--uc-scrim-fg",
  "--uc-scrim-fg-muted",
  "--uc-scrim-fill",
  "--uc-scrim-fill-hover",
  "--uc-scrim-thumb",
  "--uc-scrim-thumb-fg",
];
/** The page and the surface map to the app's own tokens in both themes, so the dark block does not restate them (tones.test.ts). */
const DARK = ["--uc-hair", "--uc-hair-strong", "--uc-scrim", "--uc-sh-inner", "--uc-sh-chip", "--uc-sh-input", "--uc-brand-soft", ...["success", "warning", "info", "danger"].flatMap((tone) => [`--uc-${tone}-fg`, `--uc-${tone}-soft`])];
/** Custom properties a rule may set on its own element: the backing's colour and inset, the thumb colour on the scrim, a grid's narrowest cell, a card body's gap. */
// --uc-aspect: the shape a card names on a picture (Image.aspect), set on its figure and read by the box.
// --uc-place-reach: how far left the press of the icon over a card's corner reaches (chat-items/ItemPlaceMenu.tsx).
const LOCAL = ["--uc-backing", "--uc-backing-inset", "--uc-thumb", "--uc-grid-floor", "--uc-col-gap", "--uc-aspect", "--uc-place-reach"];

describe("the stylesheet family", () => {
  it("gives a feature picture a definite width beside text in a row and in a horizontal list, so the box never draws 0 by 0", () => {
    const css = raw["components.css"].replace(/\s+/g, " ");
    for (const variant of ["mediumFeature", "largeFeature"]) {
      const rule = new RegExp(`\\.uc-row > \\.uc-figure\\[data-variant="${variant}"\\],\\s*\\.ui-card \\.uc-list\\[data-direction="horizontal"\\] > li > \\.uc-figure\\[data-variant="${variant}"\\] \\{ width: min\\([0-9]+px, [0-9]+cqw\\); flex: none; \\}`);
      expect(css, variant).toMatch(rule);
    }
    expect(css).toContain(".uc-row > .uc-figure ~ :is(.uc-column, .uc-text)");
  });

  it("is five files, each opening with a header that says what it owns", () => {
    const present = readdirSync(__dirname).filter((name) => name.endsWith(".css"));
    expect(present.sort()).toEqual([...FAMILY].sort());
    for (const name of FAMILY) {
      expect(raw[name].trimStart().startsWith("/*"), name).toBe(true);
      expect(raw[name].slice(0, raw[name].indexOf("*/")), name).toMatch(/Owns /);
    }
  });

  it("is loaded in cascade order by index.ts, and the chat loads its eager three itself", () => {
    const index = readFileSync(path.join(__dirname, "index.ts"), "utf8");
    const order = [...index.matchAll(/import "\.\/([a-z]+\.css)";/g)].map((match) => match[1]);
    expect(order).toEqual(["tokens.css", "surfaces.css", "chat.css", "components.css", "motion.css"]);
    for (const file of ["UiResponseCard.tsx", "UiCardEntry.tsx"]) {
      const text = readFileSync(path.join(uiCardsDir, "chat", file), "utf8");
      const eager = [...text.matchAll(/import "\.\.\/styles\/([a-z]+\.css)";/g)].map((match) => match[1]);
      expect(eager, file).toEqual(["tokens.css", "surfaces.css", "chat.css"]);
    }
  });

  it("keeps components.css and motion.css out of the chat page: nothing under chat/ imports them or the index", () => {
    // The eager-graph check (host/eager-graph.test.ts) cannot see CSS, so the chat's stylesheet imports are pinned here.
    for (const file of readdirSync(path.join(uiCardsDir, "chat")).filter((name) => /\.tsx?$/.test(name))) {
      const text = readFileSync(path.join(uiCardsDir, "chat", file), "utf8");
      const styles = [...text.matchAll(/import "\.\.\/styles([^"]*)";/g)].map((match) => match[1]);
      for (const sheet of styles) expect(["/tokens.css", "/surfaces.css", "/chat.css"], `${file} imports styles${sheet}`).toContain(sheet);
    }
  });
});

describe("tokens", () => {
  const light = block(stripped["tokens.css"], ".ui-card {");
  const dark = block(stripped["tokens.css"], ".dark .ui-card,");

  it("defines every seam token, and the tone, hairline and scrim tokens, once, under the .ui-card root", () => {
    for (const token of [...SEAM, ...GAINED]) expect(light, token).toMatch(new RegExp(`${token}:`));
    expect(light).toMatch(/--uc-radius:\s*17px/);
    expect(light).toMatch(/--uc-radius-sm:\s*12px/);
  });

  it("gives the surfaces, hairlines, tones and scrim dark values under the app's theme class and the demo's attribute", () => {
    expect(stripped["tokens.css"]).toContain('[data-theme="dark"] .ui-card');
    for (const token of DARK) expect(dark, token).toContain(`${token}:`);
  });

  it("is one token block per theme: no other rule defines a card token", () => {
    const outside = rules().filter((rule) => !(rule.file === "tokens.css" && rule.context === ""));
    const defined = outside.flatMap((rule) => [...rule.body.matchAll(/(--uc-[a-z0-9-]+)\s*:/g)].map((match) => match[1]));
    expect([...new Set(defined)].filter((name) => !LOCAL.includes(name))).toEqual([]);
    expect(css).not.toMatch(/--ucb-/);
  });

  it("derives every colour from the app's semantic variables, never a raw hue, but the demo's tone text shades", () => {
    const declarations = stripped["tokens.css"].match(/^\s*--uc-(bg|surface|fg|muted|muted-fg|primary|primary-fg|ring|brand|success|warning|info|danger|on-success)(-fg|-soft)?\s*:[^;]*;/gm) ?? [];
    expect(declarations.length).toBeGreaterThan(20);
    // The text colour of a status tone is the demo's shade of the status hue (lane cards-polish), and the ink on the
    // success fill its 950 shade (lane cards-tones): stated as values.
    const shade = /^\s*--uc-((success|warning|info|danger)-fg|on-success)\s*:/;
    for (const line of declarations.filter((line) => !shade.test(line))) expect(line).toMatch(/hsl\(var\(--|color-mix\(/);
    for (const line of declarations.filter((line) => shade.test(line))) expect(line).toMatch(/:\s*rgb\(\d+ \d+ \d+\);/);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it("reads an un-prefixed app token only in the two token blocks, but the phone's room", () => {
    // The phone's room is the app's own four safe-area tokens, which every surface reads instead of env() (the mobile
    // shell plan, section 02, and safe-area-owners.test.ts): the full-screen views pad by --safe-top and --safe-bottom.
    const outside = css.replace(light, "{}").replace(dark, "{}");
    expect(outside.match(/var\(--(?!uc-|safe-(?:top|right|bottom|left)\))[a-z0-9-]+/g) ?? []).toEqual([]);
    expect((light.match(/var\(--(?!uc-)[a-z0-9-]+/g) ?? []).length).toBeGreaterThan(5);
  });
});

describe("rules", () => {
  it("scopes every rule under .ui-card, the page included: the fan's scroll lock is set on its scroller in code", () => {
    const all = rules();
    expect(all.length).toBeGreaterThan(200);
    for (const rule of all) {
      for (const part of rule.selector.split(/,(?![^(]*\))/)) expect(part.trim(), rule.selector).toMatch(/\.ui-card/);
    }
  });

  it("names every class uc-, and states each selector once in its file", () => {
    expect(css).not.toMatch(/\.uicb-|\.uic-/);
    const seen = new Map<string, number>();
    for (const rule of rules()) {
      const key = `${rule.file} ${rule.context} ${rule.selector}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    expect([...seen].filter(([, count]) => count > 1).map(([key]) => key)).toEqual([]);
  });

  it("draws every class it styles from a component, with no class built from an interpolated string", () => {
    const source = sourceText();
    const classes = [...new Set([...css.matchAll(/\.(uc-[a-z0-9-]+)/g)].map((match) => match[1]))];
    expect(classes.length).toBeGreaterThan(100);
    const dead = classes.filter((name) => !new RegExp(`["'\` ]${name}["'\` ]`).test(source));
    expect(dead).toEqual([]);
    expect(source).not.toMatch(/["'`]uc-[a-z-]*\$\{/);
    expect(source).not.toMatch(/uicb-|"uic-/);
  });

  it("writes each shared rule once: the selection ring, the focus ring, the backing, the one-cell grid, the round corners", () => {
    const bodies = rules().map((rule) => rule.body);
    const count = (pattern: RegExp) => bodies.filter((body) => pattern.test(body)).length;
    expect(count(/var\(--uc-sel-ring\)/)).toBe(1);
    expect(count(/outline:\s*2px solid var\(--uc-focus\)/)).toBe(1);
    expect(count(/inset:\s*0 var\(--uc-backing-inset/)).toBe(1);
    expect(count(/grid-area:\s*1 \/ 1/)).toBe(1);
    expect(count(/corner-shape:\s*round/)).toBe(1);
    expect(count(/clip:\s*rect\(0 0 0 0\)/)).toBe(1);
    expect(count(/background:\s*var\(--uc-thumb\)/)).toBe(1);
  });

  it("states no block of five or more declarations twice", () => {
    const blocks = new Map<string, string[]>();
    for (const rule of rules()) {
      const declarations = rule.body
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean)
        .sort();
      if (declarations.length < 5) continue;
      const key = declarations.join(";");
      blocks.set(key, [...(blocks.get(key) ?? []), `${rule.file}: ${rule.selector}`]);
    }
    expect([...blocks.values()].filter((selectors) => selectors.length > 1)).toEqual([]);
  });

  it("never uses transition: all, will-change or opacity to dim text", () => {
    expect(css).not.toMatch(/transition:\s*all/);
    expect(css).not.toMatch(/will-change/);
    const outsideKeyframes = rules()
      .map((rule) => rule.body)
      .join("\n");
    expect(outsideKeyframes.match(/^\s*opacity:\s*0?\.\d+;/gm) ?? []).toEqual([]);
  });

  it("loops only on the live badge's pulse and the busy spinner, both in motion.css, and stops them under reduced motion", () => {
    expect(css.match(/animation:[^;]*infinite/g) ?? []).toHaveLength(2);
    expect(stripped["motion.css"].match(/animation:[^;]*infinite/g) ?? []).toHaveLength(2);
    expect(stripped["motion.css"]).toMatch(/\[data-pulse="true"\][^{]*\{[^}]*animation:[^;]*uc-pulse/);
    const reduced = stripped["motion.css"].slice(stripped["motion.css"].indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toContain("animation: none");
    expect(reduced).toContain("animation-duration: 1.6s");
  });

  it("keeps every transition in motion.css", () => {
    for (const name of FAMILY.filter((file) => file !== "motion.css")) expect(stripped[name], name).not.toMatch(/transition/);
  });

  it("keeps the squircle global and rounds only what must stay a circle", () => {
    expect(css).not.toMatch(/corner-shape:\s*squircle/);
    expect(stripped["surfaces.css"]).toMatch(/\.uc-round[^{]*\{[^}]*corner-shape: round/);
  });
});

describe("the faults from the live run on mai", () => {
  it("does not make the answer bubble a size container, which drew it 28 px wide in the right-aligned user column", () => {
    // Every .ui-card root is a size container (tokens.css); the bubble is an inline box, so its own rule switches that off.
    expect(block(stripped["tokens.css"], ".ui-card {")).toMatch(/container-type:\s*inline-size/);
    const bubble = rules().find((rule) => rule.file === "chat.css" && rule.selector === ".ui-card.uc-response");
    expect(bubble?.body).toMatch(/container-type:\s*normal/);
    expect(bubble?.body).toMatch(/display:\s*inline-flex/);
    // Its own rule wins over the root's: two classes against one.
    expect(".ui-card.uc-response".match(/\./g)).toHaveLength(2);
  });

  it("keeps the selection ring on hover: no hover rule can reach a selected choice", () => {
    const selected = rules().find((rule) => /\.uc-sel\[data-checked\]/.test(rule.selector));
    expect(selected?.body).toMatch(/var\(--uc-sh-raised\),\s*var\(--uc-sel-ring\)/);
    const hovers = rules().filter((rule) => /\.uc-(choice|tab)\b[^,]*:hover/.test(rule.selector));
    expect(hovers.length).toBeGreaterThan(0);
    for (const hover of hovers) expect(hover.selector, hover.selector).toMatch(/:not\([^)]*\[(aria-selected="true"|data-checked)\]/);
  });

  it("keeps an answered option's edge, so in the dark theme it never melts into the card", () => {
    const dimmed = rules().find((rule) => rule.selector.includes(".uc-choice[data-disabled]:not([data-checked])"));
    expect(dimmed?.body).toMatch(/color:\s*var\(--uc-muted-fg\)/);
    expect(dimmed?.body).not.toMatch(/box-shadow/);
    expect(dimmed?.body).not.toMatch(/background/);
  });

  it("puts the chat's frame on the card tier, whose dark value carries the faint white hairline", () => {
    const tier = rules().find((rule) => rule.file === "surfaces.css" && rule.selector.includes(".ui-card.uc-frame"));
    expect(tier?.body).toMatch(/box-shadow:\s*var\(--uc-sh-surface\)/);
    expect(appDark).toMatch(/--shadow-surface:\s*0 0 0 1px rgb\(255 255 255 \/ 0\.0\d\)/);
    const mount = readFileSync(path.join(uiCardsDir, "chat", "UiCardEntry.tsx"), "utf8");
    expect(mount).toMatch(/const FRAME_CLASS = "ui-card uc-mount uc-frame";/);
  });

  it("lets a card with no frame be part of the reply: no surface of its own, a paragraph's gap, the reply's type for its heading and lines", () => {
    const mount = block(stripped["chat.css"], ".ui-card.uc-mount {");
    expect(mount).toMatch(/margin:\s*12px 0/);
    expect(mount).not.toMatch(/padding|background|box-shadow/);
    // Only the frame is on a tier: nothing in surfaces.css draws the bare mount.
    const subjects = rules()
      .filter((rule) => rule.file === "surfaces.css")
      .flatMap((rule) => rule.selector.split(",").map((part) => part.trim()))
      .filter((part) => /\.uc-mount(\)|:not\(\.uc-frame\))*$/.test(part));
    expect(subjects).toEqual([]);
    // The title is an h3, which is the reply's line everywhere (15 px, 600, the demo's card title): chat.css restates nothing.
    const heading = rules().find((rule) => rule.file === "components.css" && rule.selector === '.ui-card .uc-text[data-variant="h3"]');
    expect(heading?.body).toMatch(/font-size:\s*15px/);
    expect(heading?.body).toMatch(/font-weight:\s*600/);
    expect(heading?.body).toMatch(/line-height:\s*1\.5/);
    expect(rules().filter((rule) => rule.file === "chat.css" && /font-size:\s*15px/.test(rule.body) && rule.selector.includes(".uc-text"))).toEqual([]);
    // The line under the title is muted, framed or not (the question's "Monthly, cancel any time.").
    const sub = rules().find((rule) => rule.file === "chat.css" && rule.selector.includes('[data-variant="h3"] + .uc-text[data-variant="body"]'));
    expect(sub?.body).toMatch(/color:\s*var\(--uc-muted-fg\)/);
    expect(sub?.selector).not.toContain(":not(.uc-frame)");
    // On the page the rows and the choices carry the surface tier, at a weight the hover lift and the selection ring beat.
    const page = rules().find((rule) => rule.file === "surfaces.css" && rule.selector.includes(":where(.uc-mount:not(.uc-frame))"));
    expect(page?.selector).toContain(".uc-choice");
    expect(page?.selector).toContain('.uc-card[data-tier="row"]');
    expect(page?.body).toMatch(/box-shadow:\s*var\(--uc-sh-surface\)/);
    const source = readFileSync(path.join(uiCardsDir, "chat", "UiCardEntry.tsx"), "utf8");
    expect(source).toMatch(/const MOUNT_CLASS = "ui-card uc-mount";/);
    expect(source).toMatch(/className=\{framing === "frame" \? FRAME_CLASS : MOUNT_CLASS\}/);
  });

  it("reads the three tiers from the app's tokens, which carry both themes, and pads the frame as the demo's card", () => {
    const light = block(stripped["tokens.css"], ".ui-card {");
    const dark = block(stripped["tokens.css"], ".dark .ui-card,");
    for (const tier of ["surface", "raised", "floating"]) {
      expect(light).toMatch(new RegExp(`--uc-sh-${tier}:\\s*var\\(--shadow-${tier}\\);`));
      expect(dark, tier).not.toMatch(new RegExp(`--uc-sh-${tier}:`));
      expect(appLight, tier).toMatch(new RegExp(`--shadow-${tier}:\\s*0 \\d+px \\d+px rgb\\(0 0 0`));
      expect(appDark, tier).toMatch(new RegExp(`--shadow-${tier}:\\s*0 0 0 1px rgb\\(255 255 255`));
    }
    expect(block(stripped["chat.css"], ".ui-card.uc-frame {")).toMatch(/padding:\s*18px/);
  });

  it("puts the answered tag in the card's head, top right in the frame, and keeps the head's room for it", () => {
    expect(block(stripped["chat.css"], ".ui-card.uc-mount {")).toMatch(/position:\s*relative/);
    expect(block(stripped["chat.css"], ".ui-card.uc-mount > .uc-answered {")).toMatch(/position:\s*absolute/);
    const tag = block(stripped["chat.css"], ".ui-card.uc-frame > .uc-answered {");
    expect(tag).toMatch(/top:\s*18px/);
    expect(tag).toMatch(/right:\s*18px/);
    const room = rules().find((rule) => rule.file === "chat.css" && rule.selector.includes(".uc-form-head") && !rule.selector.includes(":not("));
    expect(room?.selector).toMatch(/\.ui-card\.uc-mount\[data-tag\]/);
    expect(room?.body).toMatch(/padding-inline-end:/);
    const mount = readFileSync(path.join(uiCardsDir, "chat", "UiCardEntry.tsx"), "utf8");
    expect(mount).not.toMatch(/data-ui-cards="footer"[\s\S]*LazyAnsweredTag[\s\S]*<\/CardEntrance>/);
  });

  it("keeps as much of a card's own first line free as a long word in the tag can take, on a phone and wider", () => {
    const px = (body: string | undefined, name: string) => Number(new RegExp(`${name}:\\s*(\\d+)px`).exec(body ?? "")?.[1]);
    const long = rules().filter((rule) => rule.file === "chat.css" && rule.selector.includes("[data-tag-long]") && rule.selector.endsWith("::before"));
    const room = (phone: boolean, icon: boolean) =>
      px(long.find((rule) => rule.context.startsWith("@container") === phone && rule.selector.includes('[data-place-icon="line"]') === icon)?.body, "width");
    const cap = px(rules().find((rule) => rule.file === "components.css" && rule.context.startsWith("@container uic") && rule.selector === ".ui-card .uc-answered")?.body, "max-width");
    expect(room(true, false)).toBeGreaterThanOrEqual(cap);
    // The icon stands to the tag's right, 28px and the 8px between them.
    for (const phone of [true, false]) expect(room(phone, true) - room(phone, false)).toBe(28 + 8);
    expect(room(false, false)).toBeGreaterThan(cap);
  });

  it("keeps that room on every line of a heading held to a number of lines, where not every engine floats it", () => {
    expect(block(stripped["components.css"], '.ui-card .uc-text[data-clamp="true"] {')).toMatch(/display:\s*-webkit-box/);
    const px = (body: string | undefined, name: string) => Number(new RegExp(`${name}:\\s*(\\d+)px`).exec(body ?? "")?.[1]);
    const long = rules().filter((rule) => rule.file === "chat.css" && rule.selector.includes("[data-tag-long]"));
    const held = long.filter((rule) => rule.selector.includes('[data-clamp="true"]'));
    expect(held.find((rule) => rule.selector.endsWith("::before"))?.body).toMatch(/content:\s*none/);
    const gap = px(long.find((rule) => rule.selector.endsWith("::before"))?.body, "margin-inline-start");
    for (const phone of [true, false]) {
      for (const icon of [true, false]) {
        const at = (rule: Rule) => rule.context.startsWith("@container") === phone && rule.selector.includes('[data-place-icon="line"]') === icon;
        const floated = long.find((rule) => at(rule) && rule.selector.endsWith("::before"));
        const padded = held.find((rule) => at(rule) && !rule.selector.endsWith("::before"));
        expect(px(padded?.body, "padding-inline-end"), `phone ${phone}, icon ${icon}`).toBe(px(floated?.body, "width") + gap);
      }
    }
  });

  it("puts the square backing under every tinted pill's text, the vault badge and the answer bubble included, on an opaque fill", () => {
    const backing = rules().find((rule) => rule.file === "surfaces.css" && rule.selector.includes("::after") && rule.selector.includes(".uc-badge"));
    for (const pill of [".uc-badge", ".uc-chip", ".uc-vault-badge", ".uc-response"]) expect(backing?.selector, pill).toContain(pill);
    expect(block(stripped["components.css"], ".ui-card .uc-vault-badge {")).toMatch(/--uc-backing:\s*var\(--uc-brand-soft\)[\s\S]*background:\s*var\(--uc-backing\)/);
    // The answer bubble is a white chip: its backing is the surface it is filled with, kept clear of the rounded corners.
    expect(block(stripped["chat.css"], ".ui-card.uc-response {")).toMatch(/--uc-backing:\s*var\(--uc-surface\);\s*--uc-backing-inset:\s*18px/);
    // A translucent fill under a square of the same fill reads as two tints; the soft tones are the hue mixed into the surface.
    const softs = stripped["tokens.css"].match(/--uc-[a-z]+-soft:[^;]*;/g) ?? [];
    expect(softs).toHaveLength(10);
    for (const soft of softs) expect(soft).toMatch(/color-mix\(in srgb, hsl\(var\(--[a-z-]+\)\) \d+%, var\(--uc-surface\)\)/);
  });

  it("draws the answer bubble as the demo's chip: the chip tier, the user's tail corner, one line with an 18 px tick, changed and withdrawn answers dimmed", () => {
    const tier = rules().find((rule) => rule.file === "surfaces.css" && rule.selector.includes(".ui-card.uc-response") && !rule.selector.includes("::after"));
    expect(tier?.selector).toContain(".ui-card .uc-chip");
    expect(tier?.body).toMatch(/box-shadow:\s*var\(--uc-sh-chip\)/);
    expect(stripped["surfaces.css"]).not.toMatch(/uc-response[^{]*\{[^}]*--uc-sh-raised/);
    const bubble = block(stripped["chat.css"], ".ui-card.uc-response {");
    expect(bubble).toMatch(/display:\s*inline-flex/);
    expect(bubble).toMatch(/align-items:\s*center/);
    expect(bubble).toMatch(/border-radius:\s*18px 18px 6px 18px/);
    expect(bubble).toMatch(/padding:\s*8px 12px 8px 10px/);
    const tick = block(stripped["chat.css"], ".ui-card .uc-response-tick {");
    expect(tick).toMatch(/width:\s*18px/);
    expect(tick).toMatch(/background:\s*var\(--uc-success\)/);
    const dimmed = rules().find((rule) => rule.file === "chat.css" && rule.selector === '.ui-card.uc-response:is([data-superseded="true"], [data-kind="withdrawn"])');
    expect(dimmed?.body).toMatch(/color:\s*var\(--uc-muted-fg\)/);
    expect(dimmed?.body).not.toMatch(/opacity/);
    expect(block(stripped["chat.css"], ".ui-card .uc-response-was {")).toMatch(/font-size:\s*11px/);
    const surface = readFileSync(path.join(uiCardsDir, "chat", "UiResponseCard.tsx"), "utf8");
    expect(surface).toMatch(/className="uc-response-tick uc-round"/);
  });

  it("draws a press with several answers as a receipt in the same chip: the tick by the title, a label column and a value that wraps (operator, 2026-10-20)", () => {
    const chat = stripped["chat.css"];
    expect(block(chat, '.ui-card.uc-response[data-layout="receipt"] {')).toMatch(/align-items:\s*flex-start/);
    expect(block(chat, ".ui-card .uc-response-title {")).toMatch(/display:\s*block/);
    const fields = block(chat, ".ui-card .uc-response-fields {");
    expect(fields).toMatch(/display:\s*grid/);
    expect(fields).toMatch(/grid-template-columns:\s*fit-content\(35%\) minmax\(0, 1fr\)/);
    expect(block(chat, ".ui-card .uc-response-field {")).toMatch(/display:\s*contents/);
    // A long label wraps in its own column, at most a third of the receipt, and a long value in its own (the phone's
    // 304 px receipt gave a 34-character question half the width and the value a word a line).
    expect(block(chat, ".ui-card .uc-response-label {")).toMatch(/max-width:\s*10rem/);
    expect(block(chat, ".ui-card .uc-response-value[data-whole] {")).toMatch(/grid-column:\s*1 \/ -1/);
  });

  it("stacks a receipt on a phone, each label over its value, as the answered card does (operator ruling, 2026-10-20)", () => {
    const phone = rules().filter((rule) => rule.file === "chat.css" && rule.context === "@media (max-width: 520px)");
    const body = (selector: string) => phone.find((rule) => rule.selector === selector)?.body ?? "";
    expect(body(".ui-card .uc-response-fields")).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(body(".ui-card .uc-response-label")).toMatch(/max-width:\s*none/);
    expect(body(".ui-card .uc-response-field + .uc-response-field > :first-child")).toMatch(/margin-top:\s*6px/);
    // Wider than a phone, the label keeps its column.
    expect(block(stripped["chat.css"], ".ui-card .uc-response-fields {")).toMatch(/fit-content\(35%\) minmax\(0, 1fr\)/);
  });

  it("wraps a receipt's value as an answered card wraps its answer: at its spaces and hyphens, a long token only where it would overflow (operator, 2026-10-20)", () => {
    const wrapOf = (text: string, selector: string) => block(text, selector).match(/overflow-wrap:\s*([a-z-]+)/)?.[1];
    const value = block(stripped["chat.css"], ".ui-card .uc-response-value {");
    expect(value).toMatch(/overflow-wrap:\s*break-word/);
    expect(value).not.toMatch(/anywhere|break-all|word-break|hyphens:\s*auto/);
    expect(wrapOf(stripped["chat.css"], ".ui-card .uc-response-value {")).toBe(wrapOf(stripped["components.css"], ".ui-card .uc-field-answer {"));
  });

  it("draws a secret's marker in the sheet the chat and the card both load, so the receipt and the answered card draw it alike (operator, 2026-10-20)", () => {
    const chat = stripped["chat.css"];
    expect(block(chat, ".ui-card .uc-secret {")).toMatch(/font-weight:\s*400;\s*color:\s*var\(--uc-muted-fg\)/);
    expect(block(chat, ".ui-card .uc-secret-lock {")).toMatch(/margin-right:\s*4px/);
    expect(stripped["components.css"]).not.toMatch(/uc-secret/);
  });

  it("maps the dark brand to the app's dark primary, as the demo did", () => {
    const dark = block(stripped["tokens.css"], ".dark .ui-card,");
    expect(dark).toMatch(/--uc-brand:\s*hsl\(var\(--primary\)\);/);
    expect(dark).toMatch(/--uc-brand-soft:\s*color-mix\(in srgb, hsl\(var\(--primary\)\) 20%, var\(--uc-surface\)\);/);
    expect(block(stripped["tokens.css"], ".ui-card {")).toMatch(/--uc-brand:\s*hsl\(var\(--brand-icon\)\);/);
  });

  it("types into inputs at 14 px, as the demo", () => {
    expect(block(stripped["components.css"], ".ui-card .uc-input {")).toMatch(/font-size:\s*14px/);
  });

  it("sits the chat flat on the page tone, so a card reads as a white surface lifted off the page", () => {
    expect(appLight).toMatch(/--page:\s*60 25% 98%/);
    expect(appDark).toMatch(/--page:\s*60 3% 14%/);
    expect(readFileSync(path.resolve(uiCardsDir, "../../../tailwind.config.ts"), "utf8")).toContain('page: "hsl(var(--page))"');
    const indexSrc = readFileSync(path.resolve(uiCardsDir, "../../pages/Index.tsx"), "utf8");
    expect(indexSrc).toMatch(/className="h-full w-full flex flex-col bg-background"/);
    expect(indexSrc).not.toContain("page-backdrop");
  });
});

describe("the segmented track Segmented and Tabs share (lane cards-tabs, the operator's tabs verdict of 2026-10-08)", () => {
  const surfaces = rules().filter((rule) => rule.file === "surfaces.css");
  const body = (selector: string) => {
    const rule = surfaces.find((candidate) => candidate.selector === selector);
    expect(rule, selector).toBeDefined();
    return rule!.body;
  };

  it("writes the track once, in surfaces.css, and both components draw it", () => {
    const trackRules = rules().filter((rule) => /^\.ui-card \.uc-track(-row|-thumb|-item|-label)?\b/.test(rule.selector));
    expect(trackRules.length).toBeGreaterThan(5);
    for (const rule of trackRules) expect(rule.file, rule.selector).toMatch(/^(surfaces|motion)\.css$/);
    expect(css).not.toMatch(/\.uc-seg-(thumb|item)\b|\.uc-tab\b/);
    for (const file of ["Segmented.tsx", "Tabs.tsx"]) {
      const source = readFileSync(path.join(uiCardsDir, "components", file), "utf8");
      expect(source, file).toMatch(/useTrack\(/);
      expect(source, file).toMatch(/\{track\.thumb\}/);
      for (const name of ["uc-track", "uc-track-row", "uc-track-item", "uc-track-label"]) expect(source, `${file} ${name}`).toMatch(new RegExp(`"(?:[a-z- ]* )?${name}(?: [a-z- ]*)?"`));
    }
  });

  it("is a plain muted pill sized to its items and never wider than the card, with no inset and no outline", () => {
    const track = body(".ui-card .uc-track");
    expect(track).toMatch(/background:\s*var\(--uc-muted\)/);
    expect(track).toMatch(/width:\s*fit-content/);
    expect(track).toMatch(/max-width:\s*100%/);
    expect(track).toMatch(/border-radius:\s*999px/);
    expect(track).not.toMatch(/box-shadow|border:|outline/);
    const row = body(".ui-card .uc-track-row");
    expect(row).toMatch(/padding:\s*3px/);
    expect(row).toMatch(/overflow-x:\s*auto/);
    expect(row).toMatch(/scrollbar-width:\s*none/);
    expect(row).toMatch(/isolation:\s*isolate/);
  });

  it("keeps the labels on a layer above the thumb, at 28 px in a 34 px track, never wrapping and never shrinking", () => {
    expect(body(".ui-card .uc-track-thumb")).toMatch(/z-index:\s*0/);
    expect(body(".ui-card .uc-track-thumb")).toMatch(/top:\s*3px;[\s\S]*bottom:\s*3px/);
    const item = body(".ui-card .uc-track-item");
    expect(item).toMatch(/z-index:\s*1/);
    expect(item).toMatch(/height:\s*28px/);
    expect(item).toMatch(/white-space:\s*nowrap/);
    expect(item).toMatch(/flex:\s*none/);
    expect(item).toMatch(/max-width:\s*\d+em/);
    // A long title is cut short at its end, so a step number at its start always shows.
    const label = body(".ui-card .uc-track-label");
    expect(label).toMatch(/text-overflow:\s*ellipsis/);
    expect(label).toMatch(/overflow:\s*hidden/);
  });

  it("changes only the label's colour on hover and selection: no fill, no lift, no ring on an item", () => {
    const states = body('.ui-card .uc-track-item:is(:hover, [data-state="on"], [aria-selected="true"])');
    expect(states.split(";").map((part) => part.trim().split(":")[0]).filter(Boolean).sort()).toEqual(["background", "color"]);
    expect(states).toMatch(/background:\s*transparent/);
    for (const rule of rules().filter((candidate) => /uc-track/.test(candidate.selector))) expect(rule.body, rule.selector).not.toMatch(/--uc-sel-ring|--uc-sh-raised/);
  });

  it("shows keyboard focus as the site's soft ring round the whole track, on focus-visible only, apart from the thumb", () => {
    const focus = surfaces.find((rule) => /outline:\s*2px solid var\(--uc-focus\)/.test(rule.body));
    expect(focus?.selector).toContain(".ui-card .uc-track:has(.uc-track-item:focus-visible)");
    expect(body(".ui-card .uc-track-item:focus-visible")).toMatch(/outline:\s*0/);
    // Drawn just inside the track's edge, so a form's measured body, which clips its overflow, never cuts it.
    expect(body('.ui-card .uc-track:has(.uc-track-item:focus-visible), .ui-card :is(.uc-measured, .uc-disc-body) .uc-tabpanel:focus-visible')).toMatch(/outline-offset:\s*-2px/);
    // and it wins over the shared rule's offset: a later rule of at least the same specificity.
    const order = surfaces.map((rule) => rule.selector);
    expect(order.findIndex((selector) => selector.includes(":is(.uc-measured, .uc-disc-body) .uc-tabpanel"))).toBeGreaterThan(order.findIndex((selector) => selector.includes(".ui-card .uc-tabpanel:focus-visible,")));
    // Nothing draws a ring on plain :focus, which a click also sets.
    expect(css).not.toMatch(/uc-track[^{]*:focus(?!-visible|-within)/);
  });

  it("fades the side of a scrolled row that holds more, in the pill's own fill, and fades the fade in motion.css", () => {
    expect(body(".ui-card .uc-track::before")).toMatch(/linear-gradient\(to right, var\(--uc-muted\)/);
    expect(body(".ui-card .uc-track::after")).toMatch(/linear-gradient\(to left, var\(--uc-muted\)/);
    const fade = body(".ui-card .uc-track::before, .ui-card .uc-track::after");
    expect(fade).toMatch(/opacity:\s*0;/);
    expect(fade).toMatch(/pointer-events:\s*none/);
    expect(body(".ui-card .uc-track[data-fade-left]::before, .ui-card .uc-track[data-fade-right]::after")).toMatch(/opacity:\s*1/);
    expect(stripped["motion.css"]).toMatch(/\.uc-track::before,\s*\.ui-card \.uc-track::after\s*\{\s*transition:\s*opacity/);
  });

  it("draws the tab panel flat on the card: no fill, no shadow, no padding of its own", () => {
    const panel = rules().find((rule) => rule.selector === ".ui-card .uc-tabpanel");
    expect(panel?.body).not.toMatch(/background|box-shadow|padding/);
    expect(css).not.toMatch(/\.uc-tabpanel[^{]*\{[^}]*background/);
  });

  it("draws no required mark (the demo draws none), and a field's label on the demo's 19.5 px line", () => {
    expect(rules().filter((rule) => rule.selector.includes(".uc-field-req"))).toEqual([]);
    const label = rules().find((rule) => rule.selector === ".ui-card .uc-field-label");
    expect(label?.body).toMatch(/font-size:\s*13px;\s*font-weight:\s*550;\s*line-height:\s*1\.5/);
  });
});

describe("the picture strip (DECISIONS 53)", () => {
  /** A Row of small pictures only: no medium, large or header picture among its children. */
  const SMALL = ':not(:has(> :not(.uc-figure:not([data-variant="mediumFeature"]):not([data-variant="largeFeature"]):not([data-variant="header"]))))';
  /** A Row of icons or avatars only. */
  const TINY = ':not(:has(> :not(.uc-figure:not([data-variant$="Feature"]):not([data-variant="header"]))))';
  /** Four pictures or more. */
  const FOUR = ":has(> .uc-figure ~ .uc-figure ~ .uc-figure ~ .uc-figure)";

  it("is one rule set in the list rows: small squares under a row's text, every one drawn, a count on a deck face", () => {
    const strip = rules().filter((rule) => rule.file === "components.css" && (rule.selector.includes(SMALL) || rule.selector.includes(TINY)));
    expect(strip.length).toBeGreaterThanOrEqual(4);
    const squares = strip.find((rule) => rule.selector.endsWith("> .uc-figure") && rule.selector.includes('.uc-card[data-tier="row"]'));
    expect(squares?.body).toMatch(/width:\s*40px/);
    expect(strip.some((rule) => rule.selector.includes("::after") && /counter\(uc-pictures\)/.test(rule.body))).toBe(true);
  });

  it("draws every picture it holds, wrapping rather than hiding the fifth on (lane cards-choice-cap)", () => {
    // The fifth and sixth picture of a "three to six" strip were hidden, found only in the lightbox, and a deck face
    // counted four at most: a hidden picture increments no counter.
    const strip = rules().filter((rule) => rule.file === "components.css" && (rule.selector.includes(SMALL) || rule.selector.includes(TINY)));
    const hidesSome = strip.filter(
      (rule) => /display:\s*none/.test(rule.body) && rule.selector.split(/,(?![^(]*\))/).some((part) => / ~ \.uc-figure$/.test(part.trim())),
    );
    expect(hidesSome).toEqual([]);
    const row = strip.find((rule) => /counter-reset:\s*uc-pictures/.test(rule.body));
    expect(row?.body).toMatch(/flex-wrap:\s*wrap/);
  });

  it("is keyed on its pictures: icons or avatars, or four or more small ones; never a Row with a medium or large picture (fixes-4)", () => {
    const squares = rules().find((rule) => rule.file === "components.css" && /width:\s*40px;\s*counter-increment:\s*uc-pictures/.test(rule.body));
    const selectors = squares?.selector.split(/,(?![^(]*\))/).map((part) => part.trim()) ?? [];
    expect(selectors).toHaveLength(3);
    for (const selector of selectors) {
      // Every strip is a Row of small pictures: medium, large and header pictures keep the size asked...
      expect(selector.includes(SMALL) || selector.includes(TINY), selector).toBe(true);
      // ...and in a list row or a choice, thumbnails make a strip only four or more at a time; a deck face folds any number.
      if (!selector.includes(".uc-rcard-face")) expect(selector.includes(TINY) || selector.includes(FOUR), selector).toBe(true);
    }
    // The old key, any Row of pictures only, is gone.
    expect(css).not.toMatch(/:not\(:has\(> :not\(\.uc-figure\)\)\) > \.uc-figure \{[^}]*width:\s*40px/);
  });
});

describe("the phone (lane cards-responsive, ruling 57): rules for a card 440 px wide or narrower", () => {
  const PHONE = "@container uic (max-width: 440px)";
  const phone = () => rules().filter((rule) => rule.file === "components.css" && rule.context === PHONE);
  const decls = (body: string) => body.replace(/\s+/g, " ").trim();

  it("puts a feature picture beside other things in a Row on its own line at the top, full width, and wraps the row", () => {
    const figure = phone().find((rule) => rule.selector.includes('.uc-row:has(> :not(.uc-figure)) > .uc-figure[data-variant="mediumFeature"]'));
    expect(figure?.selector).toContain('.uc-row:has(> :not(.uc-figure)) > .uc-figure[data-variant="largeFeature"]');
    expect(figure?.selector).not.toContain("smallFeature");
    expect(decls(figure?.body ?? "")).toMatch(/order: -1;.*flex: 1 0 100%;.*width: 100%;.*max-width: none;/);
    const row = phone().find((rule) => rule.selector.includes('.uc-row:has(> .uc-figure[data-variant="mediumFeature"]):has(> :not(.uc-figure))'));
    expect(row?.selector).toContain('.uc-row:has(> .uc-figure[data-variant="largeFeature"]):has(> :not(.uc-figure))');
    expect(decls(row?.body ?? "")).toBe("flex-wrap: wrap;");
  });

  it("keeps the feature picture's width beside the text above the phone width", () => {
    const wide = rules().find((rule) => rule.context === "" && rule.selector.startsWith('.ui-card .uc-row > .uc-figure[data-variant="mediumFeature"]'));
    expect(decls(wide?.body ?? "")).toMatch(/width: min\(320px, 45cqw\);/);
  });
});

describe("FactList's columns and baseline (lane cards-responsive)", () => {
  const decls = (body: string) => body.replace(/\s+/g, " ").trim();

  it("makes the list its own size container and draws two columns of pairs only when each gets 220 px", () => {
    const wrap = rules().find((rule) => rule.context === "" && rule.selector === ".ui-card .uc-facts-wrap");
    expect(decls(wrap?.body ?? "")).toMatch(/container: uc-facts \/ inline-size;/);
    const two = rules().filter((rule) => rule.selector.includes('.uc-facts[data-columns="2"]'));
    expect(two.map((rule) => rule.context)).toEqual(["@container uc-facts (min-width: 456px)"]);
    expect(decls(two[0].body)).toMatch(/grid-template-columns: auto minmax\(0, 1fr\) auto minmax\(0, 1fr\);/);
    // The card's own width no longer decides it: no phone rule names the facts.
    expect(rules().filter((rule) => rule.context.startsWith("@container uic") && rule.selector.includes(".uc-facts["))).toEqual([]);
  });

  it("sizes the label column to its longest label and aligns each pair on its first baseline", () => {
    const list = rules().find((rule) => rule.context === "" && rule.selector === ".ui-card .uc-facts");
    expect(decls(list?.body ?? "")).toMatch(/grid-template-columns: auto minmax\(0, 1fr\);/);
    expect(decls(list?.body ?? "")).toMatch(/align-items: baseline;/);
    const value = rules().find((rule) => rule.context === "" && rule.selector === ".ui-card .uc-facts dd");
    expect(decls(value?.body ?? "")).not.toMatch(/display: flex|align-items/);
  });
});

describe("the agent's layout components on a phone (lane cards-responsive, fault 3)", () => {
  const PHONE = "@container uic (max-width: 440px)";
  const decls = (body: string) => body.replace(/\s+/g, " ").trim();

  it("has one phone width for the card family: 440 px", () => {
    const widths = new Set(rules().filter((rule) => rule.context.startsWith("@container uic")).map((rule) => rule.context));
    expect([...widths]).toEqual([PHONE]);
  });

  it("stacks a second text column under the first, and wraps the row that holds them", () => {
    const column = rules().find((rule) => rule.context === PHONE && rule.selector.includes('.uc-column:has(> .uc-text[data-variant="body"]) ~ .uc-column:has(> .uc-text[data-variant="body"])'));
    expect(decls(column?.body ?? "")).toBe("min-width: 100%;");
    const row = rules().find((rule) => rule.context === PHONE && rule.selector.includes('.uc-row:has(> .uc-column ~ .uc-column > .uc-text[data-variant="body"])'));
    expect(decls(row?.body ?? "")).toBe("flex-wrap: wrap;");
  });

  it("puts a grid of tiles with words in one column, and lets the stat tiles' rule win over it", () => {
    const phone = rules().filter((rule) => rule.context === PHONE && rule.selector.includes(".uc-grid"));
    const words = phone.findIndex((rule) => rule.selector.includes('.uc-grid:has(> .uc-card[data-tier="tile"] .uc-text[data-variant="body"])') && rule.selector.includes('.uc-grid:has(> .uc-card[data-tier="tile"] .uc-facts-wrap)'));
    const stats = phone.findIndex((rule) => rule.selector.includes('[data-variant="overline"]:first-child'));
    expect(words).toBeGreaterThanOrEqual(0);
    expect(decls(phone[words].body)).toBe("grid-template-columns: minmax(0, 1fr);");
    expect(stats).toBeGreaterThan(words);
  });

  it("lets a badge after a heading in a Row wrap under it at every width", () => {
    const badge = rules().find((rule) => rule.context === "" && rule.selector === '.ui-card .uc-row:has(> .uc-text[data-variant^="h"] ~ .uc-badge)');
    expect(decls(badge?.body ?? "")).toBe("flex-wrap: wrap;");
  });
});

describe("a card composed from components, as finished as the demo's (lane cards-polish, ruling 59)", () => {
  const light = block(stripped["tokens.css"], ".ui-card {");
  const rule = (selector: string) => {
    const found = rules().find((r) => r.file === "components.css" && r.context === "" && r.selector.split(/,(?![^(]*\))/).map((part) => part.trim()).includes(selector));
    expect(found, selector).toBeTruthy();
    return (found as Rule).body;
  };

  it("spaces a card's body in the demo's rhythm: 12 px between blocks, 6 px in a tile and under a heading, 4 px for a line that belongs to the one above", () => {
    expect(light).toMatch(/--uc-gap-block:\s*12px/);
    expect(light).toMatch(/--uc-gap-tile:\s*6px/);
    expect(light).toMatch(/--uc-gap-words:\s*6px/);
    expect(light).toMatch(/--uc-gap-line:\s*4px/);
    expect(rule('.ui-card .uc-card:not([data-tier="row"]) > .uc-column')).toMatch(/--uc-col-gap:\s*var\(--uc-gap-block\);\s*gap:\s*var\(--uc-col-gap\)/);
    expect(rule('.ui-card .uc-card[data-tier="tile"] > .uc-column')).toMatch(/--uc-col-gap:\s*var\(--uc-gap-tile\)/);
  });

  it("pads a card as the demo's card, 18 px at every width, and a tile as the demo's tiles", () => {
    expect(rule(".ui-card .uc-card")).toMatch(/padding:\s*18px/);
    expect(rule('.ui-card .uc-card[data-tier="tile"]')).toMatch(/padding:\s*var\(--uc-pad-tile\)/);
    const phone = rules().filter((r) => r.context.includes("max-width") && /\.uc-card\b/.test(r.selector) && /padding/.test(r.body) && !/data-tier="row"/.test(r.selector));
    expect(phone).toEqual([]);
  });

  it("draws the demo's type scale: h2 its 19 px panel headline, h3 its card title, h4 a name, h5 a compare's column name, body and caption at its reading sizes", () => {
    expect(rule('.ui-card .uc-text[data-variant="h2"]')).toMatch(/font-size:\s*19px;\s*font-weight:\s*700;\s*line-height:\s*1\.5;\s*letter-spacing:\s*-0\.015em/);
    expect(rule('.ui-card .uc-text[data-variant="h3"]')).toMatch(/font-size:\s*15px;\s*font-weight:\s*600;\s*line-height:\s*1\.5;\s*letter-spacing:\s*-0\.01em/);
    expect(rule('.ui-card .uc-text[data-variant="h4"]')).toMatch(/font-size:\s*14px;\s*font-weight:\s*600;\s*line-height:\s*1\.5/);
    expect(rule('.ui-card .uc-text[data-variant="h5"]')).toMatch(/font-size:\s*13px;\s*font-weight:\s*600;\s*line-height:\s*1\.5/);
    expect(rule('.ui-card .uc-text[data-variant="caption"]')).toMatch(/font-size:\s*12\.5px;\s*color:\s*var\(--uc-muted-fg\)/);
    expect(light).toMatch(/font-size:\s*14px;\s*line-height:\s*1\.5;\s*letter-spacing:\s*normal/);
  });

  it("draws each status tone's text in the demo's shade: the 700 of its hue in light, the 400 in dark, the 300 for blue and red on the shell's lighter dark card", () => {
    const dark = block(stripped["tokens.css"], ".dark .ui-card,");
    // Blue-400 and red-400 fell to 4.1:1 and 3.7:1 on their fills when the shell lightened the dark card (lane
    // cards-tones, tones.test.ts); the 300s read at 5.8:1 and 5.4:1 there.
    const demo = {
      light: { success: "rgb(4 120 87)", warning: "rgb(180 83 9)", info: "rgb(29 78 216)", danger: "rgb(185 28 28)" },
      dark: { success: "rgb(52 211 153)", warning: "rgb(251 191 36)", info: "rgb(147 197 253)", danger: "rgb(252 165 165)" },
    };
    for (const [tone, value] of Object.entries(demo.light)) expect(light).toContain(`--uc-${tone}-fg: ${value};`);
    for (const [tone, value] of Object.entries(demo.dark)) expect(dark).toContain(`--uc-${tone}-fg: ${value};`);
  });

  it("draws a badge as the demo's pill: 22 px, 11.5 px at 550 on the demo's line height, its soft fill in its tone", () => {
    const badge = rule(".ui-card .uc-badge");
    expect(badge).toMatch(/height:\s*22px/);
    expect(badge).toMatch(/font-size:\s*11\.5px;\s*font-weight:\s*550;\s*line-height:\s*1\.5/);
    expect(rule('.ui-card .uc-badge[data-tone="success"]')).toMatch(/--uc-backing:\s*var\(--uc-success-soft\);\s*color:\s*var\(--uc-success-fg\)/);
  });

  it("draws a fact's value in medium weight under its muted label, on the demo's 8 by 16 px grid", () => {
    expect(rule(".ui-card .uc-facts dd")).toMatch(/font-weight:\s*500/);
    expect(rule(".ui-card .uc-facts dt")).toMatch(/color:\s*var\(--uc-muted-fg\)/);
    expect(rule(".ui-card .uc-facts")).toMatch(/gap:\s*8px 16px;[\s\S]*font-size:\s*13px/);
  });

  it("draws the link that closes a card as the demo's primary pill from the Button's own rules, 14 px under the block before it", () => {
    const cta = '.ui-card .uc-card:not([data-tier="row"]) > .uc-column > .uc-link:last-child';
    expect(rule(cta)).toContain("height: 34px");
    const shares = (selector: string) => rules().filter((r) => r.file === "components.css" && r.selector.split(/,(?![^(]*\))/).map((part) => part.trim()).includes(selector)).map((r) => r.selector.split(/,(?![^(]*\))/)[0].trim());
    expect(shares(cta)).toEqual([".ui-card .uc-btn", '.ui-card .uc-btn[data-variant="primary"]', cta]);
    expect(shares(`${cta}:active`)).toEqual([".ui-card .uc-btn:active:not(:disabled)"]);
    expect(shares(`${cta}:hover`)).toEqual(['.ui-card .uc-btn[data-variant="primary"]:hover:not(:disabled)']);
    expect(rules().find((r) => r.file === "components.css" && r.selector === cta)?.body).toMatch(/margin-top:\s*calc\(14px - var\(--uc-col-gap\)\)/);
  });

  it("draws a header picture at 16:9, 3:2 on a phone, at the inner radius", () => {
    // The variant's shape, unless the card names one (Image.aspect sets --uc-aspect on the figure).
    expect(rule('.ui-card .uc-figure[data-variant="header"] .uc-img-box')).toMatch(/aspect-ratio:\s*var\(--uc-aspect,\s*16 \/ 9\)/);
    const phone = rules().find((r) => r.context.includes("max-width: 440px") && r.selector === '.ui-card .uc-figure[data-variant="header"] .uc-img-box');
    expect(phone?.body).toMatch(/aspect-ratio:\s*var\(--uc-aspect,\s*3 \/ 2\)/);
    expect(rule(".ui-card .uc-img-box")).toMatch(/border-radius:\s*var\(--uc-radius-sm\)/);
  });

  it("draws a card's surface as the demo's: the surface tier from the app's token, 17 px, no ring; a tile 14 px with 12 px padding, a picture tile 16 px", () => {
    expect(light).toMatch(/--uc-radius-tile:\s*14px/);
    expect(light).toMatch(/--uc-radius-tile-picture:\s*16px/);
    expect(light).toMatch(/--uc-pad-tile:\s*12px/);
    expect(light).toMatch(/--uc-sh-surface:\s*var\(--shadow-surface\)/);
    const surface = rules().find((r) => r.file === "surfaces.css" && r.selector.startsWith(".ui-card .uc-card,"));
    expect(surface?.body).toMatch(/background:\s*var\(--uc-surface\);\s*box-shadow:\s*var\(--uc-sh-surface\);\s*border-radius:\s*var\(--uc-radius\)/);
    expect(surface?.body).not.toMatch(/border:|outline:/);
    const tile = rules().find((r) => r.file === "surfaces.css" && r.selector === '.ui-card .uc-card[data-tier="tile"]');
    expect(tile?.body).toMatch(/border-radius:\s*var\(--uc-radius-tile\)/);
    const flush = rules().find((r) => r.file === "components.css" && r.selector.startsWith('.ui-card .uc-card[data-tier="tile"] > .uc-column > .uc-figure:first-child') && !r.selector.includes(".uc-img-box"));
    expect(flush?.body).toMatch(/margin:\s*calc\(-1 \* var\(--uc-pad-tile\)\) calc\(-1 \* var\(--uc-pad-tile\)\) calc\(10px - var\(--uc-col-gap\)\)/);
  });
});

describe("the recipes lane's batch 1 against the demo (lane cards-polish)", () => {
  const find = (selector: string) => rules().find((r) => r.context === "" && r.selector.split(/,(?![^(]*\))/).map((part) => part.trim()).includes(selector))?.body ?? "";

  it("draws a row's name on the demo's 21 px line, its thumbnail at the demo's 12 px radius, and choice rows 8 px apart", () => {
    expect(find('.ui-card :is(.uc-card[data-tier="row"] .uc-text[data-variant="h4"], .uc-choice-slot .uc-text[data-variant="h4"], .uc-choice[data-layout="row"] .uc-choice-title)')).toMatch(/font-size:\s*14px;\s*font-weight:\s*600;\s*line-height:\s*1\.5/);
    expect(find('.ui-card .uc-figure[data-variant="smallFeature"] .uc-img-box')).toMatch(/border-radius:\s*var\(--uc-radius-sm\)/);
    expect(find('.ui-card .uc-choices:has(> .uc-choice[data-layout="row"])')).toMatch(/gap:\s*8px/);
    expect(find(".ui-card .uc-choices")).toMatch(/gap:\s*10px/);
  });

  it("draws an icon beside a caption in a Row at the caption's 14 px and muted colour, close to its words", () => {
    expect(find('.ui-card .uc-row:has(> .uc-text[data-variant="caption"]) > .uc-icon')).toMatch(/width:\s*14px;\s*height:\s*14px;\s*color:\s*var\(--uc-muted-fg\)/);
    expect(find('.ui-card .uc-row > .uc-icon + .uc-text[data-variant="caption"]')).toMatch(/margin-inline-start:\s*-4px/);
  });

  it("puts a choice card's badge at the end of the overline's line, beside it and never over it", () => {
    // Frank, 2026-11-13: "the badges are overlapping the title". The corner badge sat over a long overline.
    expect(find(".ui-card .uc-choice-top")).not.toMatch(/min-height|justify-content/);
    expect(find(".ui-card .uc-choice-top")).toMatch(/display:\s*flex;\s*align-items:\s*flex-start;\s*gap:\s*8px/);
    expect(find('.ui-card .uc-choice-top > .uc-text[data-variant="overline"]')).toMatch(/flex:\s*1 1 auto;\s*min-width:\s*0;\s*overflow-wrap:\s*anywhere/);
    const badge = find(".ui-card .uc-choice-top > .uc-badge");
    expect(badge).toMatch(/flex:\s*none;\s*margin:\s*-3px -2px -3px auto/);
    expect(badge).not.toMatch(/position:\s*absolute/);
    expect(find(".ui-card .uc-choice-price small")).toMatch(/font-size:\s*12px;\s*color:\s*var\(--uc-muted-fg\);\s*font-weight:\s*500/);
  });
});

describe("the recipes lane's batch 2 against the demo (lane cards-polish)", () => {
  const find = (selector: string) => rules().find((r) => r.context === "" && r.selector.split(/,(?![^(]*\))/).map((part) => part.trim()).includes(selector))?.body ?? "";

  it("draws a Button's child Text as the Button's own label (C)", () => {
    expect(find(".ui-card .uc-btn .uc-text")).toMatch(/font-size:\s*inherit;\s*font-weight:\s*inherit;\s*line-height:\s*inherit;\s*letter-spacing:\s*inherit;\s*color:\s*inherit/);
  });

  it("draws a thumbnail beside a name and a caption at the demo's 56 px and 10 px, the two lines with no gap, and marks beside a name as mini pills (E)", () => {
    const fiftySix = '.ui-card .uc-row:has(> .uc-column > .uc-text[data-variant^="h"]:first-child + .uc-text[data-variant="caption"]:last-child) > .uc-figure[data-variant="smallFeature"]';
    expect(find(fiftySix)).toMatch(/width:\s*56px/);
    expect(find(`${fiftySix} .uc-img-box`)).toMatch(/border-radius:\s*10px/);
    expect(find('.ui-card .uc-text[data-variant^="h"] + .uc-row:not(:has(> :not(.uc-badge))) > .uc-badge')).toMatch(/padding:\s*1px 4px;\s*border-radius:\s*4px;\s*font-size:\s*9\.5px;\s*font-weight:\s*700;\s*letter-spacing:\s*0\.03em/);
  });

  it("draws a table's column pictures at the demo's 74 px and 10 px (F)", () => {
    expect(find('.ui-card .uc-list > li > .uc-row > .uc-column > .uc-figure[data-variant="mediumFeature"]:first-child .uc-img-box')).toMatch(/aspect-ratio:\s*auto;\s*height:\s*74px;\s*border-radius:\s*10px/);
  });

  it("draws a site's mark beside its caption as the demo's 16 px favicon at 4 px (J)", () => {
    expect(find('.ui-card .uc-row:has(> .uc-text[data-variant="caption"]) > .uc-figure[data-variant="icon"] .uc-img-box')).toMatch(/width:\s*16px;\s*border-radius:\s*4px/);
  });
});

describe("the recipes lane's batch 3 against the demo (lane cards-polish)", () => {
  const find = (selector: string) => rules().find((r) => r.context === "" && r.selector.split(/,(?![^(]*\))/).map((part) => part.trim()).includes(selector))?.body ?? "";

  it("draws a price line as the demo's: the figure 18/27 at 650, its note 12/500 on its baseline beside it or 11/500 under it (2)", () => {
    const beside = '.ui-card .uc-row:has(> .uc-text[data-variant="h2"]:first-child + .uc-text[data-variant="caption"])';
    const under = '.ui-card .uc-row > .uc-column:has(> .uc-text[data-variant="h2"]:first-child + .uc-text[data-variant="caption"]:last-child)';
    expect(find(`${beside} > .uc-text[data-variant="h2"]`)).toMatch(/font-size:\s*18px;\s*font-weight:\s*650;\s*line-height:\s*1\.5;\s*letter-spacing:\s*-0\.01em/);
    expect(find(`${under} > .uc-text[data-variant="h2"]`)).toMatch(/font-size:\s*18px/);
    expect(find(`${beside} > .uc-text`)).toMatch(/align-self:\s*baseline/);
    expect(find(`${beside} > .uc-text[data-variant="caption"]`)).toMatch(/font-size:\s*12px;\s*font-weight:\s*500/);
    expect(find(`${under} > .uc-text[data-variant="caption"]`)).toMatch(/font-size:\s*11px;\s*font-weight:\s*500/);
  });

  it("draws a journey's fare line at 12 px with its disclosure 6 px under it, the disclosure's summary at 400 and its facts as the demo's fare rules (3)", () => {
    expect(find('.ui-card .uc-column > .uc-route + .uc-text[data-variant="caption"]')).toMatch(/font-size:\s*12px/);
    expect(find(".ui-card .uc-column > .uc-route ~ .uc-disc")).toMatch(/margin-top:\s*3px/);
    expect(find(".ui-card .uc-disc-btn")).not.toMatch(/font-weight/);
    expect(find(".ui-card .uc-disc-inner .uc-facts dt")).toMatch(/color:\s*var\(--uc-fg\);\s*font-weight:\s*550/);
    expect(find(".ui-card .uc-disc-inner .uc-facts dt::after")).toMatch(/content:\s*":"/);
    expect(find(".ui-card .uc-disc-inner .uc-facts dd")).toMatch(/font-weight:\s*400/);
  });

  it("draws a stay drawn through a template child as the demo's stay tile: its picture flush and square (Frank, 2026-11-09), 12 px in, 16 px corners, lines 4 px apart (4, 5)", () => {
    const pic = '.ui-card .uc-choice:not([data-layout="row"]) > .uc-choice-slot > .uc-column > .uc-figure[data-variant="header"]:first-child';
    expect(find(pic)).toMatch(/margin:\s*calc\(-1 \* var\(--uc-pad-tile\)\)/);
    expect(find(`${pic} .uc-img-box`)).toMatch(/aspect-ratio:\s*var\(--uc-aspect,\s*1\);/);
    expect(find('.ui-card .uc-choice:not([data-layout="row"]):has(> .uc-choice-slot > .uc-column > .uc-figure[data-variant="header"]:first-child)')).toMatch(/padding:\s*var\(--uc-pad-tile\);\s*border-radius:\s*var\(--uc-radius-tile-picture\)/);
    expect(find('.ui-card .uc-choice:not([data-layout="row"]) > .uc-choice-slot > .uc-column')).toMatch(/--uc-col-gap:\s*var\(--uc-gap-line\);\s*gap:\s*var\(--uc-col-gap\)/);
  });

  it("sets a Rating in a caption's line at the caption's 12.5 px, and a row's lines 3 px apart as the demo's (6, 7)", () => {
    expect(find('.ui-card .uc-row:has(> .uc-text[data-variant="caption"]) > .uc-rating')).toMatch(/font-size:\s*12\.5px/);
    expect(find('.ui-card :is(.uc-card[data-tier="row"] .uc-column, .uc-choice-slot .uc-column, .uc-choice-main)')).toMatch(/gap:\s*3px/);
  });
});

describe("the recipes lane's final re-pair against the demo (lane cards-polish-2)", () => {
  const find = (selector: string) => rules().find((r) => r.context === "" && r.selector.split(/,(?![^(]*\))/).map((part) => part.trim()).includes(selector))?.body ?? "";

  it("spaces a form step's fields 14 px apart and 14 px over the footer, its help line 12 px and 6 px under its field (1)", () => {
    expect(find(".ui-card .uc-form-step > .uc-column")).toMatch(/gap:\s*14px;\s*padding-bottom:\s*14px/);
    expect(find('.ui-card .uc-form-step > .uc-column > .uc-field + .uc-text[data-variant="caption"]')).toMatch(/margin-top:\s*-8px;\s*font-size:\s*12px/);
  });

  it("sets a section's label 10 px over its list and sections 14 px apart, a name's marks on its baseline 1 px under it (2)", () => {
    expect(find('.ui-card .uc-column > .uc-text[data-variant="overline"]:first-child + .uc-list')).toMatch(/margin-top:\s*2px/);
    expect(find('.ui-card .uc-column > .uc-column:has(> .uc-text[data-variant="overline"]:first-child + .uc-list) + .uc-column:has(> .uc-text[data-variant="overline"]:first-child + .uc-list)')).toMatch(/margin-top:\s*6px/);
    expect(find('.ui-card .uc-row:has(> .uc-text[data-variant^="h"]:first-child + .uc-row:not(:has(> :not(.uc-badge)))) > *')).toMatch(/align-self:\s*baseline/);
    // Anchored in its Row, so it outranks a row card's nested-row gap (4px 8px) and keeps the demo's 4 px between marks
    expect(find('.ui-card .uc-row > .uc-text[data-variant^="h"] + .uc-row:not(:has(> :not(.uc-badge)))')).toMatch(/gap:\s*4px;[\s\S]*position:\s*relative;\s*top:\s*1px/);
  });

  it("pads a table's cells 9 px as the demo's and its pictured head 15 px over and 6 px under (3)", () => {
    expect(find('.ui-card .uc-list[data-direction="vertical"] > li + li:has(> .uc-row > .uc-text)')).toMatch(/padding-top:\s*9px;\s*margin-top:\s*9px/);
    // Rows drawn from the data (the compare's, lane cards-compare-rows) are a List in the table's item after the head:
    // its first row takes the table's hairline at the same 9 px, so a filled table draws as one written row by row.
    expect(find('.ui-card .uc-list[data-direction="vertical"] > li + li:has(> .uc-list[data-direction="vertical"] > li:first-child > .uc-row > .uc-text)')).toMatch(
      /padding-top:\s*9px;\s*margin-top:\s*9px/,
    );
    expect(find('.ui-card .uc-list[data-direction="vertical"] > li:first-child > .uc-row:has(> .uc-column > .uc-figure:first-child)')).toMatch(/padding:\s*15px 0 6px/);
  });

  it("sets a segmented track's labels on the demo's 19.5 px line (the form's Test and Live)", () => {
    const label = rules().find((r) => r.file === "surfaces.css" && r.selector === ".ui-card .uc-track-label");
    expect(label?.body).toMatch(/line-height:\s*1\.5/);
  });

  it("draws bold in a head's, a form's or a field's Markdown line at 600, as the body's (4)", () => {
    expect(find(".ui-card :is(.uc-head-sub, .uc-form-sub, .uc-field-desc) strong")).toMatch(/font-weight:\s*600/);
  });
});

