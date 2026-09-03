import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createConfigIO, tightenStateDirPermissionsIfNeeded } from "./io.js";

// The state dir on Linux hosts carries POSIX ACLs: runtime principals get
// named `user:ocr-*:--x` traverse grants (runtime/scripts/runtime-principal.sh),
// and the directory's group permission bits are then the ACL mask. A config
// write must never rewrite that octet -- chmod'ing it recalculates the mask and
// silently revokes the effective rights of every named entry (live incident,
// mai 2026-07-31). These tests pin the tighten helper to owner/world bits only.
describe("config io state dir tighten", () => {
  type ChmodCall = { path: string; mode: number };

  function createFsStub(params: { mode?: number; statError?: Error }) {
    const chmodCalls: ChmodCall[] = [];
    const statCalls: string[] = [];
    const stub = {
      promises: {
        stat: async (p: fsSync.PathLike) => {
          statCalls.push(String(p));
          if (params.statError) {
            throw params.statError;
          }
          if (params.mode === undefined) {
            const err = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          // Directory type bits + the permission bits under test.
          return { mode: 0o040000 | params.mode } as fsSync.Stats;
        },
        chmod: async (p: fsSync.PathLike, mode: number) => {
          chmodCalls.push({ path: String(p), mode });
        },
      },
    } as unknown as typeof fsSync;
    return { stub, chmodCalls, statCalls };
  }

  const stateDir = path.join(os.tmpdir(), "easy-state-tighten-fixture");
  const configPath = path.join(stateDir, "openclaw.json");
  const env = { EASY_STATE_DIR: stateDir } as NodeJS.ProcessEnv;
  const homedir = () => os.tmpdir();

  async function runTighten(params: {
    mode?: number;
    statError?: Error;
    platform?: NodeJS.Platform;
    configPath?: string;
  }) {
    const { stub, chmodCalls, statCalls } = createFsStub({
      mode: params.mode,
      statError: params.statError,
    });
    await tightenStateDirPermissionsIfNeeded({
      configPath: params.configPath ?? configPath,
      env,
      homedir,
      fsModule: stub,
      platform: params.platform ?? "linux",
    });
    return { chmodCalls, statCalls };
  }

  it("leaves an ACL-mask-carrying state dir untouched (mask lives in the group octet)", async () => {
    // Owner rwx, group --x: exactly the steady state after runtime-principal.sh
    // grants traverse ACLs and setfacl computes mask --x.
    const { chmodCalls } = await runTighten({ mode: 0o710 });
    expect(chmodCalls).toEqual([]);
  });

  it("strips world access but preserves the group octet", async () => {
    const { chmodCalls } = await runTighten({ mode: 0o777 });
    expect(chmodCalls).toEqual([{ path: stateDir, mode: 0o770 }]);
  });

  it("never reduces the group octet on a plain group-readable dir", async () => {
    const { chmodCalls } = await runTighten({ mode: 0o755 });
    expect(chmodCalls).toEqual([{ path: stateDir, mode: 0o750 }]);
  });

  it("preserves setgid alongside the group octet (k8s fsGroup-style dirs)", async () => {
    const untouched = await runTighten({ mode: 0o2770 });
    expect(untouched.chmodCalls).toEqual([]);

    const stripped = await runTighten({ mode: 0o2777 });
    expect(stripped.chmodCalls).toEqual([{ path: stateDir, mode: 0o2770 }]);
  });

  it("repairs owner bits so the gateway keeps write access to its own state dir", async () => {
    const { chmodCalls } = await runTighten({ mode: 0o500 });
    expect(chmodCalls).toEqual([{ path: stateDir, mode: 0o700 }]);
  });

  it("no-ops when the dir is already fully tightened", async () => {
    const { chmodCalls } = await runTighten({ mode: 0o700 });
    expect(chmodCalls).toEqual([]);
  });

  it("is a safe no-op on win32 (no stat, no chmod)", async () => {
    const { chmodCalls, statCalls } = await runTighten({ mode: 0o777, platform: "win32" });
    expect(statCalls).toEqual([]);
    expect(chmodCalls).toEqual([]);
  });

  it("ignores config files that do not live in the state dir", async () => {
    const { chmodCalls, statCalls } = await runTighten({
      mode: 0o777,
      configPath: path.join(os.tmpdir(), "elsewhere", "openclaw.json"),
    });
    expect(statCalls).toEqual([]);
    expect(chmodCalls).toEqual([]);
  });

  it("swallows stat failures without chmodding (best-effort hardening)", async () => {
    const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
    err.code = "EACCES";
    const { chmodCalls } = await runTighten({ statError: err });
    expect(chmodCalls).toEqual([]);
  });

  it.runIf(process.platform !== "win32")(
    "full config write never chmods a state dir whose group octet is an ACL mask",
    async () => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), "easy-tighten-e2e-"));
      try {
        const realStateDir = path.join(home, ".openclaw");
        await fs.mkdir(realStateDir, { recursive: true, mode: 0o700 });
        const stateDirResolved = path.resolve(realStateDir);
        const stateDirChmods: number[] = [];

        // Delegate to the real fs, but present the state dir as carrying an
        // ACL mask (--x in the group octet) and record any chmod against it.
        const proxyFs = {
          ...fsSync,
          promises: {
            ...fsSync.promises,
            stat: async (p: fsSync.PathLike) => {
              const st = await fsSync.promises.stat(p);
              if (path.resolve(String(p)) === stateDirResolved) {
                return {
                  // oxlint-disable-next-line typescript/no-misused-spread -- the double copies the fields and re-adds the three methods it needs.
                  ...st,
                  mode: 0o040710,
                  isDirectory: () => true,
                  isFile: () => false,
                  isSymbolicLink: () => false,
                } as unknown as fsSync.Stats;
              }
              return st;
            },
            chmod: async (p: fsSync.PathLike, mode: fsSync.Mode) => {
              if (path.resolve(String(p)) === stateDirResolved) {
                stateDirChmods.push(Number(mode));
                return;
              }
              return fsSync.promises.chmod(p, mode);
            },
          },
        } as unknown as typeof fsSync;

        const io = createConfigIO({
          env: {} as NodeJS.ProcessEnv,
          homedir: () => home,
          fs: proxyFs,
          logger: { warn: () => {}, error: () => {} },
        });

        await io.writeConfigFile({ gateway: { mode: "local" } });

        // The state DIRNAME ladder and the config FILENAME ladder are
        // independent, and 03652c89d ("feat(canon): [BEHAVIOUR] fresh installs
        // are born on the Easy names") flipped the neither-exists end of both.
        // This fixture is the mixed case: the state dir `.openclaw` exists (so
        // it wins, and is what carries the ACL mask under test), while no
        // config file exists in it yet, so the FIRST write creates `easy.json`.
        // The absent old name is asserted against the same write that produced
        // the new one, so the fixture is provably writable either way.
        const persisted = JSON.parse(await fs.readFile(path.join(realStateDir, "easy.json"), "utf-8")) as {
          gateway?: { mode?: string };
        };
        expect(persisted.gateway?.mode).toBe("local");
        expect(fsSync.existsSync(path.join(realStateDir, "openclaw.json"))).toBe(false);
        expect(stateDirChmods).toEqual([]);
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    },
  );
});
