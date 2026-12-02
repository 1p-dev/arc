import { readFileSync } from "node:fs";
import path from "node:path";
import { Outlet, Route } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { connectionSavesData, IDLE_PREFETCH_AFTER_LOAD_MS, inAppLinkPath, isPhoneClassDevice, startRoutePrefetch } from "@/lib/route-prefetch";

/**
 * The page a link leads to starts loading when the link is reached, and once a page has loaded and gone quiet Admin's
 * overview loads too (while `/` waits for hover or focus intent), so moving around the app rarely waits for a chunk
 * without flooding non-chat cold opens with chat bundles (route-prefetch.ts).
 */

function page(name: string) {
  const factory = vi.fn(async () => ({ default: () => <div>{name}</div> }));
  return { factory, component: lazyWithRetry(factory) };
}

function table() {
  const chat = page("chat");
  const admin = page("admin");
  const usage = page("usage");
  const Chat = chat.component;
  const Admin = admin.component;
  const Usage = usage.component;
  const Layout = () => <Outlet />;
  const routes = (
    <Route element={<Layout />}>
      <Route path="/" element={<Chat />} />
      <Route path="/chat/*" element={<Chat />} />
      <Route path="/admin" element={<Admin />} />
      <Route path="/admin/usage" element={<Usage />} />
    </Route>
  );
  return { routes, chat, admin, usage };
}

function link(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
  const anchor = document.createElement("a");
  anchor.href = href;
  for (const [name, value] of Object.entries(attrs)) anchor.setAttribute(name, value);
  const label = document.createElement("span");
  label.textContent = href;
  anchor.append(label);
  document.body.append(anchor);
  return anchor;
}

const reach = (element: Element) => element.dispatchEvent(new Event("pointerover", { bubbles: true }));

let stop: () => void = () => undefined;
const realMatchMedia = window.matchMedia;
const realInnerWidth = window.innerWidth;

/** A device as the idle fetch sees it: whether its primary pointer is coarse, and how wide its viewport is. */
function device({ coarse, width }: { coarse: boolean; width: number }) {
  window.matchMedia = ((query: string) => ({ ...realMatchMedia(query), matches: coarse && query === "(pointer: coarse)" })) as typeof window.matchMedia;
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
}

beforeEach(() => {
  vi.useFakeTimers();
  window.history.replaceState(null, "", "/admin/usage");
});

afterEach(() => {
  stop();
  document.body.replaceChildren();
  vi.useRealTimers();
  window.matchMedia = realMatchMedia;
  Object.defineProperty(window, "innerWidth", { value: realInnerWidth, configurable: true, writable: true });
  delete (navigator as Navigator & { connection?: unknown }).connection;
});

describe("the route prefetch", () => {
  it("starts a link's page when the pointer reaches it, once however often it is reached", () => {
    const t = table();
    stop = startRoutePrefetch(t.routes);
    const toChat = link("/chat/agent/main");
    reach(toChat.firstElementChild as Element);
    reach(toChat);
    expect(t.chat.factory).toHaveBeenCalledTimes(1);
    expect(t.admin.factory).not.toHaveBeenCalled();
  });

  it("starts a link's page when the keyboard focuses it", () => {
    const t = table();
    stop = startRoutePrefetch(t.routes);
    link("/admin").dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(t.admin.factory).toHaveBeenCalledTimes(1);
  });

  it("leaves links to other sites, new tabs and downloads alone", () => {
    expect(inAppLinkPath(link("https://example.com/admin"), window.location.origin)).toBeNull();
    expect(inAppLinkPath(link("/admin", { target: "_blank" }), window.location.origin)).toBeNull();
    expect(inAppLinkPath(link("/admin", { download: "" }), window.location.origin)).toBeNull();
    expect(inAppLinkPath(link("/admin?tab=x#y"), window.location.origin)).toBe("/admin");
    expect(inAppLinkPath(document.body, window.location.origin)).toBeNull();
  });

  it("fetches Admin once the page has loaded and gone quiet, and leaves chat to hover or focus intent", () => {
    const t = table();
    stop = startRoutePrefetch(t.routes);
    vi.advanceTimersByTime(IDLE_PREFETCH_AFTER_LOAD_MS - 1);
    expect(t.admin.factory).not.toHaveBeenCalled();
    expect(t.chat.factory).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(t.admin.factory).toHaveBeenCalledTimes(1);
    expect(t.chat.factory).not.toHaveBeenCalled();
    link("/").dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(t.chat.factory).toHaveBeenCalledTimes(1);
  });

  it("counts the current URL's page as on its way already", () => {
    const t = table();
    stop = startRoutePrefetch(t.routes);
    expect(t.usage.factory).toHaveBeenCalledTimes(1);
    reach(link("/admin/usage"));
    expect(t.usage.factory).toHaveBeenCalledTimes(1);
  });

  it("skips the idle fetch on a connection that saves data or is on 2G, and keeps the link prefetch", () => {
    Object.defineProperty(navigator, "connection", { value: { saveData: true }, configurable: true });
    expect(connectionSavesData(navigator)).toBe(true);
    const t = table();
    stop = startRoutePrefetch(t.routes);
    vi.advanceTimersByTime(IDLE_PREFETCH_AFTER_LOAD_MS * 10);
    expect(t.admin.factory).not.toHaveBeenCalled();
    expect(t.chat.factory).not.toHaveBeenCalled();
    reach(link("/"));
    expect(t.chat.factory).toHaveBeenCalledTimes(1);
    expect(connectionSavesData({ connection: { effectiveType: "slow-2g" } } as unknown as Navigator)).toBe(true);
    expect(connectionSavesData({ connection: { effectiveType: "4g" } } as unknown as Navigator)).toBe(false);
  });

  it.each([
    ["a phone, with a coarse pointer", { coarse: true, width: 1024 }],
    ["a narrow window with a mouse", { coarse: false, width: 500 }],
    ["a phone, narrow and coarse", { coarse: true, width: 390 }],
  ])("skips the idle fetch on %s, and keeps the link prefetch", (_name, facts) => {
    device(facts);
    expect(isPhoneClassDevice(window)).toBe(true);
    const t = table();
    stop = startRoutePrefetch(t.routes);
    vi.advanceTimersByTime(IDLE_PREFETCH_AFTER_LOAD_MS * 10);
    expect(t.chat.factory).not.toHaveBeenCalled();
    expect(t.admin.factory).not.toHaveBeenCalled();
    reach(link("/admin"));
    expect(t.admin.factory).toHaveBeenCalledTimes(1);
  });

  it("fetches the idle pages on a desktop, and on a tablet with a fine pointer", () => {
    device({ coarse: false, width: 1280 });
    expect(isPhoneClassDevice(window)).toBe(false);
    device({ coarse: false, width: 768 });
    expect(isPhoneClassDevice(window)).toBe(false);
    const t = table();
    stop = startRoutePrefetch(t.routes);
    vi.advanceTimersByTime(IDLE_PREFETCH_AFTER_LOAD_MS);
    expect(t.admin.factory).toHaveBeenCalledTimes(1);
    expect(t.chat.factory).not.toHaveBeenCalled();
  });

  it("fetches nothing in a Sidekick window, which keeps every other destination out", () => {
    window.history.replaceState(null, "", "/sidekick/new?presentation=sidebar");
    const t = table();
    stop = startRoutePrefetch(t.routes);
    reach(link("/admin"));
    vi.advanceTimersByTime(IDLE_PREFETCH_AFTER_LOAD_MS * 10);
    expect(t.admin.factory).not.toHaveBeenCalled();
    expect(t.chat.factory).not.toHaveBeenCalled();
  });

  it("stops listening and cancels the idle fetch when stopped", () => {
    const t = table();
    startRoutePrefetch(t.routes)();
    reach(link("/"));
    vi.advanceTimersByTime(IDLE_PREFETCH_AFTER_LOAD_MS * 10);
    expect(t.chat.factory).not.toHaveBeenCalled();
    expect(t.admin.factory).not.toHaveBeenCalled();
  });
});

describe("the app", () => {
  it("prefetches from the same route table it renders, from an effect rather than at import", () => {
    const app = readFileSync(path.resolve(__dirname, "../App.tsx"), "utf8");
    expect(app).toContain("useEffect(() => startRoutePrefetch(appRoutes.props.children), []);");
  });
});
