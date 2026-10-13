/**
 * The swarm drawn off the page's main thread. The page hands over its canvas
 * (transferControlToOffscreen) and this worker draws every frame on its own
 * frame clock, so a busy page (a streaming reply, a long render) no longer
 * interrupts the motion. If this worker has no frame clock or no WebGL2 it
 * says so and the page draws instead.
 */
import { CONTEXT_ATTRIBUTES, createSwarmLoop, type FromSwarmWorker, type SwarmLoop, type ToSwarmWorker } from "./swarmLoop";

type WorkerScope = {
  onmessage: ((event: MessageEvent<ToSwarmWorker>) => void) | null;
  postMessage(message: FromSwarmWorker): void;
  requestAnimationFrame?: (cb: (now: number) => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
};

const scope = self as unknown as WorkerScope;
let gl: WebGL2RenderingContext | null = null;
let loop: SwarmLoop | null = null;

const post = (message: FromSwarmWorker) => scope.postMessage(message);

function release() {
  loop?.dispose();
  loop = null;
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  gl = null;
}

scope.onmessage = (event) => {
  const message = event.data;
  switch (message.type) {
    case "init": {
      const raf = scope.requestAnimationFrame;
      const caf = scope.cancelAnimationFrame;
      gl = typeof raf === "function" && typeof caf === "function"
        ? (message.canvas.getContext("webgl2", CONTEXT_ATTRIBUTES) as WebGL2RenderingContext | null)
        : null;
      if (!gl || !raf || !caf) {
        release();
        post({ type: "unsupported" });
        return;
      }
      loop = createSwarmLoop(
        gl,
        message.theme,
        { request: (cb) => raf.call(scope, cb), cancel: (h) => caf.call(scope, h), now: () => performance.now() },
        { onIdle: () => post({ type: "idle" }), onBroken: () => post({ type: "broken" }) },
      );
      if (!loop) {
        release();
        post({ type: "broken" });
        return;
      }
      loop.resize(message.layout);
      return;
    }
    case "retarget":
      loop?.retarget(message.count);
      return;
    case "resize":
      loop?.resize(message.layout);
      return;
    case "theme":
      loop?.setTheme(message.theme);
      return;
    case "dispose":
      release();
      return;
  }
};
