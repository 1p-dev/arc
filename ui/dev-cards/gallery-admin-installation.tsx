/**
 * Three Admin › Installation pages over a fake gateway: User (`/admin/user`), Runtime (`/admin/gateway`) and Tasks
 * (`/admin/background-tasks`, titled Background Tasks). The real pages render; the gateway answers what each reads
 * (`contacts.operator.get`; `platform.versions`, `job.ping`, `agents.list`, `observe.enabled`;
 * `maintenance.tasks.list` and its pause, resume and run now), shaped like mai's.
 *
 * `?page=user|runtime|tasks`, `&state=` per page (user: full, plain, loading; runtime: full, advanced, loading,
 * error, offline; tasks: full, empty, unavailable, error, loading, stopped, offline), `&theme=dark`.
 * `window.__writes` lists the writes, for the shooter. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-admin-installation.html`; `gallery-admin-installation.shoot.mjs` shoots it on a runner.
 * Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "next-themes";
import "../src/index.css";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { DevModeProvider } from "../src/contexts/DevModeContext";
import { DevelopmentModeProvider } from "../src/contexts/DevelopmentModeContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import AdminBackgroundTasks from "../src/pages/admin/AdminBackgroundTasks";
import AdminRuntime from "../src/pages/admin/AdminRuntime";
import AdminUser from "../src/pages/admin/AdminUser";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const page = params.get("page") ?? "tasks";
const state = params.get("state") ?? "full";
document.documentElement.classList.toggle("dark", theme === "dark");
try {
  localStorage.setItem("aa-theme", theme);
  localStorage.setItem(
    "oc:gateway",
    JSON.stringify({ url: "wss://mai.example.net/ws", sidecarUrl: "https://mai.example.net", sessionKey: "team-agent-main", language: "English" }),
  );
} catch {
  /* a private window: the pages fall back to their defaults */
}
// Advanced on, so the Runtime page shows Prompt capture.
document.cookie = `aa-dev-mode=${page === "runtime" && state === "advanced" ? "1" : "0"}; path=/`;

const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Timings = { runs: number; failures: number; totalMs: number; averageMs: number | null; longestMs: number | null; syncMs: number; longestSyncMs: number | null };
const timings = (runs: number, averageMs: number, failures = 0): Timings => ({
  runs,
  failures,
  totalMs: runs * averageMs,
  averageMs: runs > 0 ? averageMs : null,
  longestMs: runs > 0 ? Math.round(averageMs * 2.4) : null,
  syncMs: Math.round(runs * averageMs * 0.08),
  longestSyncMs: runs > 0 ? Math.round(averageMs * 0.3) : null,
});

type Task = Record<string, unknown> & { name: string; label: string };
function task(name: string, label: string, description: string, intervalMs: number, patch: Partial<Task> = {}): Task {
  const perHour = Math.max(1, Math.round(HOUR / intervalMs));
  return {
    name,
    label,
    description,
    intervalMs,
    pausable: true,
    status: "waiting",
    pausedAt: null,
    runningSince: null,
    runningLong: false,
    runNowRequestedAt: null,
    nextDueAt: NOW + Math.min(intervalMs, 4 * MINUTE),
    lastRun: { startedAt: NOW - Math.min(intervalMs, 6 * MINUTE), durationMs: 140, result: "ok" },
    lastFailure: null,
    thisHour: timings(Math.round(perHour / 2), 140),
    sinceStart: timings(perHour * 26, 150),
    ...patch,
  };
}

const TASKS: Task[] = [
  task("gateway-health-refresh", "Channel health check", "Probes every connected channel account and keeps the health every client is shown.", 5 * MINUTE, {
    pausable: false,
  }),
  task("channel-health-monitor", "Channel restart check", "Restarts channel accounts that have stopped or gone quiet for too long.", 5 * MINUTE),
  task("auth-health", "Sign-in token check", "Checks the saved provider sign-ins and renews each one about two hours before it expires.", 15 * MINUTE),
  task("model-catalogue-refresh", "Model catalogue refresh", "Checks for a newer published catalogue of models and prices, and switches to it without a restart.", 6 * HOUR, {
    lastRun: { startedAt: NOW - 2 * HOUR, durationMs: 1_840, result: "failed" },
    lastFailure: { at: NOW - 2 * HOUR, message: "fetch failed: getaddrinfo ENOTFOUND catalogue.example.net" },
    sinceStart: timings(5, 1_600, 1),
  }),
  task("passthrough-reaper", "Internal session cleanup", "Deletes the internal sessions that helpers and tools leave behind once they are done.", 10 * MINUTE, {
    status: "running",
    runningSince: NOW - 4_000,
    nextDueAt: null,
  }),
  task("chat-index-orphan-sweep", "Chat index cleanup", "Removes chats from the search index once they are gone from disk.", 15 * MINUTE, {
    status: "running-long",
    runningSince: NOW - 48_000,
    runningLong: true,
    nextDueAt: null,
    lastFailure: { at: NOW - 40 * MINUTE, message: "SQLITE_BUSY: database is locked" },
    thisHour: timings(2, 21_000, 1),
  }),
  task("media-cleanup", "Media cleanup", "Deletes media files past their keep time.", HOUR, { runNowRequestedAt: NOW - 2_000 }),
  task("usage-retention-prune", "Usage history pruning", "Deletes usage records older than the retention period.", HOUR, {
    status: "paused",
    pausedAt: NOW - 25 * MINUTE,
    nextDueAt: null,
  }),
  task("gmail-watch-renewal", "Gmail watch renewal", "Renews the Gmail watch before it runs out, so new mail keeps arriving.", 12 * HOUR, {
    pausable: false,
    lastRun: { startedAt: NOW - 5 * HOUR, durationMs: 610, result: "ok" },
  }),
  task("component-versions", "Component version check", "Asks Fold and the search indexer which versions they run, for Site settings and the agents.", 30 * MINUTE),
  task("backup-ttl-cleaner", "Backup export cleanup", "Deletes downloaded backup exports once their link has expired.", HOUR, { lastRun: null, thisHour: timings(0, 0), sinceStart: timings(0, 0) }),
];

function list(tasks: Task[], stopped = false) {
  const count = (status: string) => tasks.filter((row) => row.status === status).length;
  return {
    startedAt: NOW - 26 * HOUR,
    hourStartedAt: NOW - 32 * MINUTE,
    stopped,
    generatedAt: Date.now(),
    tasks,
    summary: {
      thisHour: { windowMs: 32 * MINUTE, runs: 41, failures: 1, totalMs: 46_200, syncMs: 2_100, syncShare: 2_100 / (32 * MINUTE) },
      sinceStart: { windowMs: 26 * HOUR, runs: 2_310, failures: 6, totalMs: 512_000, syncMs: 38_000, syncShare: 38_000 / (26 * HOUR) },
      tasks: tasks.length,
      running: count("running") + count("running-long"),
      runningLong: count("running-long"),
      paused: count("paused"),
    },
  };
}

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;

const ok = (payload: unknown) => ({ ok: true, payload });
const refuse = (code: string, message: string, details?: Record<string, unknown>) => ({ ok: false, error: { code, message, details } });
const never = new Promise<never>(() => {});

type StatusListener = (status: string, error?: string | null) => void;
const statusListeners = new Set<StatusListener>();
let tasks = page === "tasks" && state === "empty" ? [] : TASKS.map((row) => ({ ...row }));

const gateway = {
  status: "connected",
  error: null as string | null,
  serverInfo: { version: "4.0.31", host: "mai", connId: "conn-1" },
  features: { methods: [], events: [] },
  snapshot: null,
  on: () => () => {},
  onStatus: (listener: StatusListener) => {
    statusListeners.add(listener);
    return () => statusListeners.delete(listener);
  },
  request: async (method: string, p: Record<string, unknown> = {}) => {
    if (method === "contacts.operator.get") {
      if (page === "user" && state === "loading") return never;
      return ok({
        identity:
          page === "user" && state === "plain"
            ? { contactId: "contact_operator", displayName: "Frank" }
            : { contactId: "contact_operator", displayName: "Alex Morgan", description: "Founder, Player One" },
      });
    }
    if (method === "platform.versions") {
      if (page === "runtime" && state === "loading") return never;
      if (page === "runtime" && state === "error") throw new Error("The runtime did not answer");
      return ok({ gateway: "4.0.31", fold: "0.5.14", search: "1.8.2" });
    }
    if (method === "job.ping") {
      if (page === "runtime" && state === "loading") return never;
      return ok({ ok: true, jobCount: 3, build: { version: "4.0.31", commit: "aab5b449c0", builtAt: new Date(NOW - 3 * HOUR).toISOString() } });
    }
    if (method === "agents.list") {
      return ok({ defaultId: "eira", mainKey: "main", agents: ["eira", "scarlett", "bay", "mai", "otto", "lena", "ravi"].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })) });
    }
    if (method === "observe.enabled") return ok({ enabled: false });
    if (method === "config.get") return ok({ hash: "h1" });
    if (method === "config.patch" || method === "models.flushCaches" || method === "gateway.restart") {
      writes.push({ method, params: p });
      return ok({});
    }
    if (method === "maintenance.tasks.list") {
      if (state === "loading") return never;
      if (state === "unavailable") {
        return refuse("UNAVAILABLE", "Background tasks are not available here.", { reason: "maintenance_tasks_unavailable" });
      }
      if (state === "error") return refuse("INVALID_REQUEST", "missing scope: operator.read");
      return ok(list(tasks, state === "stopped"));
    }
    if (method.startsWith("maintenance.tasks.")) {
      writes.push({ method, params: p });
      const current = tasks.find((row) => row.name === p.name);
      if (!current) return refuse("INVALID_REQUEST", "No such task.");
      const next =
        method === "maintenance.tasks.pause"
          ? { ...current, status: "paused", pausedAt: Date.now(), nextDueAt: null }
          : method === "maintenance.tasks.resume"
            ? { ...current, status: "waiting", pausedAt: null, nextDueAt: Date.now() + MINUTE }
            : { ...current, runNowRequestedAt: Date.now() };
      tasks = tasks.map((row) => (row.name === next.name ? next : row));
      return ok({ task: next });
    }
    return ok({});
  },
};

if (state === "offline") {
  // Connected for the first read, then the connection drops, so the page shows what it last had.
  window.setTimeout(() => {
    gateway.status = "reconnecting";
    for (const listener of statusListeners) listener("reconnecting", null);
  }, 500);
}
agentsMonitor.start(gateway as never);

const ROUTES: Record<string, string> = { user: "/admin/user", runtime: "/admin/gateway", tasks: "/admin/background-tasks" };

function Page() {
  if (page === "user") return <AdminUser />;
  if (page === "runtime") return <AdminRuntime />;
  return <AdminBackgroundTasks />;
}

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // A load shows its skeleton after 300 ms; the offline state drops the connection at 500 ms.
    const wait = state === "loading" ? 1200 : state === "offline" ? 1100 : 700;
    const id = window.setTimeout(() => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))), wait);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <ThemeProvider attribute="class" defaultTheme={theme} storageKey="aa-theme">
      <GatewayContext.Provider value={gateway as never}>
        <OperatorIdentityProvider>
          <DevModeProvider>
            <DevelopmentModeProvider>
              <SiteAssistProvider>
                <TooltipProvider>
                  <HeaderSearchProvider>
                    <MemoryRouter initialEntries={[ROUTES[page] ?? ROUTES.tasks]}>
                      <div data-gallery-page={page} data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                        <Page />
                      </div>
                      <Toaster />
                    </MemoryRouter>
                  </HeaderSearchProvider>
                </TooltipProvider>
              </SiteAssistProvider>
            </DevelopmentModeProvider>
          </DevModeProvider>
        </OperatorIdentityProvider>
      </GatewayContext.Provider>
    </ThemeProvider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
