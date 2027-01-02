/**
 * Which items are in a window of their own, as this browser alone knows it. Nothing is stored and the runtime is not
 * told: the window holds a browser lock while it shows the item, which the browser frees when the window closes,
 * crashes or reloads, so no chat can go on saying "in its own window" with no window there. Another browser or device
 * finds no lock and draws the item in the chat.
 *
 * A window holds two locks. `OWN`, the chat and the item, keeps a second window of it out. `SHOWN` names the call a
 * list was moved from as well, so a chat page opened later knows where its line stands; the chat pages wait on that
 * one to learn that the window has gone, and so never stand in the way of a window that claims `OWN` as it reloads.
 */
const OWN = "player-one:item-window:";
const SHOWN = "player-one:item-window-shown:";
const CHANNEL = "player-one:item-windows";

/** How long a reload may leave an item without its window. */
export const RELOAD_MS = 1000;
/** How long a window may take to start, or to load again, before the item is back in the chat. */
const START_MS = 60_000;

export type ShownWindow = { key: string; from?: string };
type WindowAt = ShownWindow & { chat: string };

/**
 * `opened`: a window shows the item. `come-back`: the item is back in the chat, and its window closes. `beside`: the
 * item's window has put it in a tab. `typed`: what is kept of the typing in a card, from its window. `ask`: a chat page
 * found the window and wants that too. `refused`: the item was called back while an answer in its window was being sent,
 * and the answer was refused, in words for the person.
 */
export type ItemWindowMessage = { chat: string; key: string } & (
  | { type: "opened" | "come-back" | "beside" | "ask" }
  | { type: "typed"; kept: unknown }
  | { type: "refused"; words: string; vaultAgain?: { round: number; revision: number; names: string[] } }
);

const MESSAGE_TYPES: ReadonlySet<unknown> = new Set(["opened", "come-back", "beside", "ask", "typed", "refused"]);

/** Whether this browser can say that an item is in a window. Locks need a secure page. */
export function itemWindowsWork(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.locks?.request === "function" && typeof BroadcastChannel === "function";
}

export function sendItemWindowMessage(message: ItemWindowMessage): void {
  if (typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(message);
  channel.close();
}

export function onItemWindowMessage(chat: string, listener: (message: ItemWindowMessage) => void): () => void {
  if (typeof BroadcastChannel !== "function") return () => undefined;
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data }: MessageEvent<Partial<ItemWindowMessage> | null>) => {
    if (data?.chat === chat && typeof data.key === "string" && MESSAGE_TYPES.has(data.type)) listener(data as ItemWindowMessage);
  };
  return () => channel.close();
}

const shownName = ({ chat, key, from }: WindowAt) => SHOWN + JSON.stringify(from === undefined ? [chat, key] : [chat, key, from]);

/**
 * In the item's window: holds the item until `until` aborts. False when another window has it, after the moment that a
 * reload of this one may need.
 */
export function holdItemWindow(at: WindowAt, until: AbortSignal): Promise<boolean> {
  const { locks } = navigator;
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), RELOAD_MS);
  until.addEventListener("abort", () => wait.abort(), { once: true });
  return new Promise((resolve) => {
    const shown = async () => {
      if (until.aborted) return;
      sendItemWindowMessage({ type: "opened", chat: at.chat, key: at.key });
      resolve(true);
      await new Promise<void>((left) => until.addEventListener("abort", () => left(), { once: true }));
    };
    locks
      .request(OWN + JSON.stringify([at.chat, at.key]), { signal: wait.signal }, async () => {
        clearTimeout(timer);
        await locks.request(shownName(at), { signal: until }, shown);
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        resolve(false);
      });
  });
}

/** The windows of this chat's items that are open now. A chat page waiting on one asks for it shared, a window never. */
async function heldWindows(chat: string): Promise<ShownWindow[]> {
  const { held = [] } = await navigator.locks.query();
  return held.flatMap(({ name, mode }) => {
    if (mode !== "exclusive" || !name?.startsWith(SHOWN)) return [];
    try {
      const [ofChat, key, from] = JSON.parse(name.slice(SHOWN.length)) as string[];
      return ofChat === chat ? [from === undefined ? { key } : { key, from }] : [];
    } catch {
      return [];
    }
  });
}

export type ItemWindowWatch = {
  /** The person opened this window for the item: it counts from now on, before its page has started. */
  opened: (shown: ShownWindow, opened: Window) => void;
  /** The item is back in the chat at once, whatever its window does. */
  bringBack: (key: string) => void;
  stop: () => void;
};

/**
 * On a chat page: tells `onChange` which of the chat's items are in a window, now and as windows open and go, and
 * `onTyped` what is typed into one there, for as long as it is there.
 */
export function watchItemWindows(
  chat: string,
  onChange: (windows: ReadonlyMap<string, ShownWindow>) => void,
  onTyped: (key: string, kept: unknown) => void = () => undefined,
): ItemWindowWatch {
  const stopped = new AbortController();
  const starting = new Map<string, { shown: ShownWindow; opened: Window }>();
  const open = new Map<string, ShownWindow>();
  const leaving = new Set<string>();
  /** The windows this page opened. Only through one can it tell a window that is loading again from one that has gone. */
  const handles = new Map<string, Window>();
  const isStopped = () => stopped.signal.aborted;
  const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

  const publish = () => {
    if (isStopped()) return;
    const windows = new Map<string, ShownWindow>();
    for (const [key, { shown }] of starting) windows.set(key, shown);
    for (const [key, shown] of open) if (!leaving.has(key)) windows.set(key, shown);
    onChange(windows);
  };

  const look = async () => {
    const found = await heldWindows(chat).catch(() => []);
    if (isStopped()) return;
    for (const shown of found) {
      starting.delete(shown.key);
      if (open.has(shown.key)) continue;
      open.set(shown.key, shown);
      sendItemWindowMessage({ type: "ask", chat, key: shown.key });
      void follow(shown);
    }
    publish();
  };

  /** Until the window has gone, and has not come back within a reload's moment. */
  const follow = async (first: ShownWindow) => {
    const { key } = first;
    let shown: ShownWindow | undefined = first;
    while (shown) {
      try {
        await navigator.locks.request(shownName({ chat, ...shown }), { mode: "shared", signal: stopped.signal }, () => undefined);
      } catch {
        return;
      }
      // Brought back, before the lock was freed or after it: the item is in the chat already, and a window found now is a
      // new one.
      if (leaving.has(key)) break;
      await pause(RELOAD_MS);
      if (isStopped()) return;
      if (leaving.has(key)) break;
      shown = (await heldWindows(chat).catch(() => [])).find((held) => held.key === key);
      if (shown) open.set(key, shown);
    }
    open.delete(key);
    const opened = handles.get(key);
    if (!leaving.delete(key) && opened && !opened.closed) awaitStart(first, opened);
    await look();
  };

  /** Counts the window as open until its page holds the item, or it has closed, or it has taken too long. */
  const awaitStart = (shown: ShownWindow, opened: Window) => {
    const { key } = shown;
    const start = { shown, opened };
    starting.set(key, start);
    void (async () => {
      for (let waited = 0; waited < START_MS && !opened.closed; waited += RELOAD_MS) {
        await pause(RELOAD_MS);
        if (isStopped() || starting.get(key) !== start) return;
      }
      starting.delete(key);
      await look();
    })();
  };

  /** The window is closing: its item is where it was put, without the moment a reload is given. */
  const comeBack = (key: string) => {
    starting.delete(key);
    if (open.has(key)) leaving.add(key);
    publish();
  };

  const offMessages = onItemWindowMessage(chat, (message) => {
    const { type, key } = message;
    if (type === "opened") void look();
    else if (type === "come-back" || type === "beside") comeBack(key);
    // Once the item is back, what is typed here is the newer.
    else if (type === "typed" && (starting.has(key) || (open.has(key) && !leaving.has(key)))) onTyped(key, message.kept);
  });
  void look();

  return {
    opened: (shown, opened) => {
      leaving.delete(shown.key);
      handles.set(shown.key, opened);
      awaitStart(shown, opened);
      publish();
    },
    bringBack: (key) => {
      // A window whose page has started closes itself, once an answer in it has been sent.
      starting.get(key)?.opened.close();
      comeBack(key);
      sendItemWindowMessage({ type: "come-back", chat, key });
    },
    stop: () => {
      stopped.abort();
      offMessages();
    },
  };
}
