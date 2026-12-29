/**
 * The thread's rows ease to where the layout has put them.
 *
 * The layout still changes at once and the follow (Thread.tsx) is still the only owner of `scrollTop`. After it has put
 * the thread at its end, `moved()` finds how far each piece on screen went (glide-units.ts), draws it where it was with a
 * `translateY`, and lets that ease to nothing (glide-spring.ts). Only transform and opacity change, nothing runs once
 * the rows are in place, and no transform is left on them: a row on a layer of its own loses its sharp text on Windows.
 *
 * Nothing that arrives is drawn over what stands below it, or cut (glide-clear.ts): it waits unseen until the rows
 * above have made its room, then fades in. A new message has nothing below it and fades in as it comes up.
 *
 * `getBoundingClientRect` includes the transform, so whoever measures the thread calls `lift`, `land` or `rest` first. A
 * scroll handler asks `scrollHeight` and `offsetOf` instead: taking the transforms off and putting them back makes the
 * browser work out the style and the layout again for each reader of the event.
 */
import { noteMotionFrame, placesAtOnce } from "@/lib/motion-pace";
import { hasSelfMoves, onSelfRemainder, selfMoved, selfRemainder, takeSelfMoves } from "@/lib/self-moving-height";
import { drawnOffsets, haveRoom, limitOverlap, LONGEST_WAIT_MS } from "./glide-clear";
import { atRest, pushGlide, stepGlide, type Glide } from "./glide-spring";
import { GLIDE_ROOM, piecesOf, rowsBelow, type GlidePiece } from "./glide-units";
import { wordsTakenOver } from "./stopped-words";

const FADE_MS = 200;
/** A piece this far above the view, its place and where it is drawn both, shows nothing, so it is given no transform. */
const OUT_OF_VIEW_PX = 48;

/**
 * A place held for something still loading: a card, or a picture, which has no height until it has loaded. What takes
 * the place is new, though its element is not. A picture among words does not count, or the words would vanish with it.
 */
function holdsPlace(el: HTMLElement): boolean {
  if (el.querySelector('[data-ui-cards="skeleton"]')) return true;
  const words = el.textContent?.trim() ?? "";
  const loading = el.querySelector("[data-glide-placeholder]");
  if (loading) return words === (loading.textContent?.trim() ?? "");
  return words === "" && Array.from(el.querySelectorAll("img")).some((img) => !img.complete);
}

type Unit = GlidePiece & {
  glide: Glide;
  /** Its place on screen with no transform, when last measured. */
  top: number;
  height: number;
  room: number;
  placeholder: boolean;
  /** When it began to wait for its room, or to fade in; both null once it is simply there. */
  waitingSince: number | null;
  fadingSince: number | null;
  drawnX: number;
  drawnOpacity: number | null;
};

export type RowGlide = {
  /** The thread follows its end and its rows ease when they move. */
  readonly easing: boolean;
  /** Takes the transforms off so the layout can be measured. `moved`, `land` or `rest` follows in the same frame. */
  lift(): void;
  /** The viewport's `scrollHeight` as laid out: a piece drawn below its place makes the browser's own larger. */
  scrollHeight(): number;
  /** How far below its place `el` is drawn. */
  offsetOf(el: Element): number;
  /** The rows have a new layout: ease every piece from where it was. `atEnd`: the follow has put the thread at its end. */
  moved(atEnd: boolean): void;
  /** Something in the thread held its own place (lib/keep-in-place.ts): a tab switch in a card, which moves nothing gently, or a box closing by its own height. */
  held(): void;
  /** Every piece is in its place now, and the next move is counted from here. */
  land(): void;
  /** The thread is not following: everything in its place, and nothing measured until `land` or `scrolled`. */
  rest(): void;
  /** The thread scrolled by itself or by hand, which is not a move of its rows. */
  scrolled(): void;
  dispose(): void;
};

const STILL: Glide = { x: 0, v: 0 };

/** `root` holds the thread and its composer, whose panels open by their own height. */
export function createRowGlide(viewport: HTMLElement, content: HTMLElement, root: HTMLElement): RowGlide {
  let units: Unit[] = [];
  let seeded = false;
  /** How many body parts each row on screen had. A row not in it has not been seen. */
  let seen = new WeakMap<HTMLElement, number>();
  let scrollAt = 0;
  let viewTop = 0;
  let viewBottom = 0;
  let width = 0;
  /** The heights of the view and of the rows when last measured. */
  let shape = { view: 0, rows: 0 };
  let frame = 0;
  let steppedAt = 0;
  let pinned = false;

  const draw = (unit: Unit, x: number, opacity: number | null) => {
    if (unit.drawnX !== x) unit.el.style.transform = x === 0 ? "" : `translateY(${x}px)`;
    unit.drawnX = x;
    if (unit.drawnOpacity !== opacity) unit.el.style.opacity = opacity === null ? "" : String(opacity);
    unit.drawnOpacity = opacity;
  };

  const lift = () => {
    for (const unit of units) {
      if (unit.drawnX !== 0) unit.el.style.transform = "";
      unit.drawnX = 0;
    }
  };

  const shapeNow = () => ({ view: viewport.clientHeight, rows: content.getBoundingClientRect().height });

  const settle = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    for (const unit of units) draw(unit, 0, null);
  };

  /** The pieces on screen, and a screen above it, which come down into view when something under them goes. */
  const measure = (): Unit[] => {
    const view = viewport.getBoundingClientRect();
    viewTop = view.top;
    viewBottom = view.bottom;
    scrollAt = viewport.scrollTop;
    width = content.offsetWidth;
    shape = shapeNow();
    return rowsBelow(content, view.top - view.height).flatMap((row) => {
      const pieces = piecesOf(row);
      const room = row.querySelector<HTMLElement>(`[${GLIDE_ROOM}]`)?.offsetHeight ?? 0;
      const lastPart = pieces.map((piece) => piece.part).lastIndexOf("body");
      return pieces.flatMap((piece, i) => {
        const rect = piece.el.getBoundingClientRect();
        if (rect.height === 0) return [];
        return [{
          ...piece,
          glide: STILL,
          top: rect.top,
          height: rect.height,
          room: i === lastPart ? room : 0,
          placeholder: holdsPlace(piece.el),
          waitingSince: null,
          fadingSince: null,
          drawnX: 0,
          drawnOpacity: null,
        }];
      });
    });
  };

  const remember = () => {
    const parts = new Map<HTMLElement, number>();
    for (const unit of units) parts.set(unit.row, Math.max(parts.get(unit.row) ?? 0, unit.part === "body" ? unit.index + 1 : 0));
    for (const [row, count] of parts) seen.set(row, count);
  };

  const place = () => {
    settle();
    units = measure();
    seen = new WeakMap();
    remember();
    seeded = true;
  };

  const land = () => {
    pinned = false;
    place();
    takeSelfMoves(root);
  };

  const rest = () => {
    if (!seeded) return;
    pinned = false;
    settle();
    units = [];
    seeded = false;
  };

  const render = (now: number): boolean => {
    const pieces = units.map((unit) => ({ top: unit.top, height: unit.height, x: unit.glide.x, room: unit.room, waiting: unit.waitingSince !== null, whole: unit.part === "body" }));
    const ready = haveRoom(pieces, drawnOffsets(pieces), viewBottom);
    units.forEach((unit, i) => {
      if (unit.waitingSince === null || !(ready[i] || now - unit.waitingSince >= LONGEST_WAIT_MS)) return;
      unit.waitingSince = null;
      unit.fadingSince = now;
      pieces[i].waiting = false;
    });
    // One that waited its longest may still be short of room.
    limitOverlap(pieces);
    const xs = drawnOffsets(pieces);
    const px = window.devicePixelRatio || 1;
    let busy = false;
    units.forEach((unit, i) => {
      if (pieces[i].x !== unit.glide.x) unit.glide = pushGlide(unit.glide, pieces[i].x - unit.glide.x);
      const faded = unit.fadingSince === null ? 1 : (now - unit.fadingSince) / FADE_MS;
      if (faded >= 1) unit.fadingSince = null;
      // Unseen, it stays in its place: drawn lower it would lengthen the thread's scroll range.
      if (unit.waitingSince !== null) draw(unit, 0, 0);
      else if (unit.top + unit.height + Math.max(xs[i], 0) < viewTop - OUT_OF_VIEW_PX) draw(unit, 0, null);
      else {
        const rem = atRest(unit.glide) ? 0 : selfRemainder(root, unit.el, pinned);
        draw(unit, Math.round((xs[i] + rem) * px) / px, faded >= 1 ? null : Math.max(0, faded));
      }
      if (!atRest(unit.glide) || unit.waitingSince !== null || unit.fadingSince !== null) busy = true;
    });
    return busy;
  };

  const tick = (now: number) => {
    frame = 0;
    const seconds = (now - steppedAt) / 1000;
    steppedAt = now;
    // The device can't keep up: everything to its place, where nothing lies over anything. A box may have changed its own
    // height in this frame already: its note stays for the resize callback, which tells by it what else has grown.
    if (noteMotionFrame(seconds * 1000)) {
      place();
      return;
    }
    for (const unit of units) unit.glide = stepGlide(unit.glide, seconds);
    if (render(now)) frame = requestAnimationFrame(tick);
  };

  /** Gives each piece the movement it had, and what the layout has added to it. */
  const carry = (old: Unit[], now: number, atEnd: boolean) => {
    const before = new Map(old.map((unit) => [unit.el, unit]));
    const self = takeSelfMoves(root);
    pinned = atEnd && viewport.scrollHeight > viewport.clientHeight + 1;
    const push = (was: Unit, top: number, el: HTMLElement) => pushGlide(was.glide, was.top - top - selfMoved(self, el, pinned));
    let above: Unit | null = null;
    const wasThere = (unit: Unit) => before.has(unit.el) || before.has(unit.row);
    const firstKnown = units.findIndex(wasThere);
    const kept = new Set(units.map((unit) => unit.el));
    // What stood at this place of the reply and is still on screen: the piece now there came in beside it, and is new.
    const movedAway = (unit: Unit) => old.some((was) => was.row === unit.row && was.part === "body" && was.index === unit.index && kept.has(was.el));
    // The saved words of a stopped reply, in a card of their own, go on from the ones that were on screen.
    const taken = wordsTakenOver(old, units, (row) => !seen.has(row));
    const oldAt = new Map(old.map((unit, i) => [unit, i]));
    /** It stood under words that stand under it now: the footer of the card they left. */
    const passed = (was: Unit, i: number) =>
      taken.size > 0 && units.some((unit, j) => j > i && taken.has(unit) && oldAt.get(taken.get(unit)!)! < oldAt.get(was)!);
    units.forEach((unit, i) => {
      const was = before.get(unit.el) ?? taken.get(unit);
      const parts = seen.get(unit.row);
      // Rows above every one that was there came down from above the view, or are older: they are not new.
      // Nor is a piece that was on screen, whatever its place in the reply is now that a part came in above it.
      const isNew = !was && (parts === undefined ? firstKnown >= 0 && i > firstKnown : unit.part === "body" && (unit.index >= parts || movedAway(unit)));
      if (was && passed(was, i)) {
        // Eased up from there it would lie over the words, so it comes in at its new place.
        unit.glide = above?.glide ?? STILL;
        unit.drawnOpacity = was.drawnOpacity;
        unit.waitingSince = now;
      } else if (was) {
        unit.glide = push(was, unit.top, unit.el);
        unit.waitingSince = was.waitingSince;
        unit.fadingSince = was.fadingSince;
        // An element drawn afresh has no style yet.
        unit.drawnOpacity = was.el === unit.el ? was.drawnOpacity : null;
        if (was.placeholder && !unit.placeholder) unit.waitingSince = now;
      } else if (parts !== undefined && unit.part === "head") {
        // A running reply's first words: its row was one piece and is now several. The name stands where the row did.
        const row = before.get(unit.row);
        unit.glide = row ? push(row, unit.row.getBoundingClientRect().top, unit.row) : above?.glide ?? STILL;
      } else if (parts === undefined || unit.part !== "footer" || before.has(unit.row)) {
        // The footer that comes with a reply's first words comes up with them: held at its place, it would have the
        // name above it rise at once to keep clear.
        unit.glide = above?.glide ?? STILL;
      }
      if (isNew || (!was && unit.part === "footer" && before.has(unit.row))) unit.waitingSince = now;
      above = unit;
    });
    // From above the view, seen before or not: with the row under it.
    for (let i = firstKnown - 1; i >= 0; i -= 1) {
      units[i].glide = units[i + 1].glide;
      units[i].waitingSince = null;
    }
  };

  const moved = (atEnd: boolean) => {
    // Hidden, no frame would come to finish the move, and removed rows would stay in memory. A new width (tabs opening
    // beside the chat) sets every line afresh, and layout is instant.
    if (!seeded || document.hidden || content.offsetWidth !== width || placesAtOnce()) {
      land();
      return;
    }
    lift();
    const old = units;
    units = measure();
    const kept = new Set(units.map((unit) => unit.el));
    for (const unit of old) if (!kept.has(unit.el)) draw(unit, 0, null);
    const now = performance.now();
    carry(old, now, atEnd);
    remember();
    if (!frame) steppedAt = now;
    if (render(now) && !frame) frame = requestAnimationFrame(tick);
  };

  const scrollHeight = () => {
    if (!units.some((unit) => unit.drawnX > 0)) return viewport.scrollHeight;
    // The last thing in the viewport is never eased: the room under the thread's end, or the rows' own box.
    const last = (content.nextElementSibling ?? content).getBoundingClientRect().bottom;
    const end = last - viewport.getBoundingClientRect().top + viewport.scrollTop + (Number.parseFloat(getComputedStyle(viewport).paddingBottom) || 0);
    return Math.max(viewport.clientHeight, Math.round(end));
  };

  const offsetOf = (el: Element) => units.find((unit) => unit.drawnX !== 0 && unit.el.contains(el))?.drawnX ?? 0;

  const held = () => {
    if (hasSelfMoves(root)) moved(false);
    else land();
  };

  const scrolled = () => {
    if (!seeded) {
      land();
      return;
    }
    // Rows that shrank, or a view that grew, shorten the range, and code that reads the layout before the frame has the
    // browser clamp scrollTop to it at once. That scroll event comes before the frame's resize callback. It is part of
    // the rows' move, which the callback measures whole, so the tops stay as they were painted.
    const now = shapeNow();
    if (now.view === shape.view && Math.abs(now.rows - shape.rows) <= 0.5) {
      const by = viewport.scrollTop - scrollAt;
      scrollAt = viewport.scrollTop;
      for (const unit of units) unit.top -= by;
    }
  };

  const onHide = () => {
    if (document.hidden && seeded) land();
  };
  document.addEventListener("visibilitychange", onHide);
  const offRemainder = onSelfRemainder(() => {
    if (seeded && units.some((unit) => !atRest(unit.glide))) render(steppedAt);
  });

  return {
    get easing() {
      return seeded;
    },
    lift,
    scrollHeight,
    offsetOf,
    moved,
    held,
    land,
    rest,
    scrolled,
    dispose() {
      document.removeEventListener("visibilitychange", onHide);
      offRemainder();
      rest();
    },
  };
}
