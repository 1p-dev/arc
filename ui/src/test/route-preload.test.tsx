import { readFileSync } from "node:fs";
import path from "node:path";
import { Navigate, Outlet, Route } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { preloadRouteChunks } from "@/lib/route-preload";

/**
 * A new load starts the current URL's page chunk while the entry evaluates,
 * beside the auth refresh and the gateway WebSocket, instead of after the
 * gateway connects (#845). On a 4G phone the home route's chunks used to start
 * about 4.6 s into a cold load, after hello-ok and the first RPC wave.
 */

function page(name: string) {
  const factory = vi.fn(async () => ({ default: () => <div>{name}</div> }));
  return { factory, component: lazyWithRetry(factory) };
}

function table() {
  const home = page("home");
  const usage = page("usage");
  const notFound = page("not found");
  const Home = home.component;
  const Usage = usage.component;
  const NotFound = notFound.component;
  const Layout = () => <Outlet />;
  const routes = (
    <>
      <Route element={<Layout />}>
        <Route path="/" element={<Home />} />
        <Route path="/chat/*" element={<Home />} />
        <Route path="/admin/usage" element={<Usage />} />
        <Route path="/old" element={<Navigate to="/" replace />} />
      </Route>
      <Route path="*" element={<NotFound />} />
    </>
  );
  return { routes, home, usage, notFound };
}

describe("preloadRouteChunks", () => {
  it("starts the matched page's chunk, and only that one", () => {
    const t = table();
    expect(preloadRouteChunks(t.routes, "/")).toBe(1);
    expect(t.home.factory).toHaveBeenCalledTimes(1);
    expect(t.usage.factory).not.toHaveBeenCalled();
    expect(t.notFound.factory).not.toHaveBeenCalled();
  });

  it("follows splats and nested layouts to the page", () => {
    const chat = table();
    preloadRouteChunks(chat.routes, "/chat/agent/main/aa/0f2c");
    expect(chat.home.factory).toHaveBeenCalledTimes(1);
    const usage = table();
    preloadRouteChunks(usage.routes, "/admin/usage");
    expect(usage.usage.factory).toHaveBeenCalledTimes(1);
    expect(usage.home.factory).not.toHaveBeenCalled();
  });

  it("starts nothing for a redirect or an eager element, and the catch-all for an unknown path", () => {
    const redirect = table();
    expect(preloadRouteChunks(redirect.routes, "/old")).toBe(0);
    const unknown = table();
    preloadRouteChunks(unknown.routes, "/nowhere");
    expect(unknown.notFound.factory).toHaveBeenCalledTimes(1);
  });

  it("never rejects when the chunk fails, leaving the failure to the render's retry policy", async () => {
    const factory = vi.fn(
      (): Promise<{ default: () => null }> => Promise.reject(new Error("Failed to fetch dynamically imported module")),
    );
    const Broken = lazyWithRetry(factory);
    await expect(Broken.preload()).resolves.toBeUndefined();
    expect(preloadRouteChunks(<Route path="/" element={<Broken />} />, "/")).toBe(1);
  });

  it("does not throw on children it cannot read as routes", () => {
    expect(preloadRouteChunks(<div />, "/")).toBe(0);
  });
});

describe("the app's boot", () => {
  it("preloads from the same route table it renders", () => {
    const app = readFileSync(path.resolve(__dirname, "../App.tsx"), "utf8");
    expect(app).toContain("preloadRouteChunks(appRoutes.props.children, window.location.pathname);");
    expect(app).toContain("{appRoutes}");
    expect(app).toMatch(/<Route path="\/" element=\{<Index \/>\} \/>/);
  });
});
