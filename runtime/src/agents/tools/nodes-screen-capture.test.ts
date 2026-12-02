import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isSidekickRefusalCode } from "../../browser/cdp-relay/endpoint.js";
import { SIDEKICK_VERBS_BY_TOOL } from "../../infra/sidekick-contract.js";
import { parseNodeShellRunResult } from "../bash-tools.exec-node-shell-contract.js";
import { isSidekickStaleElementRefusal } from "./nodes-control.js";
import {
  compactDisplays,
  compactWindows,
  describeScreenCapture,
  parseDisplaysPayload,
  parseScreenCapturePayload,
  parseWindowsPayload,
  pickSidekickComputer,
  resolveWindowId,
  SIDEKICK_MODE_NEEDED,
  sidekickCodeInMessage,
  sidekickDetailInMessage,
  sidekickMessageFailure,
  sidekickPayloadFailure,
  sidekickRefusalCode,
  sidekickScreenFailureText,
  SCREEN_CAPTURE_COMMAND,
  SCREEN_DISPLAYS_COMMAND,
  SCREEN_RECORD_COMMAND,
  screenCaptureTempPath,
  undeclaredCommandMessage,
  WINDOWS_LIST_COMMAND,
  writeScreenCapturePayloadToFile,
} from "./nodes-screen-capture.js";
import { classifyToolError } from "./tool-error-context.js";

// A real 1x1 PNG, so the write test proves a PNG landed rather than proving a
// string was passed along.
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const tmpDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nodes-screen-capture-"));
  tmpDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of tmpDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("seeing verbs", () => {
  it("are the contract's, not a second spelling of them", () => {
    // Three of the five See the screen verbs live here; `ui.snapshot` and
    // `ui.verify` are the same tool read in `nodes-control.ts`.
    for (const command of [SCREEN_CAPTURE_COMMAND, SCREEN_DISPLAYS_COMMAND, WINDOWS_LIST_COMMAND]) {
      expect(SIDEKICK_VERBS_BY_TOOL.screen, `${command} is a seeing verb`).toContain(command);
    }
  });
});

describe("parseScreenCapturePayload", () => {
  it("reads the full capture payload the companion sends", () => {
    const payload = parseScreenCapturePayload({
      format: "png",
      base64: ONE_PIXEL_PNG,
      width: 1920,
      height: 1080,
      scale: 2,
      target: { kind: "display", id: "1", title: "Built-in Retina Display" },
      capturedAtMs: 1_757_000_000_000,
      downscaledFrom: { width: 3840, height: 2160 },
    });

    expect(payload).toEqual({
      format: "png",
      base64: ONE_PIXEL_PNG,
      width: 1920,
      height: 1080,
      scale: 2,
      target: { kind: "display", id: "1", title: "Built-in Retina Display" },
      capturedAtMs: 1_757_000_000_000,
      downscaledFrom: { width: 3840, height: 2160 },
    });
  });

  it("keeps a numeric window id as text and omits what was not sent", () => {
    const payload = parseScreenCapturePayload({
      format: "png",
      base64: ONE_PIXEL_PNG,
      width: 1440,
      height: 900,
      target: { kind: "window", id: 331_942, title: "Invoices - Excel" },
    });

    expect(payload.target).toEqual({ kind: "window", id: "331942", title: "Invoices - Excel" });
    expect(payload).not.toHaveProperty("scale");
    expect(payload).not.toHaveProperty("downscaledFrom");
    expect(payload).not.toHaveProperty("capturedAtMs");
  });

  it("refuses a payload missing the picture or its dimensions", () => {
    expect(() => parseScreenCapturePayload({ format: "png", width: 10, height: 10 })).toThrow(
      "invalid screen.capture payload",
    );
    expect(() => parseScreenCapturePayload({ format: "png", base64: ONE_PIXEL_PNG, width: 10 })).toThrow(
      "invalid screen.capture payload",
    );
    expect(() => parseScreenCapturePayload(null)).toThrow("invalid screen.capture payload");
  });

  it("drops a malformed downscaledFrom rather than inventing one", () => {
    const payload = parseScreenCapturePayload({
      format: "png",
      base64: ONE_PIXEL_PNG,
      width: 800,
      height: 600,
      downscaledFrom: { width: 1600 },
    });
    expect(payload).not.toHaveProperty("downscaledFrom");
  });
});

describe("describeScreenCapture", () => {
  it("names the display, the size, the scale and the original size", () => {
    const text = describeScreenCapture({
      format: "png",
      base64: ONE_PIXEL_PNG,
      width: 1920,
      height: 1080,
      scale: 2,
      target: { kind: "display", id: "1" },
      downscaledFrom: { width: 3840, height: 2160 },
    });
    expect(text).toBe("Captured display 1 at 1920x1080, scale 2, downscaled from 3840x2160.");
  });

  it("names a window by its title", () => {
    const text = describeScreenCapture({
      format: "png",
      base64: ONE_PIXEL_PNG,
      width: 1440,
      height: 900,
      target: { kind: "window", id: "331942", title: "Invoices - Excel" },
    });
    expect(text).toBe('Captured window 331942 "Invoices - Excel" at 1440x900.');
  });

  it("says screen when the computer named no target", () => {
    expect(describeScreenCapture({ format: "png", base64: ONE_PIXEL_PNG, width: 800, height: 600 })).toBe(
      "Captured screen at 800x600.",
    );
  });
});

describe("displays and windows", () => {
  const displaysPayload = {
    displays: [
      { id: "1", name: "Built-in", bounds: { x: 0, y: 0, width: 3840, height: 2160 }, scale: 2, primary: true },
      { id: "2", name: "Dell U2720Q", bounds: { x: 3840, y: 0, width: 2560, height: 1440 }, scale: 1, primary: false },
    ],
  };
  const windowsPayload = {
    windows: [
      {
        id: 331_942,
        title: "Invoices - Excel",
        process: "EXCEL.EXE",
        pid: 8123,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        display: "1",
        focused: true,
      },
      { id: 44, title: "Inbox - Outlook", process: "OUTLOOK.EXE", pid: 902, focused: false },
    ],
  };

  it("keeps id, name, scale and primary and drops bounds", () => {
    expect(parseDisplaysPayload(displaysPayload)).toEqual([
      { id: "1", name: "Built-in", scale: 2, primary: true },
      { id: "2", name: "Dell U2720Q", scale: 1, primary: false },
    ]);
    expect(compactDisplays(displaysPayload)).toEqual({
      displays: [
        { id: "1", name: "Built-in", scale: 2, primary: true },
        { id: "2", name: "Dell U2720Q", scale: 1, primary: false },
      ],
    });
  });

  it("keeps id, title, process and focused and drops bounds", () => {
    expect(compactWindows(windowsPayload)).toEqual({
      windows: [
        { id: "331942", title: "Invoices - Excel", process: "EXCEL.EXE", focused: true },
        { id: "44", title: "Inbox - Outlook", process: "OUTLOOK.EXE", focused: false },
      ],
    });
  });

  it("hands back every field the computer sent when verbose", () => {
    expect(compactDisplays(displaysPayload, true)).toBe(displaysPayload);
    expect(compactWindows(windowsPayload, true)).toBe(windowsPayload);
  });

  it("skips rows with no id rather than inventing one", () => {
    expect(parseWindowsPayload({ windows: [{ title: "ghost" }, { id: 7 }] })).toEqual([{ id: "7" }]);
    expect(parseDisplaysPayload({})).toEqual([]);
  });
});

describe("resolveWindowId", () => {
  const windows = [
    { id: "331942", title: "Invoices - Excel", process: "EXCEL.EXE" },
    { id: "44", title: "Inbox - Outlook", process: "OUTLOOK.EXE" },
    { id: "45", title: "Drafts - Outlook", process: "OUTLOOK.EXE" },
  ];

  it("takes an exact id", () => {
    expect(resolveWindowId(windows, "44")).toBe("44");
  });

  it("takes a title substring, case-insensitively", () => {
    expect(resolveWindowId(windows, "invoices")).toBe("331942");
  });

  it("refuses an ambiguous title and lists the candidates", () => {
    expect(() => resolveWindowId(windows, "Outlook")).toThrow(/matches 2 windows/);
    expect(() => resolveWindowId(windows, "Outlook")).toThrow(/44 Inbox - Outlook/);
  });

  it("refuses an unknown title and says what is open", () => {
    expect(() => resolveWindowId(windows, "Photoshop")).toThrow(/no open window matches "Photoshop"/);
    expect(() => resolveWindowId(windows, "Photoshop")).toThrow(/Invoices - Excel/);
  });
});

describe("pickSidekickComputer", () => {
  const command = "screen.capture";

  it("uses the one connected computer that serves the verb", () => {
    const picked = pickSidekickComputer(
      [
        { nodeId: "phone-1", connected: true, commands: ["camera.snap"] },
        { nodeId: "pc-1", displayName: "Frank's PC", connected: true, commands: ["screen.capture"] },
      ],
      command,
    );
    expect(picked.nodeId).toBe("pc-1");
  });

  it("refuses when nothing serves it", () => {
    expect(() => pickSidekickComputer([{ nodeId: "phone-1", commands: ["camera.snap"] }], command)).toThrow(
      /no connected computer serves screen\.capture/,
    );
  });

  it("refuses to guess between two computers and names them", () => {
    expect(() =>
      pickSidekickComputer(
        [
          { nodeId: "pc-1", displayName: "Frank's PC", connected: true, commands: ["screen.capture"] },
          { nodeId: "mac-1", displayName: "Ada's Mac", connected: true, commands: ["screen.capture"] },
        ],
        command,
      ),
    ).toThrow(/2 computers can run screen\.capture \(Frank's PC, Ada's Mac\); pass node/);
  });

  // The defect: a companion that shipped before the verb was answered with
  // "connect Sidekick and set a mode". It IS connected, and no mode its owner
  // can pick will add a verb the build does not have.
  it("names the older companion instead of sending its owner to the mode switch", () => {
    expect(() =>
      pickSidekickComputer(
        [{ nodeId: "pc-1", displayName: "Frank's PC", connected: true, commands: ["ui.snapshot", "windows.list"] }],
        command,
      ),
    ).toThrow(
      "Frank's PC is connected but does not offer screen capture; it may be an older Sidekick or a headless node",
    );
  });

  it("names both when neither of two attached computers offers it", () => {
    expect(() =>
      pickSidekickComputer(
        [
          { nodeId: "pc-1", displayName: "Frank's PC", connected: true, commands: ["ui.snapshot"] },
          { nodeId: "mac-1", displayName: "Ada's Mac", connected: true, commands: ["ui.snapshot"] },
        ],
        command,
      ),
    ).toThrow("Frank's PC, Ada's Mac are connected but none of them offers screen capture");
  });

  // The Control and Files words live in modules that import this one, so the
  // caller hands its own sentence in. What the picker adds is the name.
  it("says the caller's own sentence, with the computer named", () => {
    expect(() =>
      pickSidekickComputer(
        [{ nodeId: "pc-1", displayName: "Frank's PC", connected: true, commands: ["ui.snapshot"] }],
        "ui.verify",
        (node, verb) => undeclaredCommandMessage(node, verb, "checking what a window shows"),
      ),
    ).toThrow("Frank's PC is connected but does not offer checking what a window shows");
  });

  // A phone is not an old Sidekick, and telling its owner it is would be the
  // same wrong remedy pointing the other way: they have no companion at all.
  it("still asks for Sidekick when the only connected node is a phone", () => {
    expect(() =>
      pickSidekickComputer(
        [{ nodeId: "phone-1", connected: true, commands: ["camera.snap", "location.get"] }],
        command,
      ),
    ).toThrow("no connected computer serves screen.capture; ask the user to connect Sidekick and set a mode");
  });

  // Silence is not a denial: the `node.pair.list` fallback carries no command
  // list, and a node that declared nothing has not said it cannot do this.
  it("does not call a computer that declared nothing an old one", () => {
    expect(() => pickSidekickComputer([{ nodeId: "pc-1", connected: true }], command)).toThrow(
      "no connected computer serves screen.capture",
    );
  });

  it("ignores a computer that is not connected", () => {
    expect(() =>
      pickSidekickComputer(
        [
          { nodeId: "pc-1", connected: false, commands: ["screen.capture"] },
          { nodeId: "mac-1", connected: false, commands: ["screen.capture"] },
        ],
        command,
      ),
    ).toThrow(/no connected computer serves/);
  });
});

describe("Sidekick refusals", () => {
  it("turns a mode refusal into the one instruction that helps", () => {
    expect(sidekickScreenFailureText({ code: "SIDEKICK_MODE_REFUSED", mode: "Off" })).toBe(
      "the user's Sidekick is in Off; this needs Observe only or higher; ask the user to raise it, do not retry",
    );
  });

  it("tells a Linux node's owner the sudo command, with no tick and no connection page", () => {
    expect(
      sidekickScreenFailureText({
        code: "SIDEKICK_MODE_REFUSED",
        mode: "Off",
        needs: "Change things",
        platform: "linux",
      }),
    ).toBe(
      `the user's Sidekick is in Off; this needs Change things or higher; ask whoever administers this computer to run "sudo sidekick access change", do not retry`,
    );
    expect(sidekickScreenFailureText({ code: "SIDEKICK_MODE_REFUSED", platform: "linux" })).toContain(
      `"sudo sidekick access observe"`,
    );
    expect(sidekickScreenFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED", tool: "shell", platform: "linux" })).toBe(
      `Sidekick on this computer does not allow shell commands; ask whoever administers this computer to run "sudo sidekick access change", do not retry`,
    );
    expect(
      sidekickScreenFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED", tool: "screen", platform: "linux" }),
    ).toContain("a service with no screen");
    for (const refusal of [
      sidekickScreenFailureText({ code: "SIDEKICK_MODE_REFUSED", mode: "Off", platform: "linux" }),
      sidekickScreenFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED", tool: "files", platform: "linux" }),
      sidekickScreenFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED", platform: "linux" }),
    ]) {
      expect(refusal).not.toMatch(/ticked|tick |connection page|picker/);
      expect(classifyToolError(refusal ?? "")?.kind).not.toBe("transient");
    }
  });

  it("keeps the desktop words on Windows and macOS", () => {
    for (const platform of ["win32", "darwin", undefined]) {
      expect(sidekickScreenFailureText({ code: "SIDEKICK_MODE_REFUSED", mode: "Off", platform })).toBe(
        "the user's Sidekick is in Off; this needs Observe only or higher; ask the user to raise it, do not retry",
      );
      expect(sidekickScreenFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED", tool: "files", platform })).toBe(
        "Sidekick on this computer does not have Files ticked; ask the user to tick Files on the connection page, do not retry",
      );
    }
  });

  it("carries the platform on the payload path and the thrown path", () => {
    const payload = { ok: false, error: { code: "SIDEKICK_MODE_REFUSED", message: "no" } };
    expect(sidekickPayloadFailure(payload, "Off", "Observe only", "linux")).toContain("sudo sidekick access observe");
    expect(sidekickPayloadFailure(payload, "Off", "Observe only")).toContain("ask the user to raise it");
    const thrown = "node.invoke failed: SIDEKICK_TOOL_NOT_GRANTED: Sidekick on web-1 does not allow shell.run";
    expect(sidekickMessageFailure(thrown, "Off", "Change things", "linux")).toContain(`"sudo sidekick access change"`);
    expect(sidekickMessageFailure(thrown, "Off", "Change things", "linux")).not.toMatch(/ticked|connection page/);
    expect(sidekickMessageFailure(thrown, "Off", "Change things")).toContain("on the connection page");
  });

  it("falls back honestly when the mode is unknown", () => {
    expect(sidekickScreenFailureText({ code: "SIDEKICK_MODE_REFUSED" })).toContain(
      "in a lower mode; this needs Observe only or higher",
    );
  });

  it("names the mode the verb actually needs", () => {
    expect(
      sidekickScreenFailureText({ code: "SIDEKICK_MODE_REFUSED", mode: "Observe only", needs: "Change things" }),
    ).toBe(
      "the user's Sidekick is in Observe only; this needs Change things or higher; ask the user to raise it, do not retry",
    );
    expect(SIDEKICK_MODE_NEEDED[SCREEN_CAPTURE_COMMAND]).toBe("Observe only");
    expect(SIDEKICK_MODE_NEEDED[SCREEN_DISPLAYS_COMMAND]).toBe("Observe only");
    expect(SIDEKICK_MODE_NEEDED[WINDOWS_LIST_COMMAND]).toBe("Observe only");
    // A recording is not one frame of somebody's screen: it needs the mode that
    // changes things, not the one that reads.
    expect(SIDEKICK_MODE_NEEDED[SCREEN_RECORD_COMMAND]).toBe("Change things");
  });

  it("sends an unticked tool to the box, not to the mode picker", () => {
    // Every mode above Off carries ticks, so the mode can be right while the
    // box beside this tool is not. The refusal names the box the person will
    // see on the connection page, not the wire spelling.
    expect(sidekickScreenFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED", tool: "screen" })).toBe(
      "Sidekick on this computer does not have See the screen ticked; " +
        "ask the user to tick See the screen on the connection page, do not retry",
    );
    expect(sidekickScreenFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED", tool: "act" })).toContain(
      "Act on the screen",
    );
    // A companion newer than this gateway names a tool it has never heard of.
    expect(sidekickScreenFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED", tool: "camera" })).toContain(
      "have camera ticked",
    );
    expect(sidekickScreenFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED" })).toBe(
      "Sidekick on this computer does not have this tool ticked; ask the user to tick it on the connection page, do not retry",
    );
  });

  it("takes the tool out of the refusal's details, where the contract puts it", () => {
    expect(
      sidekickPayloadFailure({ ok: false, error: { code: "SIDEKICK_TOOL_NOT_GRANTED", details: { tool: "files" } } }),
    ).toContain("does not have Files ticked");
  });

  it("gives each other code its own next move", () => {
    expect(sidekickScreenFailureText({ code: "SIDEKICK_TARGET_NOT_FOUND" })).toContain(
      "list displays or windows again",
    );
    expect(sidekickScreenFailureText({ code: "SIDEKICK_DRIVER_UNAVAILABLE" })).toContain("not answering");
    expect(sidekickScreenFailureText({ code: "SIDEKICK_CAPTURE_FAILED" })).toContain("one retry is reasonable");
  });

  it("calls a missing driver helper an installation problem, not a permission", () => {
    // The bug this wording exists for. A Mac release shipped with no
    // sidekick-driver in the bundle, so the null driver answered every verb
    // with the path it had looked at, and the old sentence sent the owner to
    // Screen Recording -- a switch that was already on and could not have
    // helped. See engram, 2026-09-12.
    const missing = sidekickScreenFailureText({
      code: "SIDEKICK_DRIVER_UNAVAILABLE",
      message: "no sidekick-driver beside /Applications/Sidekick.app/Contents/MacOS/Sidekick",
    });
    expect(missing).toContain("has no desktop driver in it");
    expect(missing).toContain("installation problem and not a permission");
    expect(missing).toContain("(no sidekick-driver beside /Applications/Sidekick.app/Contents/MacOS/Sidekick)");
    expect(missing).not.toContain("Screen Recording");
    // The platform that has none at all reads the same way.
    expect(
      sidekickScreenFailureText({
        code: "SIDEKICK_DRIVER_UNAVAILABLE",
        message: "Sidekick has no desktop driver on linux",
      }),
    ).toContain("has no desktop driver in it");
    // A helper that is installed and went wrong is a fault, not an absence,
    // and still never a permission.
    const broken = sidekickScreenFailureText({
      code: "SIDEKICK_DRIVER_UNAVAILABLE",
      message: "the driver helper exited",
    });
    expect(broken).toContain("not answering");
    expect(broken).toContain("(the driver helper exited)");
    expect(broken).not.toContain("Screen Recording");
  });

  it("keeps the Screen Recording guidance for the refusal that is one", () => {
    // The driver has no distinct code for it: a denied grant arrives from
    // ScreenCaptureKit as SIDEKICK_CAPTURE_FAILED naming the call that was
    // refused (core/crates/driver-cua/src/mac/displays.rs).
    const refused = sidekickScreenFailureText({
      code: "SIDEKICK_CAPTURE_FAILED",
      message: "SCShareableContent::get: the user declined TCCs",
    });
    expect(refused).toContain("Screen Recording");
    expect(refused).toContain("(SCShareableContent::get: the user declined TCCs)");
    expect(
      sidekickScreenFailureText({ code: "SIDEKICK_CAPTURE_FAILED", message: "the window was minimised" }),
    ).toContain("one retry is reasonable");
  });

  it("passes a missing operating-system permission on in the computer's own words", () => {
    // The Mac driver now asks AXIsProcessTrusted() once a walk of an untrusted
    // process has come back empty, and answers SIDEKICK_PERMISSION_REQUIRED naming
    // the permission and where it is granted (Sidekick 0b070fe). The sentence goes
    // through whole: only the companion knows which permission and which
    // settings page, and rewording it here could only make it less exact.
    const said =
      "Sidekick needs the Accessibility permission to read this window. Grant it in System Settings > Privacy & Security > Accessibility, then try again.";
    const refused = sidekickScreenFailureText({ code: "SIDEKICK_PERMISSION_REQUIRED", message: said });
    expect(refused).toBe(`${said}; do not retry until the user says they have granted it`);
    expect(refused).toContain("Accessibility");
    // Not the driver's installation wording: a permission is exactly what that
    // sentence exists to deny, and sending somebody to reinstall over a
    // checkbox is the loop this code was added to end.
    expect(refused).not.toContain("installation problem");
    expect(refused).not.toContain("Screen Recording");
  });

  it("still refuses to invent the permission when the computer named none", () => {
    const quiet = sidekickScreenFailureText({ code: "SIDEKICK_PERMISSION_REQUIRED" });
    expect(quiet).toContain("did not say which");
    expect(quiet).toContain("do not retry until they say they have granted it");
    expect(quiet, "no permission the gateway guessed at").not.toContain("Accessibility");
  });

  it("keeps what the computer said as detail", () => {
    expect(sidekickScreenFailureText({ code: "SIDEKICK_TARGET_NOT_FOUND", message: "window 44 closed" })).toContain(
      "(window 44 closed)",
    );
  });

  it("passes an unrecognised SIDEKICK_ code through and ignores anything else", () => {
    expect(sidekickScreenFailureText({ code: "SIDEKICK_SOMETHING_NEW", message: "nope" })).toBe("nope");
    expect(sidekickScreenFailureText({ code: "ETIMEDOUT" })).toBeNull();
    expect(sidekickScreenFailureText({})).toBeNull();
  });

  it("reads a refusal out of the payload and leaves a good capture alone", () => {
    expect(sidekickPayloadFailure({ ok: false, error: { code: "SIDEKICK_MODE_REFUSED" } }, "Observe only")).toContain(
      "is in Observe only",
    );
    expect(sidekickPayloadFailure({ format: "png", base64: ONE_PIXEL_PNG, width: 1, height: 1 })).toBeNull();
    expect(sidekickPayloadFailure({ ok: true })).toBeNull();
  });

  it("reads a refusal out of a thrown gateway message", () => {
    expect(sidekickMessageFailure("node.invoke failed: SIDEKICK_MODE_REFUSED", "Change things")).toContain(
      "is in Change things",
    );
    expect(sidekickMessageFailure("connection closed")).toBeNull();
  });

  it("keeps the computer's reason when the refusal arrives as a thrown error", () => {
    // The gateway flattens a node's refusal into "<code>: <message>"
    // (gateway/server-methods/nodes.helpers.ts). Reading only the code out of
    // it is what left today's refusal with no detail at all while the driver
    // had named the file it could not find.
    const thrown = sidekickMessageFailure(
      "SIDEKICK_DRIVER_UNAVAILABLE: no sidekick-driver beside /Applications/Sidekick.app/Contents/MacOS/Sidekick",
    );
    expect(thrown).toContain("(no sidekick-driver beside /Applications/Sidekick.app/Contents/MacOS/Sidekick)");
    expect(thrown).toContain("has no desktop driver in it");
    // The two paths must read the same. This is the same refusal in the shape
    // it takes when it comes back inside the payload instead.
    expect(
      sidekickPayloadFailure({
        ok: false,
        error: {
          code: "SIDEKICK_DRIVER_UNAVAILABLE",
          message: "no sidekick-driver beside /Applications/Sidekick.app/Contents/MacOS/Sidekick",
        },
      }),
    ).toBe(thrown);
  });

  it("takes the reason apart only at the joint the gateway made", () => {
    // The match has to come from the string it is read out of: the index is
    // where the slice starts.
    const detail = (text: string) => sidekickDetailInMessage(text, text.match(/SIDEKICK_[A-Z_]+/) as RegExpMatchArray);
    const said = "no sidekick-driver beside /Applications/Sidekick.app/Contents/MacOS/Sidekick";
    expect(detail(`SIDEKICK_DRIVER_UNAVAILABLE: ${said}`)).toBe(said);
    // A code with nothing after it is an absence, not an empty parenthesis in
    // the sentence.
    expect(detail("SIDEKICK_MODE_REFUSED")).toBeUndefined();
    expect(detail("node.invoke failed: SIDEKICK_MODE_REFUSED")).toBeUndefined();
    // Whatever else follows the code is kept as it stands; only the joint goes.
    expect(detail("SIDEKICK_CAPTURE_FAILED the window went away")).toBe("the window went away");
  });
});

describe("undeclaredCommandMessage", () => {
  it("says the computer does not offer the capability", () => {
    expect(undeclaredCommandMessage({ nodeId: "pc-1", commands: ["shell.run"] }, SCREEN_CAPTURE_COMMAND)).toBe(
      "this computer does not offer screen capture; it may be an older Sidekick or a headless node",
    );
    expect(undeclaredCommandMessage({ nodeId: "pc-1", commands: ["shell.run"] }, SCREEN_RECORD_COMMAND)).toBe(
      "this computer does not offer screen recording; it may be an older Sidekick or a headless node",
    );
  });

  it("stays quiet when the verb is declared", () => {
    expect(
      undeclaredCommandMessage({ nodeId: "pc-1", commands: [SCREEN_CAPTURE_COMMAND] }, SCREEN_CAPTURE_COMMAND),
    ).toBeNull();
  });

  it("does not read silence as a denial", () => {
    expect(undeclaredCommandMessage({ nodeId: "pc-1" }, SCREEN_CAPTURE_COMMAND)).toBeNull();
    expect(undeclaredCommandMessage({ nodeId: "pc-1", commands: [] }, SCREEN_CAPTURE_COMMAND)).toBeNull();
  });
});

describe("screen capture files", () => {
  it("names the file after the CLI and writes a real PNG", async () => {
    const tmpDir = await makeTmpDir();
    const filePath = screenCaptureTempPath({ ext: "png", tmpDir, id: "abc" });
    expect(filePath).toBe(path.join(tmpDir, "1p-screen-capture-abc.png"));

    const written = await writeScreenCapturePayloadToFile(filePath, ONE_PIXEL_PNG);
    expect(written.path).toBe(filePath);

    const bytes = await fs.readFile(filePath);
    expect(bytes.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(bytes.length).toBe(written.bytes);
  });
});

describe("retired Easy Rider refusal codes and driver names", () => {
  it("ignores RIDER_* codes and easy-rider-driver helper wording while keeping SIDEKICK_* working", () => {
    expect(sidekickRefusalCode("SIDEKICK_MODE_REFUSED")).toBe("SIDEKICK_MODE_REFUSED");
    expect(sidekickRefusalCode("RIDER_MODE_REFUSED")).toBeUndefined();
    expect(sidekickCodeInMessage("SIDEKICK_STOPPED: y")?.[0]).toBe("SIDEKICK_STOPPED");
    expect(sidekickCodeInMessage("x RIDER_PAUSED_BY_USER: y")).toBeNull();
    expect(sidekickMessageFailure("node invoke failed: RIDER_TOOL_NOT_GRANTED: off", "Control")).toBeNull();
    expect(isSidekickStaleElementRefusal("SIDEKICK_STALE_ELEMENT: token 4 is gone")).toBe(true);
    expect(isSidekickStaleElementRefusal("RIDER_STALE_ELEMENT: token 4 is gone")).toBe(false);
    expect(isSidekickRefusalCode("SIDEKICK_PAUSED_BY_USER")).toBe(true);
    expect(isSidekickRefusalCode("RIDER_PAUSED_BY_USER")).toBe(false);
    expect(parseNodeShellRunResult({ ok: false, error: { code: "RIDER_MODE_REFUSED" } })?.error?.code).toBe(
      "RIDER_MODE_REFUSED",
    );

    const noSidekickDriver = sidekickScreenFailureText({
      code: "SIDEKICK_DRIVER_UNAVAILABLE",
      message: "no sidekick-driver.exe beside C:\\Program Files\\Sidekick\\Sidekick.exe",
    })?.replace(/ \(.*\)/u, "");
    const fault = sidekickScreenFailureText({
      code: "SIDEKICK_DRIVER_UNAVAILABLE",
      message: "the helper stopped listening",
    })?.replace(/ \(.*\)/u, "");
    const oldDriverName = sidekickScreenFailureText({
      code: "SIDEKICK_DRIVER_UNAVAILABLE",
      message: "no easy-rider-driver beside /Applications/Easy Rider.app/Contents/MacOS/Easy Rider",
    })?.replace(/ \(.*\)/u, "");
    expect(noSidekickDriver).not.toBe(fault);
    expect(oldDriverName).toBe(fault);
  });
});
