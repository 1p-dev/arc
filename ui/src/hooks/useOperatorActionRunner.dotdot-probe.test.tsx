/**
 * @vitest-environment jsdom
 */
import { act, render } from "@testing-library/react";
import { useEffect } from "react";
import { BrowserRouter, useNavigate } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { runnableAction, safeAppPath } from "./useOperatorActionRunner";

function Go({ to }: { to: string }) {
  const navigate = useNavigate();
  useEffect(() => {
    navigate(to);
  }, [navigate, to]);
  return null;
}

/*
 * A dot segment followed by an empty segment passes every character check and resolves to this origin, but the
 * resolved pathname then starts with "//". The hook navigates to the resolved form, so the router gets "//evil...".
 */
describe("probe: dot segments that resolve to a protocol-relative pathname", () => {
  for (const path of ["/x/..//evil.example/x", "/.//evil.example/x", "/x/%2e%2e//evil.example/x"]) {
    it(`${JSON.stringify(path)} must not reach the router as a path leaving the app`, async () => {
      const runnable = runnableAction({ action: { kind: "open_path", path } }) !== null;
      const target = safeAppPath(path);
      const pushed: string[] = [];
      const real = window.history.pushState.bind(window.history);
      const spy = vi.spyOn(window.history, "pushState").mockImplementation((s, t, url) => {
        pushed.push(String(url));
        return real(s, t, url);
      });
      if (runnable && target) {
        await act(async () => {
          render(
            <BrowserRouter>
              <Go to={target} />
            </BrowserRouter>,
          );
        });
      }
      spy.mockRestore();
      const resolved = pushed[0] ? new URL(pushed[0], window.location.href) : null;
      console.log("PROBE", JSON.stringify({ path, runnable, target, pushed: pushed[0], resolved: resolved?.href }));
      if (resolved) expect(resolved.origin).toBe(window.location.origin);
    });
  }
});
