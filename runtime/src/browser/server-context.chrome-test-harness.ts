import { vi } from "vitest";
import { installChromeUserDataDirHooks } from "./chrome-user-data-dir.test-harness.js";

const chromeUserDataDir = { dir: "/tmp/player-one" };
installChromeUserDataDirHooks(chromeUserDataDir);

vi.mock("./chrome.js", () => ({
  isChromeCdpReady: vi.fn(async () => true),
  isChromeReachable: vi.fn(async () => true),
  isOwnedChromeByCdp: vi.fn(async () => true),
  launchPlayerOneChrome: vi.fn(async () => {
    throw new Error("unexpected launch");
  }),
  // No durable owner by default: a profile nothing has launched owns nothing.
  readDurablePlayerOneChromeOwner: vi.fn(() => null),
  resolvePlayerOneUserDataDir: vi.fn(() => chromeUserDataDir.dir),
  stopDurablePlayerOneChromeOwner: vi.fn(async () => false),
  stopPlayerOneChrome: vi.fn(async () => {}),
  stopUntrackedPlayerOneChrome: vi.fn(async () => false),
}));
