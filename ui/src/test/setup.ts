import "@testing-library/jest-dom";
import { afterEach } from "vitest";
import { forgetLastSeen } from "@/components/chat-settings/last-seen";
import { clearFileDrafts } from "@/lib/file-tab-drafts";

// The Chat settings pages keep the last answer they read for each chat (last-seen.ts); every test starts from a
// first read.
afterEach(() => forgetLastSeen());
// A file tab's unsaved text outlasts the tab (file-tab-drafts.ts), and must not come back in the next test.
afterEach(() => clearFileDrafts());

// A test file that opts into the node environment (`@vitest-environment node`, as the apps bundle's build test does,
// because esbuild's TextEncoder check fails under jsdom) has no window to give a matchMedia to.
if (typeof window !== "undefined") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
    }),
  });
}

// jsdom has no ResizeObserver. Several components measure themselves with it --
// the overlay scrollbar on every page shell, the responsive tab header, the
// agent slider -- so without a stub any test that renders a page throws during
// commit. A no-op is right here: these tests assert markup and behaviour, not
// layout, and jsdom reports zero-size boxes anyway.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

if (!("ResizeObserver" in globalThis)) {
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub })
    .ResizeObserver = ResizeObserverStub;
}
