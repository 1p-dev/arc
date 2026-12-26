import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasSelfMoves, writeOwnHeight } from "@/lib/self-moving-height";
import { createRowGlide, type RowGlide } from "./row-glide";

/** jsdom lays nothing out: the reply's blocks and its footer stand one under the other, each 40 px tall unless said. */
const TALL = 40;
const rect = (top: number, height: number) =>
  ({ x: 0, y: top, left: 0, top, width: 700, height, right: 700, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

function reply(...words: string[]) {
  const viewport = document.createElement("div");
  viewport.innerHTML =
    '<div><div data-message-id="r"><div data-glide-body><div data-chat-text-part="reply"><div class="prose"></div></div></div><div data-progress-slot></div></div></div>';
  document.body.append(viewport);
  const content = viewport.firstElementChild as HTMLElement;
  const row = content.firstElementChild as HTMLElement;
  const prose = viewport.querySelector<HTMLElement>(".prose")!;
  const footer = viewport.querySelector<HTMLElement>("[data-progress-slot]")!;
  const block = (text: string) => Object.assign(document.createElement("p"), { textContent: text });
  const layOut = (heights: number[] = [], scrollTop = 0) => {
    let top = -scrollTop;
    [...prose.children, footer].forEach((piece, i) => {
      const box = rect(top, heights[i] ?? TALL);
      piece.getBoundingClientRect = () => box;
      top += box.height;
    });
    const rows = rect(-scrollTop, top + scrollTop);
    row.getBoundingClientRect = () => rows;
    content.getBoundingClientRect = () => rows;
    viewport.scrollTop = scrollTop;
  };
  viewport.getBoundingClientRect = () => rect(0, 600);
  prose.append(...words.map(block));
  layOut();
  return { viewport, content, prose, footer, block, layOut };
}

let glide: RowGlide | null = null;
beforeEach(() => void Object.defineProperty(document, "hidden", { configurable: true, get: () => false }));
afterEach(() => {
  glide?.dispose();
  glide = null;
  document.body.innerHTML = "";
  delete (document as { hidden?: boolean }).hidden;
});

describe("createRowGlide", () => {
  it("never hides words already on screen when a part comes in above them", () => {
    const { viewport, content, prose, block, layOut } = reply("first", "second");
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    const second = prose.children[1] as HTMLElement;
    prose.insertBefore(block("between"), second);
    layOut();
    glide.moved(true);
    expect(second.style.opacity).toBe("");
  });

  it("eases the rows above something that shrank, though the browser's clamp comes as a scroll first", () => {
    const { viewport, content, prose, footer, layOut } = reply("above", "card");
    layOut([40, 120, 40], 80);
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    // The card turns into a line, and the range, 80 px shorter, takes scrollTop with it.
    layOut([40, 40, 40], 0);
    glide.lift();
    glide.scrolled();
    glide.moved(true);
    expect((prose.children[0] as HTMLElement).style.transform).toBe("translateY(-80px)");
    expect(footer.style.transform).toBe("");
  });

  it("eases the rows as one when a row they had left behind comes back from above the view", () => {
    const viewport = document.createElement("div");
    viewport.innerHTML = "<div><p>far up</p><p>above</p><p>below</p></div>";
    document.body.append(viewport);
    const content = viewport.firstElementChild as HTMLElement;
    const rows = [...content.children] as HTMLElement[];
    viewport.getBoundingClientRect = () => rect(0, 100);
    const place = (...tops: number[]) => rows.forEach((row, i) => (row.getBoundingClientRect = () => rect(tops[i], TALL)));
    // Seen, then a screen and more above the view, then back within it as something under the rows goes.
    place(-80, 0, 50);
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    place(-280, -80, 20);
    glide.moved(true);
    place(-130, 70, 170);
    glide.moved(true);
    // The row that came back is still out of sight, so it is not drawn; the two under it move together.
    expect(rows[0].style.transform).toBe("");
    expect(rows[1].style.transform).toMatch(/^translateY\(-\d+px\)$/);
    expect(rows[2].style.transform).toBe(rows[1].style.transform);
  });

  it("brings the footer up with a reply's first words, so the rows above need not jump clear of it", () => {
    const viewport = document.createElement("div");
    viewport.innerHTML = '<div><div data-message-id="q">question</div><div data-message-id="r"><i>working</i></div></div>';
    document.body.append(viewport);
    const content = viewport.firstElementChild as HTMLElement;
    const [question, row] = [...content.children] as HTMLElement[];
    const place = (el: Element, top: number, height: number) => (el.getBoundingClientRect = () => rect(top, height));
    place(viewport, 0, 400);
    place(question, 300, 40);
    place(row, 360, 40);
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    row.innerHTML = '<b>Mai</b><div data-glide-body><div data-chat-text-part="reply"><div class="prose"><p>words</p></div></div></div><div data-progress-slot></div>';
    const [name, , footer] = [...row.children] as HTMLElement[];
    place(question, 190, 40);
    place(row, 250, 150);
    place(name, 250, 40);
    place(row.querySelector("p")!, 300, 30);
    place(footer, 370, 30);
    glide.moved(true);
    expect(question.style.transform).toBe("translateY(110px)");
    expect(name.style.transform).toBe("translateY(110px)");
    expect(footer.style.transform).toBe("translateY(110px)");
    expect(row.querySelector("p")!.style.opacity).toBe("0");
  });

  it("leaves the text above alone when a list goes from the middle of a reply and its next call ends it", () => {
    const { viewport, content, prose, footer, block, layOut } = reply("text", "list", "more");
    layOut([40, 200, 40, 40]);
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    const [text, , more] = [...prose.children] as HTMLElement[];
    const list = block("the list again");
    prose.children[1].remove();
    prose.append(list);
    layOut([40, 40, 200, 40]);
    glide.moved(true);
    expect(text.style.transform).toBe("");
    // The new list comes in once its room is there; what stood under the old one eases up to its place.
    expect(list.style.opacity).toBe("0");
    expect(more.style.transform).toBe("translateY(200px)");
    expect(footer.style.transform).toBe("");
  });

  it("does not bring in anew what React drew again in its place", () => {
    const { viewport, content, prose, block, layOut } = reply("first", "second");
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    const again = block("second");
    prose.children[1].replaceWith(again);
    layOut();
    glide.moved(true);
    expect(again.style.opacity).toBe("");
  });

  it("tells the thread's range and a row's place while rows are drawn away from theirs", () => {
    const { viewport, content, prose, footer, layOut } = reply("text", "more");
    const row = content.firstElementChild!;
    // The browser counts a piece drawn below the end into the range.
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => 9_999 });
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    expect(glide.scrollHeight()).toBe(9_999);
    layOut([40, 40, 40], 60);
    glide.moved(true);
    expect((prose.children[0] as HTMLElement).style.transform).toBe("translateY(60px)");
    expect(glide.offsetOf(prose.children[0])).toBe(60);
    // The reply's own box is not eased, only its parts are.
    expect(glide.offsetOf(row)).toBe(0);
    expect(footer.style.transform).toBe("translateY(60px)");
    expect(glide.scrollHeight()).toBe(120);
  });

  it("brings rows down into view together, though they start out of sight above it", () => {
    const viewport = document.createElement("div");
    viewport.innerHTML = "<div><p>short</p><p>long</p><p>card</p></div>";
    document.body.append(viewport);
    const content = viewport.firstElementChild as HTMLElement;
    const rows = [...content.children] as HTMLElement[];
    viewport.getBoundingClientRect = () => rect(0, 600);
    const place = (...boxes: [number, number][]) => rows.forEach((row, i) => (row.getBoundingClientRect = () => rect(...boxes[i])));
    place([-200, 60], [-124, 300], [192, 400]);
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    // The card shrinks by 300 px with the thread at its end. Put in its place at once, the short row would lie over the long one.
    place([100, 60], [176, 300], [492, 100]);
    glide.moved(true);
    expect(rows.map((row) => row.style.transform)).toEqual(["translateY(-300px)", "translateY(-300px)", "translateY(-300px)"]);
  });

  it("does not ease a scroll", () => {
    const { viewport, content, prose, layOut } = reply("above", "below");
    layOut([], 80);
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    layOut([], 20);
    glide.scrolled();
    glide.moved(true);
    expect((prose.children[0] as HTMLElement).style.transform).toBe("");
  });

  it("brings a new last block in unseen", () => {
    const { viewport, content, prose, block, layOut } = reply("first", "second");
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    const third = block("third");
    prose.append(third);
    layOut();
    glide.moved(true);
    expect(third.style.opacity).toBe("0");
  });

  // Last: the pace is kept for the page, so moves are placed at once for whatever comes after this.
  it("puts everything in its place when the device can't keep up, new words shown", () => {
    const calls: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (call: FrameRequestCallback) => calls.push(call));
    vi.stubGlobal("cancelAnimationFrame", () => void calls.splice(0));
    const { viewport, content, prose, block, layOut } = reply("first", "second");
    glide = createRowGlide(viewport, content, viewport);
    glide.land();
    const third = block("third");
    prose.append(third);
    layOut([40, 40, 40, 40], 40);
    glide.moved(true);
    expect(third.style.opacity).toBe("0");
    let now = performance.now();
    for (let i = 0; i < 3; i += 1) calls.shift()?.((now += 60));
    // In the frame that is one too many, the reply's room has already closed by a step.
    const room = viewport.appendChild(document.createElement("div"));
    Object.defineProperty(room, "offsetHeight", { configurable: true, get: () => Number.parseFloat(room.style.height) || 0 });
    writeOwnHeight(room, "20px", true);
    calls.shift()?.((now += 60));
    // The thread's resize callback still has to tell that step from what else grew.
    expect(hasSelfMoves(viewport)).toBe(true);
    const drawn = () => ([...prose.children] as HTMLElement[]).map((piece) => piece.style.transform + piece.style.opacity);
    expect(drawn()).toEqual(["", "", ""]);
    layOut([40, 40, 40, 40], 80);
    glide.moved(true);
    expect(drawn()).toEqual(["", "", ""]);
    vi.unstubAllGlobals();
  });
});
