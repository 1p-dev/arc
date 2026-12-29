/**
 * A box that opens or closes by its own animated height (`useHeightReveal`, `AnimatedCollapse`, the queue panel). The
 * chat thread eases every row that moves (components/assistant-ui/thread/row-glide.ts); what such a box moves is smooth
 * already, and easing it again would let the rows trail behind the box and lie over it. The box says how much its
 * height changed, and the thread leaves that part of the move alone.
 *
 * Lives in `lib/` because the card components may import nothing from the app but `lib/`.
 */

export type SelfMove = {
  readonly el: Element;
  readonly px: number;
  /** The box kept its top where it was on screen (lib/keep-in-place.ts), so only what stands below it moved. */
  readonly held: boolean;
};

type SelfRemainder = {
  readonly rem: number;
  readonly held: boolean;
};

let moves: SelfMove[] = [];
let clearing = false;
const remainders = new Map<Element, SelfRemainder>();
const remainderListeners = new Set<() => void>();

function notifyRemainders(): void {
  for (const listener of remainderListeners) listener();
}

/** A box outside any thread has nobody to take its note, and one older than the frame it was made in is wrong. */
function clearSoon(): void {
  if (clearing) return;
  clearing = true;
  requestAnimationFrame(() => {
    const old = new Set(moves);
    requestAnimationFrame(() => {
      clearing = false;
      // A box that is still moving may have made this frame's note already.
      moves = moves.filter((move) => !old.has(move));
      if (moves.length > 0) clearSoon();
    });
  });
}

/**
 * Sets the box's height for this frame and notes the change. `held`: its top is kept where it is on screen.
 * `exact`: the unrounded target height of a smooth curve, so a simultaneous row glide can absorb the whole-pixel
 * rounding difference instead of stepping back by a pixel when the box snaps its last pixel before the rows do.
 */
export function writeOwnHeight(el: HTMLElement, height: string, held = false, exact?: number): void {
  const before = el.offsetHeight;
  el.style.height = height;
  const after = el.offsetHeight;
  const px = after - before;
  let remChanged = false;
  if (exact !== undefined) {
    const rem = after - exact;
    const prev = remainders.get(el);
    if (Math.abs(rem) < 1e-6) {
      remChanged = remainders.delete(el);
    } else if (!prev || Math.abs(prev.rem - rem) > 1e-6 || prev.held !== held) {
      remainders.set(el, { rem, held });
      remChanged = true;
    }
  }
  if (px !== 0) {
    moves.push({ el, px, held });
    clearSoon();
  } else if (remChanged) {
    notifyRemainders();
  }
}

/** Drops any recorded sub-pixel rounding remainder for `el` once its move ends or stops. */
export function clearOwnRemainder(el: Element): void {
  if (remainders.delete(el)) notifyRemainders();
}

/**
 * Sub-pixel rounding difference of boxes currently moving inside `root` (`actual - exact`), signed the same way as
 * `selfMoved`: adding it to a gliding row's offset before device-pixel rounding keeps the visible move on one curve.
 */
export function selfRemainder(root: Element, el: Element, pinned: boolean): number {
  if (remainders.size === 0) return 0;
  let rem = 0;
  for (const [box, entry] of remainders) {
    if (!box.isConnected) {
      remainders.delete(box);
      continue;
    }
    if (!root.contains(box)) continue;
    const below = el === box || (el.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const lifts = pinned && !entry.held;
    if (lifts && below) rem += entry.rem;
    if (!lifts && !below) rem -= entry.rem;
  }
  return rem;
}

/** Calls `listener` when a box's rounding remainder updates without changing its integer height, or clears. */
export function onSelfRemainder(listener: () => void): () => void {
  remainderListeners.add(listener);
  return () => {
    remainderListeners.delete(listener);
  };
}

const inside = (root: Element) => moves.filter((move) => root.contains(move.el));

export const hasSelfMoves = (root: Element): boolean => inside(root).length > 0;

/** How much taller the noted changes made `root`. */
export const ownGrowth = (root: Element): number => inside(root).reduce((sum, move) => sum + move.px, 0);

/** The changes noted inside `root` since the last call. */
export function takeSelfMoves(root: Element): SelfMove[] {
  const taken = inside(root);
  if (taken.length > 0) moves = moves.filter((move) => !taken.includes(move));
  return taken;
}

/**
 * How far up the noted changes moved `el`. In a thread held at its end (`pinned`) a box that grows in or below `el`
 * lifts it. In one that does not fill its view, or round a box that held its place, a box that grows above `el` pushes
 * it down.
 */
export function selfMoved(taken: readonly SelfMove[], el: Element, pinned: boolean): number {
  let px = 0;
  for (const move of taken) {
    const below = el === move.el || (el.compareDocumentPosition(move.el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const lifts = pinned && !move.held;
    if (lifts && below) px += move.px;
    if (!lifts && !below) px -= move.px;
  }
  return px;
}
