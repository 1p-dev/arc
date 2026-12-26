/**
 * What the smooth chat's test page (gallery-smooth-chat.tsx) measures in every frame, as it is painted: where a followed
 * line stands, the gap under the text of each reply, the text box, and whether a queued message is anywhere to be seen.
 * It reads the page as main drew it before the glide too, so the same script can measure "today".
 */

export type Sample = {
  frame: number;
  at: number;
  /** The top of the followed element, or null once it is gone. */
  line: number | null;
  /** Any of it is below the view's top. Out of sight above it, rows are not drawn away from their places. */
  inView: boolean;
  /** The row above the card that is waiting for an answer, and the line under the reply below it. */
  above: number | null;
  below: number | null;
  /** The text box's bottom edge. */
  box: number | null;
  /** The button under the pointer. */
  button: number | null;
  /** For each reply with text on screen: the room between the last part that shows and the line under the reply. */
  gaps: Record<string, number>;
  /** Parts of a reply that show and are cut: clipped, or past the end of the view. */
  cut: number;
  /** How far two parts of the chat that show lie over each other. */
  overlap: number;
  /** The largest step since the last frame of the four highest parts in view, those that have just come in left out. */
  edge: number;
  /** The queued message's words are on screen, in the queue or in the chat. */
  queued: boolean;
  /** Pieces of the thread drawn away from their place. */
  moving: number;
  /** What the newest reply and the thread hold now, so a script can tell the frame in which something arrives. */
  held: { words: number; items: number; cards: number; rows: number; reply: string; height: number };
};

const viewportOf = () => document.querySelector("[data-thread-spacer]")?.parentElement ?? null;
/** A line a person reads in the row. The row's own box moves at once where its parts are drawn apart. */
const lineIn = (row: Element | undefined): Element | null => (row ? ([...row.querySelectorAll(".prose p, .prose li")].pop() ?? row) : null);
const rowsOf = (viewport: Element) => [...viewport.querySelectorAll<HTMLElement>("[data-message-id]")].filter((row) => row.offsetHeight > 0);

function opacityOf(element: Element, until: Element): number {
  let opacity = 1;
  for (let at: Element | null = element; at && at !== until; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
  return opacity;
}

/** The parts of a reply's body, a block of words each. */
function partsOf(body: Element): Element[] {
  // The empty room under a running reply is not a part of it.
  return [...body.children].filter((child) => !child.hasAttribute("data-glide-room")).flatMap((child) => {
    const prose = child.matches(".prose") ? child : child.querySelector(".prose");
    return prose ? [...prose.children] : [child];
  });
}

export type Sampler = {
  samples: Sample[];
  /** Follows a line of the lowest row now on screen: its last, or its first. */
  follow(line?: "first" | "last"): void;
  /** Follows the button the pointer rests on. */
  followButton(): void;
  paint(frame: number): void;
};

export function createSampler(queuedWords: string, fault: string | null): Sampler {
  const samples: Sample[] = [];
  let followed: Element | null = null;
  let button: Element | null = null;
  let above: Element | null = null;
  let below: Element | null = null;
  let lastTops = new Map<Element, number>();
  const topOf = (el: Element | null) => (el?.isConnected ? el.getBoundingClientRect().top : null);
  const cutAway = fault === "cut" ? createCutFault() : null;

  return {
    samples,
    follow(line = "last") {
      const viewport = viewportOf();
      const lowest = viewport ? rowsOf(viewport).pop() : undefined;
      followed = line === "first" ? (lowest?.querySelector(".prose p") ?? null) : lineIn(lowest);
      const card = viewport?.querySelector("[data-exec-approval-state='requested']");
      const side = (el: Element, where: number) => Boolean(card && !el.contains(card) && card.compareDocumentPosition(el) & where);
      above = viewport ? lineIn(rowsOf(viewport).filter((row) => side(row, Node.DOCUMENT_POSITION_PRECEDING)).pop()) : null;
      below = viewport ? ([...viewport.querySelectorAll("[data-progress-slot]")].find((slot) => side(slot, Node.DOCUMENT_POSITION_FOLLOWING)) ?? null) : null;
    },
    followButton() {
      button = [...document.querySelectorAll("button:hover")].pop() ?? null;
    },
    paint(frame) {
      const viewport = viewportOf();
      if (!viewport) return;
      cutAway?.(viewport);
      const view = viewport.getBoundingClientRect();
      const gaps: Record<string, number> = {};
      let cut = 0;
      for (const row of rowsOf(viewport)) {
        const footer = row.querySelector("[data-progress-slot]");
        const body = footer?.previousElementSibling;
        if (!footer || !body?.querySelector(".prose")) continue;
        const shown = partsOf(body).filter((part) => part.getBoundingClientRect().height > 0 && opacityOf(part, viewport) > 0.02);
        if (shown.length === 0) continue;
        const end = Math.max(...shown.map((part) => part.getBoundingClientRect().bottom));
        if (end < view.top) continue;
        gaps[row.dataset.messageId ?? "?"] = footer.getBoundingClientRect().top - end;
        if (getComputedStyle(body).clipPath !== "none" || shown.some((part) => getComputedStyle(part).clipPath !== "none")) cut += 1;
        if (end > view.bottom + 0.5) cut += 1;
      }
      const visible = [...viewport.querySelectorAll(".prose > *, [data-progress-slot], [data-exec-approval-state]")]
        .map((el) => ({ el, rect: el.getBoundingClientRect() }))
        .filter(({ el, rect }) => rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom && opacityOf(el, viewport) > 0.02);
      const overlap = visible.reduce((most, { rect }, i) => (i === 0 ? 0 : Math.max(most, visible[i - 1].rect.bottom - rect.top)), 0);
      const edge = visible.slice(0, 4).reduce((most, { el, rect }) => Math.max(most, Math.abs(rect.top - (lastTops.get(el) ?? rect.top))), 0);
      lastTops = new Map(visible.map(({ el, rect }) => [el, rect.top]));
      const words = queuedWords.slice(0, 40);
      const composer = document.querySelector("[data-thread-composer-area]");
      const seen = (root: Element | null) =>
        [...(root?.querySelectorAll("p, span, div") ?? [])].some((el) => el.children.length === 0 && el.textContent?.includes(words) && opacityOf(el, document.body) > 0.02 && el.getBoundingClientRect().height > 0);
      const rows = rowsOf(viewport);
      const lastRow = rows[rows.length - 1];
      const newest = [...viewport.querySelectorAll<HTMLElement>("[data-message-id] .prose")].pop();
      samples.push({
        frame,
        at: performance.now(),
        line: topOf(followed),
        inView: followed?.isConnected === true && followed.getBoundingClientRect().bottom > view.top,
        above: topOf(above),
        below: topOf(below),
        box: document.querySelector("[data-thread-composer-area] textarea")?.getBoundingClientRect().bottom ?? null,
        button: topOf(button),
        gaps,
        cut,
        overlap,
        edge,
        queued: seen(viewport) || seen(composer),
        // The progress line's own words rest at `translateY(0)`; only what is away from its place counts.
        moving: [...viewport.querySelectorAll<HTMLElement>("[style*='translateY']")].filter((el) => !el.closest("[data-testid='progress-line'], .progress-line")).length,
        held: {
          words: newest?.offsetHeight ?? 0,
          items: newest?.querySelectorAll("li").length ?? 0,
          cards: viewport.querySelectorAll("[data-exec-approval-state]").length,
          rows: rows.length,
          // Starting, written or done: a reply's row takes its full shape with its first words.
          reply: lastRow?.querySelector("[data-progress-slot]") ? (lastRow.querySelector(".prose") ? "words" : "starting") : "none",
          height: lastRow?.offsetHeight ?? 0,
        },
      });
    },
  };
}

/**
 * The fault the proposal's drawing had, put on purpose (`fault=cut`): a new line slides out from behind the line under
 * the reply. The measure of the gap must fail on it.
 */
function createCutFault(): (viewport: Element) => void {
  let height = 0;
  let below = 0;
  return (viewport) => {
    const footer = [...viewport.querySelectorAll("[data-progress-slot]")].pop();
    const body = footer?.previousElementSibling as HTMLElement | null | undefined;
    const words = body?.querySelector<HTMLElement>(".prose");
    if (!body || !words) return;
    below = below * 0.75 + Math.max(0, height === 0 ? 0 : words.offsetHeight - height);
    height = words.offsetHeight;
    const by = below < 0.5 ? 0 : below;
    words.style.transform = by ? `translateY(${by}px)` : "";
    body.style.clipPath = by ? "inset(-8px -80px 0 -80px)" : "";
  };
}
