import { vi } from "vitest";
import { installChromeUserDataDirHooks } from "./chrome-user-data-dir.test-harness.js";

const chromeUserDataDir = { dir: "/tmp/openclaw" };
installChromeUserDataDirHooks(chromeUserDataDir);

vi.mock("./chrome.js", () => ({
  isChromeCdpReady: vi.fn(async () => true),
  isChromeReachable: vi.fn(async () => true),
  isOwnedChromeByCdp: vi.fn(async () => true),
  launchEasyChrome: vi.fn(async () => {
    throw new Error("unexpected launch");
  }),
  // No durable owner by default: a profile nothing has launched owns nothing.
  readDurableEasyChromeOwner: vi.fn(() => null),
  resolveEasyUserDataDir: vi.fn(() => chromeUserDataDir.dir),
  stopDurableEasyChromeOwner: vi.fn(async () => false),
  stopEasyChrome: vi.fn(async () => {}),
  stopUntrackedEasyChrome: vi.fn(async () => false),
}));
