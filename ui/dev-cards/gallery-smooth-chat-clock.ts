/**
 * A fixed clock for the smooth chat's test page (gallery-smooth-chat.tsx): each frame the browser paints is one 60th of
 * a second to the page, however long it took, so the same conversation gives the same answer on any machine. Imported
 * before anything that reads the time. Animations the browser runs by itself (CSS and Web Animations) keep real time.
 *
 * `hold()` stops time and `step(n)` lets `n` frames pass, so a script can photograph consecutive frames. `onPaint` runs
 * last in each frame, after every resize callback of the page: what it measures is what is painted.
 */

const FRAME_MS = 1000 / 60;

export type FrameClock = {
  hold(): void;
  run(): void;
  /** `ms`: how long each of these frames takes to the page, for a device that is late. */
  step(frames: number, ms?: number): Promise<void>;
  onPaint(paint: () => void): void;
  readonly frame: number;
};

type Timer = { at: number; every: number | null; call: () => void };

function install(): FrameClock {
  const nativeFrame = window.requestAnimationFrame.bind(window);
  const startedAt = Date.now();
  let now = 0;
  let frame = 0;
  let running = true;
  let owed = 0;
  let frameMs = FRAME_MS;
  let nextId = 1;
  let stepped: (() => void) | null = null;
  let frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, Timer>();
  const painters: Array<() => void> = [];

  performance.now = () => now;
  Date.now = () => Math.round(startedAt + now);
  window.requestAnimationFrame = (call) => {
    frames.set((nextId += 1), call);
    return nextId;
  };
  window.cancelAnimationFrame = (id) => void frames.delete(id);
  const addTimer = (every: boolean) => (handler: TimerHandler, ms = 0, ...args: unknown[]) => {
    const wait = Math.max(0, Number(ms) || 0);
    const call = () => (handler as (...given: unknown[]) => void)(...args);
    timers.set((nextId += 1), { at: now + wait, every: every ? Math.max(1, wait) : null, call });
    return nextId;
  };
  const dropTimer = (id?: number) => void timers.delete(id as number);
  Object.assign(window, { setTimeout: addTimer(false), setInterval: addTimer(true), clearTimeout: dropTimer, clearInterval: dropTimer });

  const guarded = (call: () => void) => {
    try {
      call();
    } catch (error) {
      reportError(error);
    }
  };

  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;visibility:hidden";

  const beat = () => {
    nativeFrame(beat);
    if (!running && owed === 0) return;
    now += frameMs;
    frame += 1;
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at > now || !timers.has(id)) continue;
      if (timer.every === null) timers.delete(id);
      else timer.at = now + timer.every;
      guarded(timer.call);
    }
    const due = frames;
    frames = new Map();
    for (const call of due.values()) guarded(() => call(now));
    if (!probe.isConnected && document.body) document.body.append(probe);
    // Resize callbacks run in the order their observers were made, so one made now is the last of this frame.
    const last = new ResizeObserver(() => {
      last.disconnect();
      for (const paint of painters) guarded(paint);
      if (owed > 0) owed -= 1;
      if (owed === 0 && stepped) {
        const done = stepped;
        stepped = null;
        done();
      }
    });
    last.observe(probe);
  };
  nativeFrame(beat);

  return {
    hold: () => void (running = false),
    run: () => {
      frameMs = FRAME_MS;
      running = true;
    },
    step: (count, ms = FRAME_MS) =>
      new Promise((resolve) => {
        running = false;
        frameMs = ms;
        owed = count;
        stepped = resolve;
      }),
    onPaint: (paint) => void painters.push(paint),
    get frame() {
      return frame;
    },
  };
}

/** `clock=real` leaves the time alone, for frame times on a real phone. */
export const frameClock: FrameClock | null = new URLSearchParams(window.location.search).get("clock") === "real" ? null : install();
