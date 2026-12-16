import { fireEvent, render } from "@testing-library/react";
import { ThemeProvider } from "next-themes";
import { describe, expect, it, vi } from "vitest";
import { chatEmbedSandbox } from "@/lib/chat-embed-sandbox";
import { APP_READY } from "./app-frame-protocol";
import { AppFrame, APP_FRAME_ALLOW, APP_FRAME_SANDBOX } from "./AppFrame";

const handOver = vi.hoisted(() => vi.fn(() => ({ close: () => {} }) as unknown as MessagePort));
vi.mock("./app-bridge-handshake", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-bridge-handshake")>()),
  connectApp: handOver,
}));

const INSTANCE = "c".repeat(32);
const SRC = `/__files__/app_${INSTANCE}/`;

function frame(overrides: { onPort?: (port: MessagePort) => void; onFault?: (fault: string) => void } = {}) {
  const onPort = overrides.onPort ?? vi.fn();
  const onFault = overrides.onFault ?? vi.fn();
  const view = render(<AppFrame src={`${SRC}?chat=agent%3Amain%3Amain`} instanceId={INSTANCE} title="Live arc" onPort={onPort} onFault={onFault} />);
  const iframe = view.container.querySelector("iframe") as HTMLIFrameElement;
  const ready = (origin = "null", source: unknown = iframe.contentWindow) =>
    window.dispatchEvent(new MessageEvent("message", { data: { type: APP_READY, instanceId: INSTANCE }, origin, source: source as Window }));
  return { iframe, onPort, onFault, ready };
}

describe("the frame an Arc app runs in", () => {
  it("is sandboxed with scripts and downloads only, never the site's own origin, and named for the app", () => {
    const { iframe } = frame();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
    expect(APP_FRAME_SANDBOX).toBe("allow-scripts allow-downloads");
    expect(iframe.getAttribute("allow")).toBe("clipboard-write");
    expect(APP_FRAME_ALLOW).toBe("clipboard-write");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("title")).toBe("Live arc");
    expect(iframe.getAttribute("src")).toBe(`${SRC}?chat=agent%3Amain%3Amain`);
  });

  it("is named with Arc's theme where it opens, so the app paints in it from the start, and with nothing else", () => {
    for (const theme of ["light", "dark"]) {
      window.localStorage.removeItem("app-frame-test-theme");
      const view = render(
        <ThemeProvider attribute="class" defaultTheme={theme} storageKey="app-frame-test-theme">
          <AppFrame src={SRC} instanceId={INSTANCE} title="Live arc" onPort={vi.fn()} onFault={vi.fn()} />
        </ThemeProvider>,
      );
      expect((view.container.querySelector("iframe") as HTMLIFrameElement).getAttribute("name")).toBe(`player-one-app:theme=${theme}`);
      view.unmount();
    }
    // With no theme known (no provider), no name: the SDK starts from the device's until the page says.
    expect(frame().iframe.hasAttribute("name")).toBe(false);
  });

  it("is not how a hosted site is framed (control: that embed keeps its origin)", () => {
    expect(chatEmbedSandbox("/__files__/abc/", ["http://localhost"], "http://localhost/")).toContain("allow-same-origin");
  });

  it("hands its own window's first ready one port", () => {
    handOver.mockClear();
    const { iframe, onPort, onFault, ready } = frame();
    ready();
    expect(handOver).toHaveBeenCalledWith(iframe.contentWindow, INSTANCE);
    expect(onPort).toHaveBeenCalledTimes(1);
    expect(onFault).not.toHaveBeenCalled();
  });

  it("ignores a ready from another window", () => {
    handOver.mockClear();
    const { onPort, onFault, ready } = frame();
    ready("null", window);
    expect(onPort).not.toHaveBeenCalled();
    expect(onFault).not.toHaveBeenCalled();
  });

  it("reports a frame whose ready comes from an origin that is not opaque, and gives it no port", () => {
    handOver.mockClear();
    const { onPort, onFault, ready } = frame();
    ready("https://arc.example.com");
    expect(onFault).toHaveBeenCalledWith("lost-sandbox");
    expect(onPort).not.toHaveBeenCalled();
    ready();
    expect(onPort).not.toHaveBeenCalled();
  });

  it("reports a second ready in the same load: the frame asked for another port", () => {
    const { onPort, onFault, ready } = frame();
    ready();
    ready();
    expect(onPort).toHaveBeenCalledTimes(1);
    expect(onFault).toHaveBeenCalledWith("second-ready");
  });

  it("reports the frame loading a second time: a document it navigated to is not the app", () => {
    const { iframe, onFault } = frame();
    fireEvent.load(iframe);
    expect(onFault).not.toHaveBeenCalled();
    fireEvent.load(iframe);
    expect(onFault).toHaveBeenCalledWith("left");
  });
});
