/**
 * Where `whatsapp_connect` looks for the compiled WhatsApp login API.
 *
 * This used to be three literals, one of them `/data/state/extensions/...` --
 * the k8s tenant layout written into runtime source. Bare-metal state lives
 * somewhere else entirely, and an instance may run with its state directory
 * split from its config home, so a literal is only ever right by coincidence.
 * Both real candidates are resolved now: the shipped dist through the same
 * probe the boot warm-up uses, and the installed copy through the canon state
 * resolver.
 *
 * The literal survives as the LAST candidate and nothing else, a documented
 * read-only fallback for tenant images installed before the resolver was wired
 * through this tool.
 */
import * as nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  playerOneStatePath: vi.fn(),
  resolvePlayerOneDistDir: vi.fn(),
}));

// The two resolvers under test, and nothing else: importOriginal keeps the rest
// of the canon and the rest of the tool's graph real.
vi.mock("../../canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  playerOneStatePath: mocks.playerOneStatePath,
}));

vi.mock("../../platform/dist-path.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneDistDir: mocks.resolvePlayerOneDistDir,
}));

import { whatsappModulePaths } from "./whatsapp-connect.js";

const LEGACY_TENANT = "/data/state/extensions/whatsapp/login-qr-api.js";

/** The canon's real behaviour: join the parts onto the resolved state dir. */
function stateDirIs(stateDir: string): void {
  mocks.playerOneStatePath.mockImplementation((...parts: string[]) => nodePath.join(stateDir, ...parts));
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("whatsappModulePaths", () => {
  it("puts the SHIPPED dist first, resolved rather than written down", () => {
    mocks.resolvePlayerOneDistDir.mockReturnValue("/opt/player-one/dist");
    stateDirIs("/var/lib/player-one/state");

    const paths = whatsappModulePaths();

    expect(paths[0]).toBe(nodePath.join("/opt/player-one/dist", "extensions", "whatsapp", "login-qr-api.js"));
    // The container's own layout appears only when the resolver answers it.
    expect(paths.some((p) => p.startsWith("/app/dist"))).toBe(false);

    // Control: it DOES appear when that is genuinely where the dist is, so the
    // assertion above measures the resolver and not a filtered-out prefix.
    mocks.resolvePlayerOneDistDir.mockReturnValue("/app/dist");
    expect(whatsappModulePaths()[0]).toBe("/app/dist/extensions/whatsapp/login-qr-api.js");
  });

  it("asks the module system for the package, the way the boot warm-up does", () => {
    mocks.resolvePlayerOneDistDir.mockReturnValue("/opt/player-one/dist");
    stateDirIs("/var/lib/player-one/state");

    whatsappModulePaths();

    expect(mocks.resolvePlayerOneDistDir).toHaveBeenCalledTimes(1);
    const [resolvePackage, mainFilename] = mocks.resolvePlayerOneDistDir.mock.calls[0] as [
      (specifier: string) => string,
      string | undefined,
    ];
    // A real resolver, not a stub: it answers for a package this process has.
    expect(typeof resolvePackage).toBe("function");
    expect(resolvePackage("node:path")).toBeTruthy();
    // The process entry point is the fallback the resolver takes when no
    // package name resolves -- the same second argument gateway-warmup passes.
    expect(mainFilename).toBe(process.argv[1]);
  });

  it("resolves the installed copy under the STATE directory on a split layout", () => {
    // Split: the state directory is not under the config home, which is the
    // shape a literal `~/.1p/...` or `/data/state/...` gets wrong.
    mocks.resolvePlayerOneDistDir.mockReturnValue("/opt/player-one/dist");
    stateDirIs("/mnt/tenant-7/state");

    const paths = whatsappModulePaths();

    expect(paths[1]).toBe(nodePath.join("/mnt/tenant-7/state", "extensions", "whatsapp", "login-qr-api.js"));
    expect(paths[1].startsWith("/mnt/tenant-7/state" + nodePath.sep)).toBe(true);
    expect(mocks.playerOneStatePath).toHaveBeenCalledWith("extensions", "whatsapp", "login-qr-api.js");
  });

  it("answers exactly what it answered before on the unsplit tenant layout", () => {
    // The k8s shape this tool was written for: state dir IS /data/state. The
    // resolved candidate equals the old literal, and the dedupe leaves one.
    mocks.resolvePlayerOneDistDir.mockReturnValue("/app/dist");
    stateDirIs("/data/state");

    expect(whatsappModulePaths()).toEqual(["/app/dist/extensions/whatsapp/login-qr-api.js", LEGACY_TENANT]);
  });

  it("keeps the tenant literal as a LAST resort, behind both resolvers", () => {
    mocks.resolvePlayerOneDistDir.mockReturnValue("/opt/player-one/dist");
    stateDirIs("/var/lib/player-one/state");

    const paths = whatsappModulePaths();

    expect(paths).toHaveLength(3);
    expect(paths.at(-1)).toBe(LEGACY_TENANT);
    expect(paths.indexOf(LEGACY_TENANT)).toBe(2);
  });

  it("never repeats a candidate, whichever two resolvers agree", () => {
    mocks.resolvePlayerOneDistDir.mockReturnValue("/data/state");
    stateDirIs("/data/state");

    const paths = whatsappModulePaths();
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toEqual([LEGACY_TENANT]);
  });
});
