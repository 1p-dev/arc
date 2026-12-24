import { describe, expect, it } from "vitest";
import { resolveExecHostRouting } from "../agents/bash-tools.exec-host-routing.js";
import { declaresVaultSubstitute, prepareNodeShellSecrets } from "../agents/bash-tools.exec-node-shell-vault.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  NODE_BROWSER_CDP_COMMAND,
  NODE_BROWSER_PROXY_COMMAND,
  NODE_OBSERVE_COMMANDS,
  NODE_SHELL_CLOSE_COMMAND,
  NODE_SHELL_COMMANDS,
  NODE_SHELL_RUN_COMMAND,
} from "../infra/node-commands.js";
import {
  isSidekickBrowserSurfaceNode,
  readSidekickSurfaceFromCaps,
  SIDEKICK_ACCOUNT_CAP_PREFIX,
  SIDEKICK_BROWSER_ABSENT_CLIENT_FIELDS,
  SIDEKICK_BROWSER_LOWEST_MODE_BY_TOOL,
  SIDEKICK_BROWSER_MODES,
  SIDEKICK_BROWSER_TOOLS,
  SIDEKICK_BROWSER_CDP_VERB,
  SIDEKICK_BROWSER_PROXY_VERB,
  SIDEKICK_BROWSER_TOOLS_BY_MODE,
  SIDEKICK_BROWSER_VERBS,
  SIDEKICK_CDP_EVENT,
  SIDEKICK_CLIENT,
  SIDEKICK_DEFAULT_NODE_HOST_POLICY,
  SIDEKICK_DEFAULT_SURFACE,
  SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES,
  SIDEKICK_DESKTOP_PLATFORMS,
  SIDEKICK_FILE_ACCESS,
  SIDEKICK_FILES_ALL_CAP_PREFIX,
  SIDEKICK_FILES_CAP_PREFIX,
  SIDEKICK_GATEWAY_METHODS,
  SIDEKICK_CAPTURE_SHAPE_CAP,
  SIDEKICK_INPUT_BATCHED_CAP,
  SIDEKICK_INPUT_CAPTURE_CAP,
  SIDEKICK_INPUT_COMMON_PARAMS,
  SIDEKICK_INPUT_PARAMS_BY_VERB,
  SIDEKICK_INPUT_PATH_CAP,
  SIDEKICK_INPUT_REPLACE_CAP,
  SIDEKICK_INPUT_STRICT_CAP,
  SIDEKICK_LEGACY_MODE_ALIASES,
  SIDEKICK_MODE_CAP_PREFIX,
  SIDEKICK_MODES,
  SIDEKICK_MODES_BY_SURFACE,
  SIDEKICK_SHELL_CAP_PREFIX,
  SIDEKICK_SUDO_CAP_PREFIX,
  SIDEKICK_SUDO_STATES,
  SIDEKICK_SURFACE_CAP_PREFIX,
  SIDEKICK_SURFACES,
  SIDEKICK_TOOL_CAP_PREFIX,
  SIDEKICK_TOOLS,
  SIDEKICK_TOOLS_BY_MODE,
  SIDEKICK_TOOLS_BY_SURFACE,
  SIDEKICK_VAULT_SUBSTITUTE_CAP,
  SIDEKICK_VERBS,
  SIDEKICK_VERBS_BY_TOOL,
  SIDEKICK_VERBS_NEEDING_FULL_ACCESS,
  SIDEKICK_WINDOWS_OWNER_CAP,
  sidekickLowestModeForVerb,
  sidekickToolForVerb,
} from "../infra/sidekick-contract.js";
import {
  parseSidekickMode,
  readSidekickAllFilesAccessFromCaps,
  readSidekickFileGrantsFromCaps,
  readSidekickModeFromCaps,
  readSidekickToolsFromCaps,
  sidekickCapsAdmitShell,
} from "../infra/sidekick-mode.js";
import {
  readSidekickProcessStreamLimitFromCaps,
  SIDEKICK_PROCESS_OPEN_KEYS_CAP,
  SIDEKICK_PROCESS_STREAM_CAP,
  SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX,
  SIDEKICK_PROCESS_STREAM_RELAY_CAP,
  SIDEKICK_PROCESS_STREAM_VERBS,
  sidekickNodeServesProcessStreamOpenKeys,
} from "../infra/sidekick-process-stream.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import {
  DEVICE_HARDWARE_MAX_CHARS,
  normalizeDeviceHardware,
  normalizeDeviceMachineId,
} from "./device-metadata-normalization.js";
import { isDualRoleMethod, isNodeRoleMethod } from "./method-scopes.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "./node-command-policy.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { validateConnectParams } from "./protocol/index.js";
import { isRoleAuthorizedForMethod, parseGatewayRole } from "./role-policy.js";

/**
 * The five gates a Sidekick verb passes, held against the one contract.
 *
 * Each is maintained in its own file, and each was hit on its own day: the
 * connect schema fields, the node role's method allowlist, the per-platform
 * command allowlist, exec host routing and the Vault node guard. A verb added
 * to four of them and missed in the fifth does not look like a missing entry to
 * the operator, it looks like a broken companion, so every assertion here names
 * the gate it is guarding.
 *
 * The companion's side of the same contract is pinned in the sidekick
 * repository by `core/crates/core/tests/contract.rs`. Both change together.
 */

const GATE_CONNECT = "gate 1 (connect schema: gateway/protocol/schema/frames.ts)";
const GATE_ROLE = "gate 2 (node role methods: gateway/method-scopes.ts, role-policy.ts)";
const GATE_COMMANDS = "gate 3 (per-platform command allowlist: gateway/node-command-policy.ts)";
const GATE_HOST = "gate 4 (exec host routing: agents/bash-tools.exec-host-routing.ts)";
const GATE_VAULT = "gate 5 (Vault node guard: agents/bash-tools.exec-node-shell-vault.ts)";

const EMPTY_CONFIG: PlayerOneConfig = {};

/** Node metadata as it reaches the policy, for every platform a companion runs on. */
const DESKTOP_NODES = SIDEKICK_DESKTOP_PLATFORMS.map((id) => ({
  id,
  platform: SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES[id],
  deviceFamily: "desktop",
}));

/** Everything a companion is not. None of these may be sent a Sidekick verb. */
const NOT_DESKTOP = [
  { id: "ios", platform: "ios 26.0", deviceFamily: "iPhone" },
  { id: "android", platform: "android 16", deviceFamily: "Android" },
  { id: "unknown", platform: "totally-unheard-of", deviceFamily: "" },
  { id: "absent", platform: undefined, deviceFamily: undefined },
];

function connectParamsFromSidekickCore(overrides: Record<string, unknown> = {}) {
  // The shape `ClientConfig` produces in the Sidekick core, field for field:
  // core/crates/gateway/src/driver/connect_params.rs.
  return {
    minProtocol: 3,
    maxProtocol: 3,
    client: {
      id: SIDEKICK_CLIENT.id,
      displayName: "Frank's PC",
      version: "0.1.0",
      platform: SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES.windows,
      deviceFamily: "desktop",
      mode: SIDEKICK_CLIENT.mode,
    },
    caps: [SIDEKICK_VAULT_SUBSTITUTE_CAP, `${SIDEKICK_MODE_CAP_PREFIX}full-access`],
    commands: [...SIDEKICK_VERBS],
    role: SIDEKICK_CLIENT.role,
    scopes: [],
    device: {
      id: "device-1",
      publicKey: "cHVibGlj",
      signature: "c2ln",
      signedAt: 1_757_000_000_000,
      nonce: "nonce-1",
    },
    auth: { bootstrapToken: "boot-1" },
    ...overrides,
  };
}

describe("the Sidekick contract", () => {
  it("has four modes, in the order the connection page lists them", () => {
    // The operator ruling of 2026-09-07 (private-repo/1p/plans/sidekick/PLAN.md section 6):
    // Off, Observe only, Change things and Full access. There is no Advanced
    // access mode any more, and the wire spellings of the four that remain did
    // not move -- `control` is what Change things sends.
    expect([...SIDEKICK_MODES]).toEqual(["off", "observe", "control", "full-access"]);
    expect(SIDEKICK_MODES, "Advanced access is not a mode").not.toContain("advanced");
  });

  it("reads a companion from before the ruling as Change things", () => {
    // An installed app still sends `sidekick.mode:advanced`, and it meant exactly
    // what Change things means: the ticks it carries decide. Delete the alias
    // once the installed app is past this change.
    expect(SIDEKICK_LEGACY_MODE_ALIASES.advanced).toBe("control");
    expect(parseSidekickMode("advanced"), "an older companion is not an unknown mode").toBe("control");
    expect(readSidekickModeFromCaps([`${SIDEKICK_MODE_CAP_PREFIX}advanced`, `${SIDEKICK_TOOL_CAP_PREFIX}files`])).toBe(
      "control",
    );
    expect(
      readSidekickToolsFromCaps([`${SIDEKICK_MODE_CAP_PREFIX}advanced`, `${SIDEKICK_TOOL_CAP_PREFIX}files`]),
      "the ticks it carries come with it",
    ).toEqual(["files"]);
  });

  it("lists every verb it serves under exactly one tool", () => {
    // By tool rather than by mode since the ruling: a tick admits a verb, and
    // the mode only says which ticks may be offered.
    const grouped = SIDEKICK_TOOLS.flatMap((tool) => [...SIDEKICK_VERBS_BY_TOOL[tool]]);
    expect(new Set(grouped).size, "a verb belongs to one tool, not two").toBe(grouped.length);
    expect(SIDEKICK_VERBS.toSorted()).toEqual(grouped.toSorted());
    expect([...SIDEKICK_VERBS_BY_TOOL.screen]).toEqual([
      "screen.displays",
      "screen.capture",
      "windows.list",
      "ui.snapshot",
      "ui.verify",
    ]);
    expect([...SIDEKICK_VERBS_BY_TOOL.act]).toEqual([
      "input.click",
      "input.type",
      "input.key",
      "input.scroll",
      "input.drag",
    ]);
    expect([...SIDEKICK_VERBS_BY_TOOL.shell]).toEqual([
      "shell.run",
      "shell.close",
      "process.stream.open",
      "process.stream.write",
      "process.stream.close",
      "process.stream.kill",
      "process.stream.key.put",
      "process.stream.key.remove",
      "process.stream.relay.write",
      "process.stream.relay.close",
    ]);
    expect([...SIDEKICK_VERBS_BY_TOOL.files]).toEqual(["fs.list", "fs.stat", "fs.read", "fs.write"]);
  });

  it("puts the element snapshot and ui.verify in the seeing set", () => {
    // They read the screen through the accessibility tree and change nothing,
    // so Observe only admits them (ruling 2026-09-07: they moved out of the
    // acting set). A companion that refuses them below Change things, or a
    // gateway that says they need it, is the drift this pins.
    for (const verb of ["ui.snapshot", "ui.verify"]) {
      expect(SIDEKICK_VERBS_BY_TOOL.screen, `${verb} is a seeing verb`).toContain(verb);
      expect(sidekickLowestModeForVerb(verb)).toBe("observe");
    }
    for (const verb of SIDEKICK_VERBS_BY_TOOL.act) {
      expect(sidekickLowestModeForVerb(verb), `${verb} acts on the screen`).toBe("control");
    }
  });

  it("says which tools each mode may offer", () => {
    expect(SIDEKICK_TOOLS_BY_MODE.off, "Off admits nothing").toEqual([]);
    expect(SIDEKICK_TOOLS_BY_MODE.observe, "Observe only shows the options that read").toEqual(["screen", "files"]);
    expect(SIDEKICK_TOOLS_BY_MODE.control, "Change things shows every option").toEqual([
      "screen",
      "act",
      "shell",
      "files",
    ]);
    expect(SIDEKICK_TOOLS_BY_MODE["full-access"], "Full access has everything on").toEqual([
      "screen",
      "act",
      "shell",
      "files",
    ]);
  });

  it("admits the Files reads in Observe only and holds fs.write back", () => {
    // A folder granted read-write in Change things is read-only while Observe
    // only is chosen -- no read/write choice is offered there at all -- so the
    // write is the one Files verb that needs the higher mode.
    for (const verb of ["fs.list", "fs.stat", "fs.read"]) {
      expect(sidekickLowestModeForVerb(verb), `${verb} reads`).toBe("observe");
    }
    expect(sidekickLowestModeForVerb("fs.write"), "a write needs Change things").toBe("control");
    for (const verb of SIDEKICK_VERBS_BY_TOOL.files) {
      expect(SIDEKICK_VERBS, `${verb} is served by every companion, whatever mode it is in`).toContain(verb);
    }
  });

  it("holds the process stream to Full access, beside the shell it is filed with", () => {
    // The companion's `ModeGate::required_mode` and `CONTRACT_VERBS_NEEDING_FULL_ACCESS` in
    // `core/crates/core/tests/contract.rs`: Change things with every box ticked is still refused them.
    expect([...SIDEKICK_VERBS_NEEDING_FULL_ACCESS]).toEqual([
      "process.stream.open",
      "process.stream.write",
      "process.stream.close",
      "process.stream.kill",
      "process.stream.key.put",
      "process.stream.key.remove",
      "process.stream.relay.write",
      "process.stream.relay.close",
    ]);
    for (const verb of SIDEKICK_VERBS_NEEDING_FULL_ACCESS) {
      expect(sidekickToolForVerb(verb)).toBe("shell");
      expect(sidekickLowestModeForVerb(verb)).toBe("full-access");
    }
    expect(SIDEKICK_PROCESS_STREAM_CAP).toBe("sidekick.process:stream");
    expect(SIDEKICK_PROCESS_STREAM_CAP.startsWith(SIDEKICK_MODE_CAP_PREFIX)).toBe(false);
    // The companion's `CAP_PROCESS_RELAY` (`core/crates/mode/src/lib.rs`): a build fact, sent in every mode.
    expect(SIDEKICK_PROCESS_STREAM_RELAY_CAP).toBe("sidekick.process:relay");
    expect(SIDEKICK_PROCESS_STREAM_RELAY_CAP.startsWith(SIDEKICK_MODE_CAP_PREFIX)).toBe(false);
    // The companion's `CAP_PROCESS_OPEN_KEYS` (`core/crates/mode/src/lib.rs`): pre-spawn keys on `process.stream.open`.
    expect(SIDEKICK_PROCESS_OPEN_KEYS_CAP).toBe("sidekick.process:open-keys");
    expect(SIDEKICK_PROCESS_OPEN_KEYS_CAP.startsWith(SIDEKICK_MODE_CAP_PREFIX)).toBe(false);
    expect(
      sidekickNodeServesProcessStreamOpenKeys({
        caps: [SIDEKICK_PROCESS_STREAM_CAP, SIDEKICK_PROCESS_OPEN_KEYS_CAP],
        commands: [...SIDEKICK_PROCESS_STREAM_VERBS],
      }),
    ).toBe(true);
    expect(
      sidekickNodeServesProcessStreamOpenKeys({
        caps: [SIDEKICK_PROCESS_STREAM_CAP],
        commands: [...SIDEKICK_PROCESS_STREAM_VERBS],
      }),
    ).toBe(false);
    expect(
      sidekickNodeServesProcessStreamOpenKeys({
        caps: [SIDEKICK_PROCESS_OPEN_KEYS_CAP],
        commands: [...SIDEKICK_PROCESS_STREAM_VERBS],
      }),
    ).toBe(false);
    expect(
      sidekickNodeServesProcessStreamOpenKeys({
        caps: [SIDEKICK_PROCESS_STREAM_CAP, SIDEKICK_PROCESS_OPEN_KEYS_CAP],
        commands: ["process.stream.open"],
      }),
    ).toBe(false);
    // Per-connection process stream limit cap (`sidekick.process:stream-limit:<N>`), bounded to [1, 256].
    expect(SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX).toBe("sidekick.process:stream-limit:");
    expect(SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX.startsWith(SIDEKICK_MODE_CAP_PREFIX)).toBe(false);
    expect(readSidekickProcessStreamLimitFromCaps([`${SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX}48`])).toBe(48);
    expect(readSidekickProcessStreamLimitFromCaps([`${SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX}0`])).toBeUndefined();
    expect(readSidekickProcessStreamLimitFromCaps([`${SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX}257`])).toBeUndefined();
    expect(readSidekickProcessStreamLimitFromCaps([`${SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX}048`])).toBeUndefined();
  });

  it("needs Change things or Full access for a shell, and the tick decides", () => {
    const shellVerbs = SIDEKICK_VERBS_BY_TOOL.shell.filter(
      (verb) => !(SIDEKICK_VERBS_NEEDING_FULL_ACCESS as readonly string[]).includes(verb),
    );
    expect(shellVerbs).toEqual(["shell.run", "shell.close"]);
    for (const verb of shellVerbs) {
      expect(sidekickLowestModeForVerb(verb)).toBe("control");
    }
    // The mode is only half the answer: in Change things the person has to have
    // ticked Run commands, and in Full access there is nothing to tick.
    expect(sidekickCapsAdmitShell([`${SIDEKICK_MODE_CAP_PREFIX}full-access`])).toBe(true);
    expect(sidekickCapsAdmitShell([`${SIDEKICK_MODE_CAP_PREFIX}control`, `${SIDEKICK_TOOL_CAP_PREFIX}shell`])).toBe(
      true,
    );
    expect(
      sidekickCapsAdmitShell([`${SIDEKICK_MODE_CAP_PREFIX}control`, `${SIDEKICK_TOOL_CAP_PREFIX}screen`]),
      "Change things without Run commands ticked runs nothing",
    ).toBe(false);
    expect(sidekickCapsAdmitShell([`${SIDEKICK_MODE_CAP_PREFIX}observe`, `${SIDEKICK_TOOL_CAP_PREFIX}shell`])).toBe(
      false,
    );
    expect(sidekickCapsAdmitShell([`${SIDEKICK_MODE_CAP_PREFIX}off`])).toBe(false);
    // Silence is not a denial: an older companion reports no mode and its own
    // gate answers.
    expect(sidekickCapsAdmitShell([])).toBe(true);
  });

  it("names the capabilities a companion reports its ticks and its grants in", () => {
    // These ride in `caps` for the same reason the mode does: the connect frame
    // is closed to extra fields, so a field named for them cannot exist. The
    // ticks now arrive for Observe only and Change things both, since a mode no
    // longer says what it admits by its name alone.
    expect(SIDEKICK_FILES_CAP_PREFIX).toBe("sidekick.files:");
    expect(SIDEKICK_TOOL_CAP_PREFIX).toBe("sidekick.tool:");
    expect([...SIDEKICK_TOOLS]).toEqual(["screen", "act", "shell", "files"]);
    expect([...SIDEKICK_FILE_ACCESS]).toEqual(["r", "rw"]);
  });

  it("puts Full access's whole-machine reach in a sibling prefix, not under the folder one", () => {
    // The `.` where the folder prefix has a `:` is the entire compatibility
    // mechanism, so it is pinned rather than left to a reading of the string.
    // A gateway that knows only `sidekick.files:` must ignore `sidekick.files.all:rw`
    // outright: reading it as a grant would render a folder called
    // "everything", and an agent would plan paths inside it.
    expect(SIDEKICK_FILES_ALL_CAP_PREFIX).toBe("sidekick.files.all:");
    expect(`${SIDEKICK_FILES_ALL_CAP_PREFIX}rw`.startsWith(SIDEKICK_FILES_CAP_PREFIX)).toBe(false);
    expect(SIDEKICK_FILES_ALL_CAP_PREFIX.startsWith(SIDEKICK_FILES_CAP_PREFIX)).toBe(false);
    expect(readSidekickFileGrantsFromCaps([`${SIDEKICK_FILES_ALL_CAP_PREFIX}rw`]), "it is not a folder").toEqual([]);
    // And the reverse, so neither reader can grow into the other's caps.
    expect(readSidekickAllFilesAccessFromCaps([`${SIDEKICK_FILES_CAP_PREFIX}rw:Documents`])).toBeUndefined();
  });

  it("names the account and the sudo state a Linux server reports, in prefixes of their own", () => {
    // Descriptive, as the shell is: the standing line reads them and nothing
    // else does. The core's copy is `core/crates/core/tests/contract.rs`.
    expect(SIDEKICK_ACCOUNT_CAP_PREFIX).toBe("sidekick.account:");
    expect(SIDEKICK_SUDO_CAP_PREFIX).toBe("sidekick.sudo:");
    expect([...SIDEKICK_SUDO_STATES]).toEqual(["all", "some", "none"]);
    const prefixes = [SIDEKICK_SHELL_CAP_PREFIX, SIDEKICK_ACCOUNT_CAP_PREFIX, SIDEKICK_SUDO_CAP_PREFIX];
    for (const prefix of prefixes) {
      for (const other of prefixes.filter((candidate) => candidate !== prefix)) {
        expect(prefix.startsWith(other), `${prefix} reads as ${other}`).toBe(false);
      }
    }
  });

  it("names the feature caps a companion's build advertises, as Sidekick 1.1.0 spells them", () => {
    // The core's copy is `CAP_INPUT_*` and `CAP_WINDOWS_OWNER` in `core/crates/mode/src/lib.rs`, pinned by
    // `core/crates/core/tests/contract.rs`.
    expect(SIDEKICK_INPUT_PATH_CAP).toBe("sidekick.input:path");
    expect(SIDEKICK_INPUT_REPLACE_CAP).toBe("sidekick.input:replace");
    expect(SIDEKICK_INPUT_BATCHED_CAP).toBe("sidekick.input:batched");
    expect(SIDEKICK_INPUT_STRICT_CAP).toBe("sidekick.input:strict");
    expect(SIDEKICK_WINDOWS_OWNER_CAP).toBe("sidekick.windows:owner");
  });

  it("names the capture caps as the 1.1.1 contract spells them", () => {
    // Sidekick's `docs/capture-shape-2026-11-15.md` (ae8132d) fixes both names; the browser extension announces
    // the shape cap too (`SIDEKICK_BROWSER_FEATURE_CAPS` in `browser/chromium/src/access/contract.ts`).
    expect(SIDEKICK_CAPTURE_SHAPE_CAP).toBe("sidekick.capture:shape");
    expect(SIDEKICK_INPUT_CAPTURE_CAP).toBe("sidekick.input:capture");
  });

  it("names exactly the input params a strict companion accepts, verb by verb", () => {
    // Sidekick's `INPUT_COMMON_FIELDS` and `INPUT_VERB_FIELDS` (`core/crates/dispatch/src/control.rs`), as 1.1.0
    // ships them, with 1.1.1's `capture` on the two verbs that take points. A companion advertising `sidekick.input:strict` refuses anything else, so a param Player One
    // starts sending is added on both sides together; `nodes-tool.control.test.ts` holds the tool's calls to it.
    expect([...SIDEKICK_INPUT_COMMON_PARAMS]).toEqual(["window", "background", "takeover", "batched"]);
    expect(SIDEKICK_INPUT_PARAMS_BY_VERB).toEqual({
      "input.click": ["element", "x", "y", "button", "capture"],
      "input.type": ["text", "element", "replace"],
      "input.key": ["keys"],
      "input.scroll": ["dx", "dy"],
      "input.drag": ["from", "to", "path", "button", "durationMs", "capture"],
    });
    expect(Object.keys(SIDEKICK_INPUT_PARAMS_BY_VERB)).toEqual([...SIDEKICK_VERBS_BY_TOOL.act]);
  });

  it("is the source the node command constants read from", () => {
    expect([...NODE_SHELL_COMMANDS]).toEqual([...SIDEKICK_VERBS_BY_TOOL.shell]);
    expect([...NODE_OBSERVE_COMMANDS]).toEqual([...SIDEKICK_VERBS_BY_TOOL.screen]);
    expect(SIDEKICK_VERBS_BY_TOOL.shell).toContain(NODE_SHELL_RUN_COMMAND);
    expect(SIDEKICK_VERBS_BY_TOOL.shell).toContain(NODE_SHELL_CLOSE_COMMAND);
  });
});

describe(GATE_CONNECT, () => {
  it("accepts the connect frame the Sidekick core builds", () => {
    const ok = validateConnectParams(connectParamsFromSidekickCore());
    expect(validateConnectParams.errors ?? [], `${GATE_CONNECT}: the companion's connect frame must validate`).toEqual(
      [],
    );
    expect(ok, `${GATE_CONNECT}: the companion's connect frame must validate`).toBe(true);
  });

  it("knows the client id, mode and role a companion declares", () => {
    expect(SIDEKICK_CLIENT.id, `${GATE_CONNECT}: client id`).toBe(GATEWAY_CLIENT_IDS.NODE_HOST);
    expect(SIDEKICK_CLIENT.mode, `${GATE_CONNECT}: client mode`).toBe(GATEWAY_CLIENT_MODES.NODE);
    expect(parseGatewayRole(SIDEKICK_CLIENT.role), `${GATE_CONNECT}: role`).toBe("node");
  });

  it("carries the caps and every verb without a schema field of their own", () => {
    // The frame is `additionalProperties: false`, which is why the mode rides
    // in `caps` rather than in a field named for it. A field invented for the
    // mode is refused here, and that refusal is the whole reason for the
    // capability prefix.
    for (const platform of DESKTOP_NODES) {
      const ok = validateConnectParams(
        connectParamsFromSidekickCore({
          client: { ...connectParamsFromSidekickCore().client, platform: platform.platform },
        }),
      );
      expect(ok, `${GATE_CONNECT}: ${platform.platform}`).toBe(true);
    }
    expect(
      validateConnectParams(connectParamsFromSidekickCore({ sidekickMode: "full-access" })),
      `${GATE_CONNECT}: the frame is closed, so the mode must travel in caps`,
    ).toBe(false);
  });

  it("takes the machine a companion says it is, whatever it says", () => {
    // Operator ruling 2026-09-11: the companion tells the instance what machine
    // it is, "like an M5 Mac", and the agent reads it. `client.hardware` is the
    // field, and it is a plain string in the schema on purpose -- a blank or an
    // absurd phrase costs a companion the phrase, never its connection, because
    // an unreachable computer is a far worse outcome than a missing sentence.
    // The Sidekick core adds `hardware` to its own `ClientInfo` next; the schema
    // has to be there first or that frame is refused outright.
    const base = connectParamsFromSidekickCore();
    for (const hardware of ["MacBook Air (Mac15,12), Apple M3, 16 GB", "", "M".repeat(400)]) {
      const ok = validateConnectParams({ ...base, client: { ...base.client, hardware } });
      expect(validateConnectParams.errors ?? [], `${GATE_CONNECT}: hardware "${hardware.slice(0, 20)}"`).toEqual([]);
      expect(ok, `${GATE_CONNECT}: hardware "${hardware.slice(0, 20)}"`).toBe(true);
    }
    // The client object is the one place the frame is open (0b910d6b4): a field
    // a NEWER companion sends, `hardware` itself on an instance built before it,
    // must not sign that companion out. So a field beside it is admitted and
    // ignored; the frame itself stays closed, which the sidekickMode refusal above
    // proves, and version and mode are still validated inside the object.
    expect(
      validateConnectParams({ ...base, client: { ...base.client, hardwareDetails: "Apple M3" } }),
      `${GATE_CONNECT}: a field inside client that this instance does not know is admitted`,
    ).toBe(true);
    expect(
      validateConnectParams({ ...base, client: { ...base.client, mode: "no-such-mode" } }),
      `${GATE_CONNECT}: the client object still validates what it knows`,
    ).toBe(false);
  });

  it("normalizes the claimed machine to one capped line, or drops it", () => {
    // This is the whole validation: the phrase goes into the agent's prompt
    // verbatim, so nothing else stands between a companion and the prefix.
    expect(normalizeDeviceHardware(" MacBook Air (Mac15,12),\n Apple M3, 16 GB ")).toBe(
      "MacBook Air (Mac15,12), Apple M3, 16 GB",
    );
    expect(normalizeDeviceHardware("Dell XPS\u200b 15\t9530"), "zero-width and tabs go").toBe("Dell XPS 15 9530");
    expect(normalizeDeviceHardware("M".repeat(400))).toHaveLength(DEVICE_HARDWARE_MAX_CHARS);
    for (const nothing of ["", "   ", "\n\t", 42, null, undefined, { hardware: "Apple M3" }]) {
      expect(normalizeDeviceHardware(nothing), `dropped: ${JSON.stringify(nothing)}`).toBeUndefined();
    }
  });

  it("takes the hashed machine a companion says it is on, and refuses nothing for it", () => {
    // The reinstall duplicate (mai, 2026-09-11): a fresh keypair on the same PC
    // makes a second row, and `client.machineId` is what connects the two. A
    // plain string in the schema for the same reason as `hardware` -- a
    // companion that computes the hash wrongly loses the hint, never its
    // connection -- so even nonsense has to pass the frame gate here.
    const base = connectParamsFromSidekickCore();
    for (const machineId of ["b".repeat(64), "", "not-a-hash", "B".repeat(64)]) {
      const ok = validateConnectParams({ ...base, client: { ...base.client, machineId } });
      expect(validateConnectParams.errors ?? [], `${GATE_CONNECT}: machineId "${machineId.slice(0, 12)}"`).toEqual([]);
      expect(ok, `${GATE_CONNECT}: machineId "${machineId.slice(0, 12)}"`).toBe(true);
    }
    // A frame may carry both machine fields at once: the Sidekick sends the phrase
    // a person reads and the hash the runtime compares, and they are unrelated.
    expect(
      validateConnectParams({
        ...base,
        client: {
          ...base.client,
          hardware: "Dell XPS 15 9530, Intel Core i7-13700H, 32 GB",
          machineId: "c".repeat(64),
        },
      }),
      `${GATE_CONNECT}: hardware and machineId together`,
    ).toBe(true);
  });

  it("keeps only a 64-character lowercase hex machine id, and drops everything else", () => {
    // The shape IS the validation. The value is only ever compared against
    // other machine ids, so a string built any other way could never match one
    // honestly -- it would only match itself, and turn "same machine" into
    // "same string". Case and surrounding space are the companion's spelling,
    // not a different machine, so they are normalized rather than refused.
    const digest = "a3f1".repeat(16);
    expect(digest).toHaveLength(64);
    expect(normalizeDeviceMachineId(digest)).toBe(digest);
    expect(normalizeDeviceMachineId(`  ${digest.toUpperCase()}  `), "case and space are spelling").toBe(digest);
    for (const nothing of [
      "",
      "   ",
      digest.slice(0, 63),
      `${digest}0`,
      `${digest.slice(0, 63)}g`,
      "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08".replace("a08", "a0-"),
      "550e8400-e29b-41d4-a716-446655440000",
      42,
      null,
      undefined,
      { machineId: digest },
      [digest],
    ]) {
      expect(normalizeDeviceMachineId(nothing), `dropped: ${JSON.stringify(nothing)}`).toBeUndefined();
    }
  });

  it("accepts a Change things frame with its ticks and its folder grants", () => {
    const ok = validateConnectParams(
      connectParamsFromSidekickCore({
        caps: [
          `${SIDEKICK_MODE_CAP_PREFIX}control`,
          `${SIDEKICK_TOOL_CAP_PREFIX}screen`,
          `${SIDEKICK_TOOL_CAP_PREFIX}act`,
          `${SIDEKICK_TOOL_CAP_PREFIX}files`,
          `${SIDEKICK_FILES_CAP_PREFIX}rw:Documents`,
          `${SIDEKICK_FILES_CAP_PREFIX}r:Projects`,
        ],
      }),
    );
    expect(validateConnectParams.errors ?? [], `${GATE_CONNECT}: the ticked frame must validate`).toEqual([]);
    expect(ok, `${GATE_CONNECT}: the ticked frame must validate`).toBe(true);
  });
});

describe(GATE_ROLE, () => {
  it("lets a node call every method the companion needs", () => {
    for (const method of SIDEKICK_GATEWAY_METHODS) {
      expect(
        isNodeRoleMethod(method) || isDualRoleMethod(method),
        `${GATE_ROLE}: ${method} is called by the companion but classified for neither role`,
      ).toBe(true);
      expect(isRoleAuthorizedForMethod("node", method), `${GATE_ROLE}: a node must be allowed ${method}`).toBe(true);
    }
  });

  it("does not hand a node the operator surface", () => {
    expect(
      isRoleAuthorizedForMethod("node", "agents.list"),
      `${GATE_ROLE}: agents.list is operator-only and must stay refused for a node`,
    ).toBe(false);
    for (const method of ["config.set", "session.list", "node.pair.approve"]) {
      expect(isRoleAuthorizedForMethod("node", method), `${GATE_ROLE}: ${method} is operator-only`).toBe(false);
    }
  });

  it("keeps the shared read shared", () => {
    // instance.overview is dual-role: the companion draws its Connections page
    // from it as a node, the web client draws the same header as an operator.
    // Making it node-only would take it away from the operator side.
    expect(isRoleAuthorizedForMethod("operator", "instance.overview"), `${GATE_ROLE}: instance.overview`).toBe(true);
    expect(isRoleAuthorizedForMethod("node", "instance.overview"), `${GATE_ROLE}: instance.overview`).toBe(true);
  });
});

describe(GATE_COMMANDS, () => {
  it("allowlists every Sidekick verb on every desktop platform", () => {
    for (const node of DESKTOP_NODES) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, node);
      for (const command of SIDEKICK_VERBS) {
        expect(allowlist.has(command), `${GATE_COMMANDS}: ${command} on ${node.id} (${node.platform})`).toBe(true);
        expect(
          isNodeCommandAllowed({ command, declaredCommands: [...SIDEKICK_VERBS], allowlist }),
          `${GATE_COMMANDS}: ${command} on ${node.id} (${node.platform})`,
        ).toEqual({ ok: true });
      }
    }
  });

  it("never allowlists a Sidekick verb for a phone or an unplaceable node", () => {
    for (const node of NOT_DESKTOP) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, {
        platform: node.platform,
        deviceFamily: node.deviceFamily,
      });
      for (const command of SIDEKICK_VERBS) {
        expect(allowlist.has(command), `${GATE_COMMANDS}: ${command} must not reach ${node.id}`).toBe(false);
        expect(
          isNodeCommandAllowed({ command, declaredCommands: [...SIDEKICK_VERBS], allowlist }),
          `${GATE_COMMANDS}: ${command} must not reach ${node.id}`,
        ).toEqual({ ok: false, reason: "command not allowlisted" });
      }
    }
  });

  it("still requires the node to have declared the verb", () => {
    // The allowlist says a platform MAY be sent a verb. What the node declared
    // in its connect frame says whether this node implements it.
    const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, DESKTOP_NODES[0]);
    expect(
      isNodeCommandAllowed({ command: NODE_SHELL_RUN_COMMAND, declaredCommands: ["system.run"], allowlist }),
      `${GATE_COMMANDS}: an undeclared verb is refused`,
    ).toEqual({ ok: false, reason: "command not declared by node" });
    expect(
      isNodeCommandAllowed({ command: NODE_SHELL_RUN_COMMAND, declaredCommands: [], allowlist }),
      `${GATE_COMMANDS}: a node that declared nothing is refused`,
    ).toEqual({ ok: false, reason: "node did not declare commands" });
  });

  it("sends a Linux service that declares only the shell and Files no screen or input verb", () => {
    // A system service has no screen. It declares the shell and Files verbs
    // and nothing else, and what the node declared is what it may be sent,
    // whatever the platform's allowlist would admit.
    const linux = DESKTOP_NODES.find((node) => node.id === "linux");
    const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, linux);
    const declaredCommands = [...SIDEKICK_VERBS_BY_TOOL.shell, ...SIDEKICK_VERBS_BY_TOOL.files];
    for (const verb of [...SIDEKICK_VERBS_BY_TOOL.screen, ...SIDEKICK_VERBS_BY_TOOL.act]) {
      expect(
        isNodeCommandAllowed({ command: verb, declaredCommands, allowlist }),
        `${GATE_COMMANDS}: ${verb} reached a computer with no screen`,
      ).toEqual({ ok: false, reason: "command not declared by node" });
    }
    for (const verb of declaredCommands) {
      expect(isNodeCommandAllowed({ command: verb, declaredCommands, allowlist }), verb).toEqual({ ok: true });
    }
  });

  it("admits the dangerous screen and camera verbs on desktops, where the companion's mode is the gate", () => {
    // The refusal that started this file: `node command not allowed:
    // "screen.record" is not in the allowlist for platform "win32"`. Operator
    // ruling of 2026-09-06: on a desktop computer every node tool is enabled at
    // the gateway and the person's own companion gates by mode, so the
    // dangerous verbs are admitted here and refused by the companion below
    // Change things. Phones keep the opt-in.
    expect(SIDEKICK_VERBS, `${GATE_COMMANDS}: screen.record is not yet a contract verb`).not.toContain("screen.record");
    for (const node of DESKTOP_NODES) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, node);
      for (const verb of ["screen.record", "camera.snap", "camera.clip"]) {
        expect(allowlist.has(verb), `${GATE_COMMANDS}: ${verb} on ${node.id}`).toBe(true);
      }
    }
    const phone = resolveNodeCommandAllowlist(EMPTY_CONFIG, { platform: "ios 26.0", deviceFamily: "iPhone" });
    expect(phone.has("screen.record"), `${GATE_COMMANDS}: phones still need the opt-in`).toBe(false);
  });

  it("allowlists the Files verbs on every desktop and on no phone", () => {
    // The same loops above already cover these, because `SIDEKICK_VERBS` carries
    // them; this one names them, so the day a Files verb is dropped from the
    // contract the failure says `fs.read on windows` rather than a count.
    for (const node of DESKTOP_NODES) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, node);
      for (const verb of SIDEKICK_VERBS_BY_TOOL.files) {
        expect(allowlist.has(verb), `${GATE_COMMANDS}: ${verb} on ${node.id} (${node.platform})`).toBe(true);
      }
    }
    for (const node of NOT_DESKTOP) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, {
        platform: node.platform,
        deviceFamily: node.deviceFamily,
      });
      for (const verb of SIDEKICK_VERBS_BY_TOOL.files) {
        expect(allowlist.has(verb), `${GATE_COMMANDS}: ${verb} must not reach ${node.id}`).toBe(false);
      }
    }
  });

  it("lets an operator deny a Sidekick verb outright", () => {
    const denied = resolveNodeCommandAllowlist(
      { gateway: { nodes: { denyCommands: [NODE_SHELL_RUN_COMMAND] } } } as PlayerOneConfig,
      DESKTOP_NODES[0],
    );
    expect(denied.has(NODE_SHELL_RUN_COMMAND), `${GATE_COMMANDS}: denyCommands wins`).toBe(false);
    expect(denied.has(NODE_SHELL_CLOSE_COMMAND), `${GATE_COMMANDS}: only the denied verb goes`).toBe(true);
  });
});

describe(GATE_HOST, () => {
  it("routes an explicit host=node to the computer under the default policy", () => {
    expect(SIDEKICK_DEFAULT_NODE_HOST_POLICY, `${GATE_HOST}: tools.exec.nodeHost defaults to allow`).toBe("allow");
    for (const configuredHost of ["sandbox", "gateway", "node"] as const) {
      for (const sandboxRuntimeAvailable of [true, false]) {
        expect(
          resolveExecHostRouting({
            requestedHost: "node",
            configuredHost,
            configuredHostIsExplicit: true,
            sandboxRuntimeAvailable,
            nodeHostPolicy: SIDEKICK_DEFAULT_NODE_HOST_POLICY,
          }),
          `${GATE_HOST}: host=node with tools.exec.host=${configuredHost}`,
        ).toEqual({ kind: "run", host: "node" });
      }
    }
  });

  it("refuses host=node under a deny policy, naming its own key", () => {
    const decision = resolveExecHostRouting({
      requestedHost: "node",
      configuredHost: "sandbox",
      configuredHostIsExplicit: true,
      sandboxRuntimeAvailable: true,
      nodeHostPolicy: "deny",
    });
    expect(decision.kind, `${GATE_HOST}: deny refuses`).toBe("refuse");
    if (decision.kind !== "refuse") {
      return;
    }
    expect(decision.refusal.code).toBe("host_not_allowed");
    expect(decision.refusal.message, `${GATE_HOST}: the refusal must name tools.exec.nodeHost`).toContain(
      "tools.exec.nodeHost",
    );
    // Never tools.exec.host="node": that would move every command onto the
    // user's computer to allow the one that asked for it.
    expect(decision.refusal.message).not.toContain('tools.exec.host="node"');
  });
});

describe(GATE_VAULT, () => {
  const sidekickNode = (
    caps: string[],
    platform: string = SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES.macos,
  ): NodeListNode => ({
    nodeId: "n-1",
    displayName: "Frank's PC",
    platform,
    deviceFamily: "desktop",
    caps,
    commands: [...SIDEKICK_VERBS],
  });

  it("reads the capability the companion declares", () => {
    expect(
      declaresVaultSubstitute(sidekickNode([SIDEKICK_VAULT_SUBSTITUTE_CAP, `${SIDEKICK_MODE_CAP_PREFIX}full-access`])),
      `${GATE_VAULT}: a companion declaring ${SIDEKICK_VAULT_SUBSTITUTE_CAP} is admitted`,
    ).toBe(true);
    expect(
      declaresVaultSubstitute(sidekickNode([`${SIDEKICK_MODE_CAP_PREFIX}full-access`])),
      `${GATE_VAULT}: a node without the capability is refused`,
    ).toBe(false);
  });

  it("refuses a reference bound for a node that cannot substitute it", async () => {
    await expect(
      prepareNodeShellSecrets({
        node: sidekickNode([`${SIDEKICK_MODE_CAP_PREFIX}full-access`]),
        command: "curl -H 'Authorization: Bearer vault:{k1}' https://api.example.com/me",
        agentId: "agent-1",
        workspaceRoot: "/tmp/sidekick-contract",
      }),
      `${GATE_VAULT}: a placeholder must never reach a computer that cannot resolve it`,
    ).rejects.toThrow(/does not offer Vault substitution/);
  });

  it("refuses a reference bound for a Windows node", async () => {
    const windowsNode = sidekickNode(
      [SIDEKICK_VAULT_SUBSTITUTE_CAP, `${SIDEKICK_MODE_CAP_PREFIX}full-access`],
      SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES.windows,
    );
    await expect(
      prepareNodeShellSecrets({
        node: windowsNode,
        command: "curl -H 'Authorization: Bearer vault:{k1}' https://api.example.com/me",
        agentId: "agent-1",
        workspaceRoot: "/tmp/sidekick-contract",
      }),
      `${GATE_VAULT}: Windows nodes refuse command Vault references`,
    ).rejects.toThrow(/not supported on Frank's PC \(Windows\)/);
    await expect(
      prepareNodeShellSecrets({
        node: windowsNode,
        command: "Get-ChildItem",
        env: { TOKEN: "vault:{k1}" },
        agentId: "agent-1",
        workspaceRoot: "/tmp/sidekick-contract",
      }),
      `${GATE_VAULT}: Windows nodes refuse env Vault references`,
    ).rejects.toThrow(/not supported on Frank's PC \(Windows\)/);
    await expect(
      prepareNodeShellSecrets({
        node: {
          ...sidekickNode([SIDEKICK_VAULT_SUBSTITUTE_CAP, `${SIDEKICK_MODE_CAP_PREFIX}full-access`]),
          platform: undefined,
        },
        command: "echo vault:{k1}",
        agentId: "agent-1",
        workspaceRoot: "/tmp/sidekick-contract",
      }),
      `${GATE_VAULT}: nodes without a macOS or Linux platform refuse Vault references`,
    ).rejects.toThrow(/only supported on macOS and Linux paired computers/);
    await expect(
      prepareNodeShellSecrets({
        node: sidekickNode([SIDEKICK_VAULT_SUBSTITUTE_CAP, `${SIDEKICK_MODE_CAP_PREFIX}full-access`]),
        shell: "pwsh",
        command: "echo vault:{k1}",
        agentId: "agent-1",
        workspaceRoot: "/tmp/sidekick-contract",
      }),
      `${GATE_VAULT}: pwsh shell refuses Vault references`,
    ).rejects.toThrow(/not supported with shell "pwsh"/);
  });

  it("admits a non-Windows node that declares the capability", async () => {
    // The control for the refusal above: the same call on a node WITH the
    // capability gets past this gate and fails at the next one (the agent
    // identity the Vault use is bound to), so the refusal is the capability
    // check and not the fixture.
    await expect(
      prepareNodeShellSecrets({
        node: sidekickNode([SIDEKICK_VAULT_SUBSTITUTE_CAP, `${SIDEKICK_MODE_CAP_PREFIX}full-access`]),
        command: "curl -H 'Authorization: Bearer vault:{k1}' https://api.example.com/me",
        workspaceRoot: "/tmp/sidekick-contract",
      }),
      `${GATE_VAULT}: the capability must admit the node`,
    ).rejects.toThrow(/agent runtime identity/);
  });

  it("does nothing at all when the command holds no reference", async () => {
    await expect(
      prepareNodeShellSecrets({
        node: sidekickNode([`${SIDEKICK_MODE_CAP_PREFIX}full-access`], SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES.windows),
        command: "Get-ChildItem",
        workspaceRoot: "/tmp/sidekick-contract",
      }),
      `${GATE_VAULT}: no reference, no Vault work`,
    ).resolves.toBeNull();
  });
});

/**
 * The browser surface: the same five gates, for a companion whose computer is a
 * browser (operator ruling 2026-09-17, `private-repo/1p/plans/sidekick/sections/30-extension.md`).
 *
 * Every assertion here has a twin above holding the desktop, because the point
 * of a second surface is that neither loosens the other: a browser offering
 * `shell` and a desktop offering `page` are refused by the same reading.
 */

/** The shape the extension's own `ClientConfig` produces, field for field. */
function connectParamsFromSidekickBrowser(overrides: Record<string, unknown> = {}) {
  return {
    minProtocol: 3,
    maxProtocol: 3,
    client: {
      id: SIDEKICK_CLIENT.id,
      displayName: "Brave on Windows",
      version: "0.1.0",
      platform: SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES.windows,
      mode: SIDEKICK_CLIENT.mode,
    },
    caps: [
      `${SIDEKICK_SURFACE_CAP_PREFIX}browser`,
      `${SIDEKICK_MODE_CAP_PREFIX}control`,
      `${SIDEKICK_TOOL_CAP_PREFIX}page`,
      `${SIDEKICK_TOOL_CAP_PREFIX}act`,
    ],
    commands: [...SIDEKICK_BROWSER_VERBS],
    role: SIDEKICK_CLIENT.role,
    scopes: [],
    device: {
      id: "device-browser-1",
      publicKey: "cHVibGlj",
      signature: "c2ln",
      signedAt: 1_757_000_000_000,
      nonce: "nonce-1",
    },
    auth: { bootstrapToken: "boot-1" },
    ...overrides,
  };
}

const BROWSER_CAPS = [
  `${SIDEKICK_SURFACE_CAP_PREFIX}browser`,
  `${SIDEKICK_MODE_CAP_PREFIX}control`,
  `${SIDEKICK_TOOL_CAP_PREFIX}page`,
  `${SIDEKICK_TOOL_CAP_PREFIX}act`,
];

describe("the Sidekick browser surface", () => {
  it("names the capability that says a node is a person's own browser", () => {
    expect(SIDEKICK_SURFACE_CAP_PREFIX).toBe("sidekick.surface:");
    expect([...SIDEKICK_SURFACES]).toEqual(["desktop", "browser"]);
    expect(readSidekickSurfaceFromCaps(BROWSER_CAPS)).toBe("browser");
    expect(isSidekickBrowserSurfaceNode({ caps: BROWSER_CAPS })).toBe(true);
  });

  it("reads a companion that says nothing as a desktop, which is what it is", () => {
    // Every Sidekick node until now sent no surface at all, so silence has to keep
    // meaning what it has always meant, or installing this gateway would move
    // the whole installed fleet onto a surface it has never heard of.
    for (const caps of [undefined, [], [`${SIDEKICK_MODE_CAP_PREFIX}full-access`], ["sidekick.surface:"]]) {
      expect(readSidekickSurfaceFromCaps(caps), `caps ${JSON.stringify(caps)}`).toBe("desktop");
      expect(isSidekickBrowserSurfaceNode({ caps })).toBe(false);
    }
    expect(SIDEKICK_DEFAULT_SURFACE).toBe("desktop");
  });

  it("offers three access choices, because a browser has no Full access", () => {
    // A browser has no shell and no files, so the mode that means "everything
    // is on and there is nothing to tick" has nothing to turn on.
    expect([...SIDEKICK_BROWSER_MODES]).toEqual(["off", "observe", "control"]);
    expect(SIDEKICK_BROWSER_MODES, "a browser has no Full access").not.toContain("full-access");
    expect([...SIDEKICK_MODES_BY_SURFACE.browser]).toEqual(["off", "observe", "control"]);
    expect([...SIDEKICK_MODES_BY_SURFACE.desktop], "the desktop ladder is untouched").toEqual([...SIDEKICK_MODES]);
  });

  it("has three ticks: see the page, act on it, and open and close tabs", () => {
    expect([...SIDEKICK_BROWSER_TOOLS]).toEqual(["page", "act", "tabs"]);
    expect([...SIDEKICK_TOOLS_BY_SURFACE.browser]).toEqual(["page", "act", "tabs"]);
    expect([...SIDEKICK_TOOLS_BY_SURFACE.desktop], "the desktop ticks are untouched").toEqual([...SIDEKICK_TOOLS]);
    expect(SIDEKICK_BROWSER_LOWEST_MODE_BY_TOOL.page, "seeing the page reads and changes nothing").toBe("observe");
    expect(SIDEKICK_BROWSER_LOWEST_MODE_BY_TOOL.act).toBe("control");
    // Beside `act` rather than under it: they are independent ticks of the
    // same mode, so a person may allow one without the other (operator,
    // 2026-09-20).
    expect(SIDEKICK_BROWSER_LOWEST_MODE_BY_TOOL.tabs).toBe("control");
  });

  it("says which ticks each browser mode may offer, and acting implies seeing", () => {
    expect(SIDEKICK_BROWSER_TOOLS_BY_MODE.off, "Off admits nothing").toEqual([]);
    expect(SIDEKICK_BROWSER_TOOLS_BY_MODE.observe).toEqual(["page"]);
    // Every tick Change things MAY offer, which is not the same as what a
    // connection has: `tabs` is offered here and is off in every preset, the
    // way Run commands is on a computer.
    expect(SIDEKICK_BROWSER_TOOLS_BY_MODE.control, "acting implies seeing").toEqual(["page", "act", "tabs"]);
  });

  it("refuses a browser offering shell and a desktop offering page, by the same reading", () => {
    // The surface decides which ticks exist, so neither surface can be talked
    // into the other's: a tick that does not belong is dropped when the caps
    // are read, and nothing downstream ever sees it.
    expect(
      readSidekickToolsFromCaps([
        `${SIDEKICK_SURFACE_CAP_PREFIX}browser`,
        `${SIDEKICK_MODE_CAP_PREFIX}control`,
        `${SIDEKICK_TOOL_CAP_PREFIX}page`,
        `${SIDEKICK_TOOL_CAP_PREFIX}shell`,
        `${SIDEKICK_TOOL_CAP_PREFIX}files`,
      ]),
      "a browser has no shell and no files",
    ).toEqual(["page"]);
    expect(
      readSidekickToolsFromCaps([
        `${SIDEKICK_MODE_CAP_PREFIX}control`,
        `${SIDEKICK_TOOL_CAP_PREFIX}screen`,
        `${SIDEKICK_TOOL_CAP_PREFIX}page`,
      ]),
      "a desktop has no page",
    ).toEqual(["screen"]);
  });

  it("never admits a shell, whatever a browser ticks", () => {
    expect(sidekickCapsAdmitShell(BROWSER_CAPS)).toBe(false);
    expect(
      sidekickCapsAdmitShell([...BROWSER_CAPS, `${SIDEKICK_TOOL_CAP_PREFIX}shell`]),
      "a browser claiming the shell tick still has no shell",
    ).toBe(false);
  });

  it("serves two verbs, and neither is a partition of the ticks", () => {
    // `browser.proxy` carries the runtime's whole browser route contract and it
    // is the ROUTE that says which tick applies; `browser.cdp` carries the
    // protocol itself and it is the ATTACHMENT that is consented to. Either
    // way the tick gate runs in the extension's dispatcher rather than here.
    // That is the one place the two surfaces are shaped differently, and it is
    // deliberate.
    expect([...SIDEKICK_BROWSER_VERBS]).toEqual(["browser.proxy", "browser.cdp"]);
    expect(SIDEKICK_BROWSER_PROXY_VERB, "the node command constant reads from here").toBe(NODE_BROWSER_PROXY_COMMAND);
    expect(SIDEKICK_BROWSER_CDP_VERB, "the node command constant reads from here").toBe(NODE_BROWSER_CDP_COMMAND);
    for (const verb of SIDEKICK_BROWSER_VERBS) {
      expect(SIDEKICK_VERBS, `${verb} is not a desktop companion verb`).not.toContain(verb);
    }
  });

  it("names the event that carries CDP frames back up, beside the verb that sends them", () => {
    // The two halves of the relay are one agreement: a command travels as
    // `browser.cdp` and an event travels as this. Changing either without the
    // other silences half the protocol, so they live in one file and are
    // pinned together here.
    expect(SIDEKICK_CDP_EVENT).toBe("sidekick.cdp.event");
    expect(SIDEKICK_BROWSER_VERBS, "the relay verb").toContain("browser.cdp");
  });

  it("declares itself with the companions' own identity", () => {
    const ok = validateConnectParams(connectParamsFromSidekickBrowser());
    expect(validateConnectParams.errors ?? [], `${GATE_CONNECT}: the extension's connect frame must validate`).toEqual(
      [],
    );
    expect(ok, `${GATE_CONNECT}: the extension's connect frame must validate`).toBe(true);
    expect(SIDEKICK_CLIENT.id, `${GATE_CONNECT}: client id`).toBe(GATEWAY_CLIENT_IDS.NODE_HOST);
    expect(SIDEKICK_CLIENT.mode, `${GATE_CONNECT}: client mode`).toBe(GATEWAY_CLIENT_MODES.NODE);
    expect(parseGatewayRole(SIDEKICK_CLIENT.role), `${GATE_CONNECT}: role`).toBe("node");
  });

  it("connects on each desktop platform, in process.platform's spelling", () => {
    for (const platform of SIDEKICK_DESKTOP_PLATFORMS) {
      const wire = SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES[platform];
      const base = connectParamsFromSidekickBrowser();
      const ok = validateConnectParams({ ...base, client: { ...base.client, platform: wire } });
      expect(validateConnectParams.errors ?? [], `${GATE_CONNECT}: ${wire}`).toEqual([]);
      expect(ok, `${GATE_CONNECT}: ${wire}`).toBe(true);
    }
  });

  it("sends no machineId and no hardware, and is admitted without them", () => {
    // An extension can read neither, and a value every install would share is
    // worse than none: machineId exists to say two rows are one machine, and a
    // constant would say every browser in the fleet is the same one.
    const frame = connectParamsFromSidekickBrowser();
    expect([...SIDEKICK_BROWSER_ABSENT_CLIENT_FIELDS]).toEqual(["machineId", "hardware"]);
    for (const field of SIDEKICK_BROWSER_ABSENT_CLIENT_FIELDS) {
      expect(frame.client, `${GATE_CONNECT}: the extension sends no ${field}`).not.toHaveProperty(field);
    }
    expect(validateConnectParams(frame), `${GATE_CONNECT}: neither field may be required`).toBe(true);
  });

  it("carries the surface in caps, because the frame has no field for it", () => {
    expect(
      validateConnectParams(connectParamsFromSidekickBrowser({ sidekickSurface: "browser" })),
      `${GATE_CONNECT}: the frame is closed, so the surface must travel in caps`,
    ).toBe(false);
  });

  it("is allowlisted both browser verbs on every desktop, and nowhere else", () => {
    for (const node of DESKTOP_NODES) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, node);
      for (const command of SIDEKICK_BROWSER_VERBS) {
        expect(allowlist.has(command), `${GATE_COMMANDS}: ${command} on ${node.id} (${node.platform})`).toBe(true);
        expect(
          isNodeCommandAllowed({ command, declaredCommands: [...SIDEKICK_BROWSER_VERBS], allowlist }),
          `${GATE_COMMANDS}: ${command} on ${node.id} (${node.platform})`,
        ).toEqual({ ok: true });
      }
    }
    // A browser the gateway cannot place as a desktop -- ChromeOS is the live
    // case -- is refused here by name rather than left to fail at the far end.
    for (const node of [...NOT_DESKTOP, { id: "chromeos", platform: "chromeos", deviceFamily: "" }]) {
      const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, {
        platform: node.platform,
        deviceFamily: node.deviceFamily,
      });
      for (const command of SIDEKICK_BROWSER_VERBS) {
        expect(allowlist.has(command), `${GATE_COMMANDS}: ${command} must not reach ${node.id}`).toBe(false);
      }
    }
  });

  it("gets no desktop verb it did not declare", () => {
    // The allowlist says a desktop platform MAY be sent every Sidekick verb, and
    // the extension's platform is a desktop platform. What keeps a shell off a
    // browser at this gate is that the extension declares one command.
    const allowlist = resolveNodeCommandAllowlist(EMPTY_CONFIG, DESKTOP_NODES[0]);
    for (const verb of SIDEKICK_VERBS) {
      expect(
        isNodeCommandAllowed({ command: verb, declaredCommands: [...SIDEKICK_BROWSER_VERBS], allowlist }),
        `${GATE_COMMANDS}: ${verb} is not declared by a browser`,
      ).toEqual({ ok: false, reason: "command not declared by node" });
    }
  });
});
