import { createAppCredentialStore, type AppCredentialStore } from "./app-credential.js";
import type { AppServeDeps } from "./app-serve.js";
import { tryServeAppInstance } from "./app-serve.js";
import { resolveAppDir, type AppRoots } from "./folders.js";
import type { AppRef } from "./types.js";

export const FAKE_SDK = "/* the shipped SDK */";
/** What the harness serves for each shipped component file (`app-ui-assets.ts`). */
export const FAKE_UI_FILES: Record<string, string> = {
  "org-chart.js": "/* the shipped org chart */",
  "org-chart.css": "/* the shipped org chart styles */",
  "chat-thread.js": "/* the shipped chat thread */",
  "chat-thread.css": "/* the shipped chat thread styles */",
  "inter-latin.woff2": "wOF2-fake-inter-font",
};

export type Served = { status: number; headers: Record<string, string | number>; body: Buffer | undefined };

/** A file route for app instances over temporary roots, with its own credential store and a clock the test moves. */
export function appServeHarness(roots: AppRoots, overrides: Partial<AppServeDeps> = {}) {
  let at = 1_000;
  const sessions: AppCredentialStore = createAppCredentialStore({ now: () => at, startSweep: () => () => undefined });
  const deps: AppServeDeps = {
    sessions: () => sessions,
    resolveDir: (ref) => resolveAppDir(ref, roots),
    readSdk: async () => Buffer.from(FAKE_SDK),
    readUiFile: async (file) => (file in FAKE_UI_FILES ? Buffer.from(FAKE_UI_FILES[file]) : null),
    ...overrides,
  };
  async function get(
    instanceId: string,
    restRaw: string | undefined,
    method = "GET",
    ifNoneMatch?: string,
  ): Promise<Served | null> {
    let served: Served | undefined;
    const res = {
      writeHead: (status: number, headers: Record<string, string | number> = {}) => {
        served = { status, headers, body: undefined };
      },
      end: (body?: string | Buffer) => {
        if (served) {
          served.body = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body);
        }
      },
    };
    const urlPath = `/__files__/${instanceId}${restRaw ?? ""}`;
    const handled = await tryServeAppInstance({ instanceId, restRaw, urlPath, method, ifNoneMatch, res }, deps);
    return handled ? (served ?? null) : null;
  }
  return {
    sessions,
    deps,
    open: (ref: AppRef) => sessions.mint({ ref, title: "An app" }),
    get,
    advance: (ms: number) => {
      at += ms;
    },
  };
}
