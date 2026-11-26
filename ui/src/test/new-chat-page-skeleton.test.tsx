/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { NewChatPageSkeleton } from "@/components/chat-home/NewChatPageSkeleton";

afterEach(cleanup);

describe("new chat page skeleton", () => {
  it("matches the landing components while leaving the hero copy blank", () => {
    const { container } = render(<NewChatPageSkeleton />);

    expect(screen.getByRole("status", { name: "Loading new chat" })).toBeInTheDocument();
    // The quick-switch agent row is parked, so the skeleton must not reserve
    // for it either -- a strip here would hand off to an empty band.
    expect(container.querySelector('[data-skeleton="agent-strip"]')).not.toBeInTheDocument();
    expect(container.querySelectorAll('[data-skeleton="agent-card"]')).toHaveLength(0);
    expect(container.querySelector('[data-skeleton="composer"]')).toBeInTheDocument();
    // Nothing under the composer: the example-prompt carousel was removed, so the skeleton reserves none.
    expect(container.querySelector('[data-skeleton="prompt-carousel"]')).not.toBeInTheDocument();
    expect(container.querySelectorAll('[data-skeleton="prompt-card"]')).toHaveLength(0);
    expect(container.querySelector('[data-skeleton="mobile-quick-actions"]')).toHaveClass("md:hidden");
    // The phone's quick-action row belongs under the greeting, in the block
    // the hero reservation sits in -- not down against the composer. If the
    // landing moves it, this has to move with it.
    const heroBlock = container
      .querySelector('[data-layout-reservation="hero-copy"]')!
      .parentElement!.parentElement!;
    const quickActions = container.querySelector('[data-skeleton="mobile-quick-actions"]')!;
    expect(heroBlock.contains(quickActions)).toBe(true);
    expect(quickActions.nextElementSibling).toBeNull();
    expect(quickActions).not.toHaveClass("mb-9");

    const heroReservation = container.querySelector('[data-layout-reservation="hero-copy"]');
    expect(heroReservation).toBeInTheDocument();
    expect(heroReservation).not.toHaveClass("animate-pulse");
    expect(container.querySelector('[data-skeleton="hero-copy"]')).not.toBeInTheDocument();
  });

  it("preserves the main first-paint geometry", () => {
    const { container } = render(<NewChatPageSkeleton />);

    // The hero h1 alone, now that the tagline beneath it is parked: the old
    // reservation carried a 16px gap and a 20px line the page no longer draws.
    // Its height is the heading's own line box, not a rounded pixel count.
    expect(container.querySelector('[data-layout-reservation="hero-copy"]')).toHaveClass(
      "h-[calc(1.85rem*1.06)]",
      "sm:h-[calc(2.55rem*1.02)]",
    );
    expect(container.querySelector('[data-skeleton="composer"]')).toHaveClass("md:max-w-[795px]");
    const composerShell = container.querySelector('[data-skeleton="composer-shell"]');
    expect(composerShell).toHaveClass(
      "md:min-h-[118px]",
      "md:rounded-[40px]",
    );
    expect(composerShell?.querySelector('[data-skeleton="composer-avatar"]')).toBeInTheDocument();
    expect(composerShell?.querySelectorAll('[data-skeleton="composer-action"]')).toHaveLength(2);
    expect(container.querySelector('[data-skeleton="composer-model"]')).not.toBeInTheDocument();
    expect(container.querySelector('[data-skeleton="composer-effort"]')).not.toBeInTheDocument();
  });
});

/** The skeleton stands in for the whole of `ChatArtifactWorkspace` -- Index.tsx
 *  renders one or the other, never both -- so every bit of vertical chrome the
 *  settled tree puts above the greeting is chrome the skeleton has to reserve.
 *  jsdom has no layout engine, so these read the settled classes out of the
 *  three real files, hang them in the same nesting order beside the rendered
 *  skeleton, and resolve the offsets by hand at a fixed viewport. Reading the
 *  sources is the point: change `pt-4` in Thread or the card's border in
 *  ChatArtifactWorkspace and this goes red rather than the phone doing it. */
const MOBILE = { width: 430, height: 932 };
const DESKTOP = { width: 1280, height: 800 };
const ROOT_FONT_PX = 16;
const BREAKPOINT_PX: Record<string, number> = { sm: 640, md: 768, lg: 1024, xl: 1280 };

function readSource(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

/** Pull one class string out of a real component. Throws rather than returning
 *  an empty string, so a regex that has drifted off its anchor fails loudly
 *  instead of quietly making both sides of the comparison zero. */
function classesFrom(source: string, pattern: RegExp, what: string): string {
  const found = source.match(pattern)?.[1];
  if (!found) throw new Error(`could not read the ${what} classes from source`);
  return found;
}

/** Strip a breakpoint prefix, dropping the class when it does not apply at this
 *  width. Arbitrary values carry colons of their own, so only the known
 *  breakpoints count as a prefix. */
function activeAt(className: string, width: number): string | null {
  const prefixed = className.match(/^(sm|md|lg|xl):(.+)$/);
  if (!prefixed) return className;
  return width >= BREAKPOINT_PX[prefixed[1]] ? prefixed[2] : null;
}

/** The only two things above the greeting that occupy vertical space: a top
 *  border and top padding. Later classes on the same element win, which is how
 *  `pt-4 md:pt-0` resolves. */
const TOP_SPACE: Record<string, { group: "border" | "padding"; px: number }> = {
  border: { group: "border", px: 1 },
  "border-t": { group: "border", px: 1 },
  "border-0": { group: "border", px: 0 },
  "border-t-0": { group: "border", px: 0 },
  "py-4": { group: "padding", px: 16 },
  "pt-4": { group: "padding", px: 16 },
  "p-0": { group: "padding", px: 0 },
  "py-0": { group: "padding", px: 0 },
  "pt-0": { group: "padding", px: 0 },
  "pt-[15vh]": { group: "padding", px: MOBILE.height * 0.15 },
};

function topSpaceAbove(leaf: Element, root: Element, width: number): number {
  let total = 0;
  for (let node = leaf.parentElement; node; node = node.parentElement) {
    const resolved: Partial<Record<"border" | "padding", number>> = {};
    for (const raw of node.className.split(/\s+/).filter(Boolean)) {
      const className = activeAt(raw, width);
      const rule = className ? TOP_SPACE[className] : undefined;
      if (rule) resolved[rule.group] = rule.px;
    }
    total += (resolved.border ?? 0) + (resolved.padding ?? 0);
    if (node === root) break;
  }
  return total;
}

/** The reservation's own height, `h-[calc(<size>rem*<leading>)]`. */
function reservedHeightPx(className: string, width: number): number {
  let height: number | null = null;
  for (const raw of className.split(/\s+/).filter(Boolean)) {
    const active = activeAt(raw, width);
    const calc = active?.match(/^h-\[calc\((\d*\.?\d+)rem\*(\d*\.?\d+)\)\]$/);
    if (calc) height = Number(calc[1]) * ROOT_FONT_PX * Number(calc[2]);
  }
  if (height === null) throw new Error(`no hero reservation height at ${width}px: ${className}`);
  return height;
}

/** The h1's line box, which is what the reservation has to equal. */
function lineBoxPx(className: string, width: number): number {
  let size: number | null = null;
  let leading: number | null = null;
  for (const raw of className.split(/\s+/).filter(Boolean)) {
    const active = activeAt(raw, width);
    const fontSize = active?.match(/^text-\[(\d*\.?\d+)rem\]$/);
    if (fontSize) size = Number(fontSize[1]) * ROOT_FONT_PX;
    const lineHeight = active?.match(/^leading-\[(\d*\.?\d+)\]$/);
    if (lineHeight) leading = Number(lineHeight[1]);
  }
  if (size === null || leading === null) throw new Error(`no hero type scale at ${width}px`);
  return size * leading;
}

describe("landing skeleton hands the hero over without a jump", () => {
  const workspaceSource = readSource("../components/chat-artifacts/ChatArtifactWorkspace.tsx");
  const threadSource = readSource("../components/assistant-ui/thread/Thread.tsx");
  const indexSource = readSource("../pages/Index.tsx");

  // Phone: a plain chat has no card (the card and its border come only with
  // the tabbed Chat/Preview pane, 2026-09-16); the viewport pads itself.
  const phoneCard = classesFrom(
    workspaceSource,
    /"(flex h-full min-h-0 flex-col overflow-hidden)",/,
    "phone chat pane",
  );
  // The bottom padding is the pill row's room (THREAD_PILL_ROOM_CLASS, DECISIONS 97); only the top counts here.
  const phoneViewport = classesFrom(
    threadSource,
    /cn\("(px-\[10px\] pt-4)", THREAD_PILL_ROOM_CLASS\)/,
    "phone thread viewport",
  );
  // Desktop: no card border, and the centred viewport has no padding at all.
  const wideCard = classesFrom(
    workspaceSource,
    /"(relative h-full min-h-0 min-w-0 overflow-hidden)"/,
    "wide chat pane",
  );
  // The centred branch of the viewport's padding: a bare string since the stream's bar took no room (4e08941591).
  const wideViewport = classesFrom(threadSource, /centered\s*\?\s*"(p-0)"/, "centred thread viewport");
  // The greeting's own stack, and the h1 inside it.
  const heroStack = classesFrom(
    indexSource,
    /"(w-full space-y-10 pb-10 pt-\[15vh\] md:pt-0)"/,
    "landing hero stack",
  );
  const heroType = classesFrom(
    indexSource,
    /"(font-display font-normal tracking-\[-0\.025em\][^"]*)"/,
    "landing hero type scale",
  );

  /** Everything between the card and the greeting -- the tabs, the thread root,
   *  the dropzone, the transcript region, ThreadPrimitive.Empty -- adds no
   *  padding and no border, so the card and the viewport are the whole story. */
  function renderSettledHero(card: string, viewport: string) {
    const { container } = render(
      <div className={card}>
        <div className={viewport}>
          <div className={heroStack}>
            <h1 data-settled-hero className={heroType} />
          </div>
        </div>
      </div>,
    );
    return {
      root: container.firstElementChild!,
      hero: container.querySelector("[data-settled-hero]")!,
    };
  }

  function renderSkeletonHero() {
    const { container } = render(<NewChatPageSkeleton />);
    return {
      root: container.firstElementChild!,
      hero: container.querySelector('[data-layout-reservation="hero-copy"]')!,
      row: container.querySelector('[data-skeleton="mobile-quick-actions"]')!,
    };
  }

  it("reserves the phone's viewport padding above the greeting", () => {
    const settled = renderSettledHero(phoneCard, phoneViewport);
    const skeleton = renderSkeletonHero();

    // 16px viewport padding + 15vh of 932. The card's 1px top edge went with
    // the card (a plain chat on a phone has none since 2026-09-16).
    expect(topSpaceAbove(settled.hero, settled.root, MOBILE.width)).toBeCloseTo(
      16 + MOBILE.height * 0.15,
      6,
    );
    expect(topSpaceAbove(skeleton.hero, skeleton.root, MOBILE.width)).toBeCloseTo(
      topSpaceAbove(settled.hero, settled.root, MOBILE.width),
      6,
    );
  });

  it("reserves the greeting's own line box, so the row below it starts level", () => {
    const settled = renderSettledHero(phoneCard, phoneViewport);
    const skeleton = renderSkeletonHero();

    expect(reservedHeightPx(skeleton.hero.className, MOBILE.width)).toBeCloseTo(
      lineBoxPx(heroType, MOBILE.width),
      6,
    );

    // The quick-action row starts one greeting plus the stack's pb-10 below the
    // hero's top, on both sides -- the 40px gap the mai reading found equal.
    const gapPx = 40;
    expect(heroStack).toContain("pb-10");
    const settledRowTop =
      topSpaceAbove(settled.hero, settled.root, MOBILE.width) +
      lineBoxPx(heroType, MOBILE.width) +
      gapPx;
    const skeletonRowTop =
      topSpaceAbove(skeleton.hero, skeleton.root, MOBILE.width) +
      reservedHeightPx(skeleton.hero.className, MOBILE.width) +
      gapPx;
    expect(skeletonRowTop).toBeCloseTo(settledRowTop, 6);
    expect(skeleton.row.parentElement).toBe(skeleton.hero.parentElement!.parentElement);
  });

  it("adds none of that chrome on desktop, where the settled tree has none", () => {
    const settled = renderSettledHero(wideCard, wideViewport);
    const skeleton = renderSkeletonHero();

    expect(topSpaceAbove(settled.hero, settled.root, DESKTOP.width)).toBe(0);
    expect(topSpaceAbove(skeleton.hero, skeleton.root, DESKTOP.width)).toBe(0);
    expect(reservedHeightPx(skeleton.hero.className, DESKTOP.width)).toBeCloseTo(
      lineBoxPx(heroType, DESKTOP.width),
      6,
    );
  });
});
