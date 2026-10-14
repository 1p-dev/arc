/**
 * Loader-level boot module trace (PLAYER_ONE_BOOT_TRACE).
 *
 * Marks every module the runtime pulls in during boot, live, from INSIDE the
 * module loader -- so "what is loading / initialising right now" is visible in
 * the journal without hand-placing a single log point in any module, and nothing
 * is ever missed as the graph changes (the failure mode of a hand-maintained
 * static list). This is deliberately in the runtime's own loader, not in plugin
 * code.
 *
 * Mechanism: Node's in-thread `module.registerHooks` load hook. Installed as
 * early as possible (entry.ts, before the gateway runtime and the team-
 * orchestration plugin are dynamically imported -- see entry.ts), so it captures
 * the whole boot graph: runtime core, the plugin (the heavy one, our code), the
 * warmup catalogue pull, and every channel/transport behind them.
 *
 * Each line carries the time since install (+Nms) and, when notable, the gap
 * since the previous module (ΔNms). Because an ESM graph LOADS (hooks fire) and
 * then EVALUATES, a run of small-gap lines is a load wave and a large gap /
 * silence before the next line is the previous wave's evaluation cost -- i.e.
 * the gaps show where boot time actually goes.
 *
 * Safe: OFF (the production default) installs nothing -- zero overhead. Feature
 * -detected (synchronous hooks are Node >=22.15) and fully try-wrapped, so the
 * trace can never break a module load or the boot.
 */

import * as nodeModule from "node:module";

function traceEnabled(): boolean {
  return /^(1|true|yes|on)$/i.test((process.env.PLAYER_ONE_BOOT_TRACE ?? "").trim());
}

// Strip the bundler content hash so chunks read as "telegram-core.js" /
// "model-catalog.runtime.js" rather than "...-BYj9qCCB.js".
function readableName(url: string): string {
  let name = (url.split(/[\\/]/).pop() ?? url).replace(/\?.*$/, "");
  name = name.replace(/-[A-Za-z0-9_-]{8,}(\.[mc]?js)$/, "$1");
  return name;
}

let installed = false;

export function installBootModuleTrace(): void {
  if (installed || !traceEnabled()) {
    return;
  }
  const register = (nodeModule as { registerHooks?: (hooks: unknown) => unknown }).registerHooks;
  if (typeof register !== "function") {
    console.error(
      "[boot-trace] PLAYER_ONE_BOOT_TRACE set but module.registerHooks is unavailable " +
        "(needs Node >=22.15) -- trace is a no-op",
    );
    return;
  }
  installed = true;
  const t0 = process.uptime() * 1000;
  let last = t0;
  let count = 0;
  try {
    register({
      load(url: string, context: unknown, nextLoad: (u: string, c: unknown) => unknown) {
        const result = nextLoad(url, context);
        try {
          if (typeof url === "string" && /\.[mc]?js(\?|$)/.test(url) && !url.startsWith("node:")) {
            const now = process.uptime() * 1000;
            const cum = Math.round(now - t0);
            const gap = Math.round(now - last);
            last = now;
            count += 1;
            console.error(`[boot-trace] +${cum}ms${gap >= 50 ? ` Δ${gap}ms` : ""}  ${readableName(url)}`);
          }
        } catch {
          // tracing must never break a load
        }
        return result;
      },
    });
  } catch (err) {
    console.error(`[boot-trace] failed to register: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  // One tally after boot settles, so the journal shows the total module count
  // without waiting for process exit (this is a long-lived daemon).
  const tally = setTimeout(() => {
    console.error(`[boot-trace] ${count} modules loaded in the first 20s of boot`);
  }, 20_000);
  tally.unref?.();
  console.error("[boot-trace] ON -- tracing module loads from the gateway entry (PLAYER_ONE_BOOT_TRACE)");
}
