import crypto from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import type { LocateContext } from "../../browser/locate/locate.runtime.js";
import {
  type CameraFacing,
  cameraTempPath,
  parseCameraClipPayload,
  parseCameraSnapPayload,
  writeCameraClipPayloadToFile,
  writeCameraPayloadToFile,
} from "../../cli/nodes-camera.js";
import { asRecord, asString } from "../../cli/nodes-media-utils.js";
import { parseEnvPairs, parseTimeoutMs } from "../../cli/nodes-run.js";
import { parseScreenRecordPayload, screenRecordTempPath, writeScreenRecordToFile } from "../../cli/nodes-screen.js";
import { parseDurationMs } from "../../cli/parse-duration.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { recordNodeUse } from "../../infra/node-usage.js";
import { SIDEKICK_CAPTURE_SHAPE_CAP } from "../../infra/sidekick-contract.js";
import { readSidekickModeFromCaps, sidekickFileReachFromCaps, sidekickModeLabel } from "../../infra/sidekick-mode.js";
import { parsePreparedSystemRunPayload } from "../../infra/system-run-approval-context.js";
import { imageMimeFromFormat } from "../../media/mime.js";
import { resolveShownDeviceName } from "../../shared/device-name.js";
import { describeOfflineNodes } from "../../shared/node-offline-note.js";
import type { GatewayMessageChannel } from "../../utils/message-channel.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { DEFAULT_IMAGE_MAX_DIMENSION_PX, type ImageSanitizationLimits } from "../image-sanitization.js";
import { resolveImageSanitizationLimits } from "../model-image-limits.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { fitImageBase64ToLimits, sanitizeToolResultImages } from "../tool-images.js";
import { type AnyAgentTool, jsonResult, readStringOrNumberParam, readStringParam, textResult } from "./common.js";
import { callGatewayTool, readGatewayCallOptions } from "./gateway.js";
import { createNodeCallQueue } from "./node-call-queue.js";
import {
  type CaptureShapeRequest,
  captureLinkRate,
  capturePointsForSidekick,
  captureScaleNote,
  captureShapeParams,
  asksForShape,
  readCaptureShape,
  recordCaptureTransfer,
  rememberCaptureShrink,
  SCREEN_CAPTURE_FORMATS,
} from "./nodes-capture-shape.js";
import {
  appendSidekickNotes,
  describeSidekickStep,
  describeSidekickVerify,
  describeUiSnapshot,
  findElementMatches,
  INPUT_DRAG_COMMAND,
  isSidekickStaleElementRefusal,
  isWindowId,
  parseSidekickActionPayload,
  parseSidekickVerifyPayload,
  parseUiSnapshotPayload,
  pickFoundElement,
  readElementFind,
  readVerifyMatch,
  SIDEKICK_CLICK_BUTTONS,
  SIDEKICK_CONTROL_CAPABILITY_LABEL,
  SIDEKICK_CONTROL_MODE_NEEDED,
  SIDEKICK_CONTROL_UNDECLARED_MESSAGE,
  SIDEKICK_FIND_MAX_ELEMENTS,
  sidekickControlMessageFailure,
  sidekickControlPayloadFailure,
  type SidekickElement,
  type SidekickElementFind,
  sidekickFindNoMatchText,
  sidekickFindSeveralText,
  type SidekickLegTiming,
  sidekickLegTiming,
  type SidekickStep,
  type SidekickStepLeg,
  sidekickUndeliveredActionText,
  type SidekickVerifyPredicate,
  slowLegSentence,
  snapshotRowsFor,
  UI_SNAPSHOT_COMMAND,
  UI_VERIFY_COMMAND,
  uiSnapshotParams,
  verifyParams,
  verifyPredicate,
  windowParam,
} from "./nodes-control.js";
import {
  describeFsListing,
  describeFsReadFile,
  describeFsReadSaved,
  describeFsStat,
  describeFsWrite,
  FS_LIST_COMMAND,
  FS_READ_COMMAND,
  FS_STAT_COMMAND,
  FS_WRITE_COMMAND,
  FS_READ_INLINE_CHARS,
  buildFsReadTruncationMarker,
  fsListParams,
  fsPath,
  fsReadParams,
  fsReadTempPath,
  fsWriteParams,
  parseFsListPayload,
  parseFsReadPayload,
  parseFsStatPayload,
  parseFsWritePayload,
  SIDEKICK_FILES_CAPABILITY_LABEL,
  SIDEKICK_FILES_MODE_NEEDED,
  sidekickFilesMessageFailure,
  sidekickFilesPayloadFailure,
  writeFsReadPayloadToFile,
} from "./nodes-files.js";
import { runSidekickFollowUps, type SidekickLegCall } from "./nodes-followups.js";
import { describeFsReadCut, readFsFile } from "./nodes-fs-read.js";
import {
  INPUT_ACTION_COMMANDS,
  INPUT_STEP_KINDS,
  INPUT_STEPS_MAX,
  inputVerbParams,
  readInputSteps,
} from "./nodes-input.read.js";
import {
  compactDisplays,
  compactWindows,
  describeScreenCapture,
  parseScreenCapturePayload,
  parseWindowsPayload,
  pickSidekickComputer,
  SIDEKICK_MODE_NEEDED,
  resolveWindowId,
  sidekickMessageFailure,
  sidekickPayloadFailure,
  SCREEN_CAPTURE_COMMAND,
  SCREEN_DISPLAYS_COMMAND,
  SCREEN_RECORD_COMMAND,
  screenCaptureTempPath,
  undeclaredCommandMessage,
  WINDOWS_LIST_COMMAND,
  writeScreenCapturePayloadToFile,
  sidekickCodeInMessage,
  sidekickRefusalCode,
} from "./nodes-screen-capture.js";
import { olderSidekickFor, readSidekickFeatures, type SidekickFeatures } from "./nodes-sidekick-older.js";
import { runInputSteps, type StepRefusal } from "./nodes-steps.js";
import { DESKTOP_LOCATE_JOB, askDesktopCommit, SidekickSnapshotMemory } from "./nodes-steps.locate.js";
import { runNodesDeviceAction } from "./nodes-tool.devices.js";
import {
  PHONE_ACTION_COMMANDS,
  PHONE_GATEWAY_TIMEOUT_MS,
  PHONE_INVOKE_TIMEOUT_MS,
  boundedClipboard,
  phoneDocumentsResult,
  phonePhotosResult,
  PHONE_PLACE_ON,
  phoneContactsPickParams,
  phonePlaceWatchParams,
  phoneReminderAddParams,
  phoneRequester,
} from "./nodes-tool.phone.js";
import { listNodes, type NodeListNode, resolveNode, resolveNodeId, resolveNodeIdFromList } from "./nodes-utils.js";
import { PlatformRefusalError } from "./tool-refusal.js";

const NODES_TOOL_ACTIONS = [
  "status",
  "describe",
  "devices",
  "forget",
  "rename",
  "pending",
  "approve",
  "reject",
  "notify",
  "camera_snap",
  "camera_list",
  "camera_clip",
  "photos_latest",
  "photos_pick",
  "documents_pick",
  "calendar_events",
  "camera_take",
  "contacts_pick",
  "reminders_list",
  "reminders_add",
  "clipboard_read",
  "place_watch",
  "place_list",
  "place_unwatch",
  "screen_record",
  "screen_capture",
  "displays",
  "windows",
  "ui_snapshot",
  "ui_verify",
  "input_click",
  "input_drag",
  "input_type",
  "input_key",
  "input_scroll",
  "input_steps",
  "fs_list",
  "fs_stat",
  "fs_read",
  "fs_write",
  "location_get",
  "notifications_list",
  "notifications_action",
  "device_status",
  "device_info",
  "device_permissions",
  "device_health",
  "run",
  "invoke",
] as const;

/**
 * The longest an input waits behind another chat's on the same computer. Longer than the browser's 30 s: one list
 * of steps can hold a takeover prompt up for 30 s on its own.
 */
const SIDEKICK_COMPUTER_MAX_WAIT_MS = 60_000;
const SIDEKICK_COMPUTER_QUEUE_CLOCK = { now: () => Date.now(), maxWaitMs: SIDEKICK_COMPUTER_MAX_WAIT_MS };

/** Input calls to one computer, one at a time across chats (`node-call-queue.ts`). */
const runOnComputer = createNodeCallQueue(
  (seconds) =>
    `The computer was busy with another chat's actions for ${seconds} seconds, so this call was not sent. ` +
    "Look at the window again before acting.",
);

/** The four Files verbs, by the action name the model asks for them under. */
const FILES_ACTION_COMMANDS = {
  fs_list: FS_LIST_COMMAND,
  fs_stat: FS_STAT_COMMAND,
  fs_read: FS_READ_COMMAND,
  fs_write: FS_WRITE_COMMAND,
} as const;

const NOTIFY_PRIORITIES = ["passive", "active", "timeSensitive"] as const;
const NOTIFY_DELIVERIES = ["system", "overlay", "auto"] as const;
const NOTIFICATIONS_ACTIONS = ["open", "dismiss", "reply"] as const;
const CAMERA_FACING = ["front", "back", "both"] as const;
const LOCATION_ACCURACY = ["coarse", "balanced", "precise"] as const;
const MEDIA_INVOKE_ACTIONS = {
  "camera.snap": "camera_snap",
  "camera.clip": "camera_clip",
  "photos.latest": "photos_latest",
  "photos.pick": "photos_pick",
  "documents.pick": "documents_pick",
  "camera.take": "camera_take",
  "screen.record": "screen_record",
  // A raw invoke of screen.capture would put a whole PNG in the transcript as
  // base64. The dedicated action writes it to disk and hands back MEDIA:<path>.
  "screen.capture": "screen_capture",
} as const;
// A raw invoke of a phone verb would skip who is asking and why (and could
// name another agent or chat as the asker), the checks on its params and the
// person's two minutes to decide. Each one goes through its own action.
const PHONE_INVOKE_ACTIONS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PHONE_ACTION_COMMANDS).map(([action, command]) => [command, action]),
);
const NODE_READ_ACTION_COMMANDS = {
  camera_list: "camera.list",
  notifications_list: "notifications.list",
  device_status: "device.status",
  device_info: "device.info",
  device_permissions: "device.permissions",
  device_health: "device.health",
} as const;
type GatewayCallOptions = ReturnType<typeof readGatewayCallOptions>;

async function invokeNodeCommandPayload(params: {
  gatewayOpts: GatewayCallOptions;
  node?: string;
  nodeId?: string;
  command: string;
  commandParams?: Record<string, unknown>;
  /** The chat that asked, so a later mode change on this computer can reach it. */
  sessionKey?: string;
  /** How long the node has to answer; the gateway's thirty seconds when unset. */
  invokeTimeoutMs?: number;
}): Promise<unknown> {
  const nodeId = params.nodeId ?? (await resolveNodeId(params.gatewayOpts, params.node));
  recordNodeUse({ nodeId, sessionKey: params.sessionKey });
  const gatewayOpts =
    params.invokeTimeoutMs && !params.gatewayOpts.timeoutMs
      ? { ...params.gatewayOpts, timeoutMs: params.invokeTimeoutMs + 5_000 }
      : params.gatewayOpts;
  const raw = await callGatewayTool<{ payload: unknown }>("node.invoke", gatewayOpts, {
    nodeId,
    command: params.command,
    params: params.commandParams ?? {},
    ...(params.invokeTimeoutMs ? { timeoutMs: params.invokeTimeoutMs } : {}),
    idempotencyKey: crypto.randomUUID(),
  });
  return raw?.payload ?? {};
}

/**
 * A Sidekick computer plus the access mode it is advertising, so a refusal
 * can name the mode the owner has to raise instead of saying "some mode".
 */
type SidekickComputer = {
  node: NodeListNode;
  mode?: string;
  needs: string;
  control: boolean;
  files: boolean;
  /** How far its file verbs reach, so a refusal can name it rather than guess. */
  roots: string;
  /** The platform it declared: a Linux node is refused in Linux words. */
  platform?: string;
  /** What its Sidekick advertised it takes beyond its verbs (`nodes-sidekick-older.ts`). */
  features: SidekickFeatures;
};

async function resolveSidekickComputer(
  gatewayOpts: GatewayCallOptions,
  node: string | undefined,
  command: string,
): Promise<SidekickComputer> {
  const resolved = node
    ? await resolveNode(gatewayOpts, node)
    : pickSidekickComputer(await listNodes(gatewayOpts), command, sidekickUndeclaredMessage);
  const mode = readSidekickModeFromCaps(resolved.caps);
  const control = SIDEKICK_CONTROL_MODE_NEEDED[command];
  const files = SIDEKICK_FILES_MODE_NEEDED[command];
  return {
    node: resolved,
    mode: mode ? sidekickModeLabel(mode) : undefined,
    needs: files ?? control ?? SIDEKICK_MODE_NEEDED[command] ?? sidekickModeLabel("observe"),
    // Which part of Sidekick answered decides which vocabulary a refusal reads in:
    // `SIDEKICK_STALE_ELEMENT` is meaningless from a screenshot,
    // `SIDEKICK_CAPTURE_FAILED` is meaningless from a click, and neither of them
    // is what a path outside the granted folders needs to say.
    control: control !== undefined,
    files: files !== undefined,
    // The granted folders, or `everything rw` when the connection reaches the
    // whole machine. Never the empty string in that case: a refusal that says
    // the granted folders are "none advertised" sends somebody to add a folder
    // on a connection page that offers no list to add it to.
    roots: sidekickFileReachFromCaps(resolved.caps),
    ...(resolved.platform === undefined ? {} : { platform: resolved.platform }),
    features: readSidekickFeatures(resolved.caps),
  };
}

/**
 * The one sentence for "that computer never advertised this verb".
 *
 * Two refusals say it: this one, about a computer the caller named, and
 * `pickSidekickComputer`, about the only one attached. Two spellings of it is how
 * the picker ends up sending an owner to the mode switch while the named-node
 * path tells them their companion is old, so the picker is handed this
 * function rather than writing its own.
 */
/**
 * The name the operator sees for the computer a `nodes` call will reach, resolved as the call itself resolves it: the
 * node it names, or the Sidekick computer its action picks. Undefined when it cannot be told (the card then names the
 * computer in the agent's words, `device-take-over.ts`).
 */
export async function nodesCallComputerName(args: Record<string, unknown>): Promise<string | undefined> {
  try {
    const gatewayOpts = readGatewayCallOptions(args);
    const node = typeof args.node === "string" && args.node.trim() ? args.node : undefined;
    const action = typeof args.action === "string" ? args.action.trim() : "";
    const command =
      (INPUT_ACTION_COMMANDS as Record<string, string | undefined>)[action] ??
      (FILES_ACTION_COMMANDS as Record<string, string | undefined>)[action] ??
      (NODE_READ_ACTION_COMMANDS as Record<string, string | undefined>)[action];
    const resolved = node
      ? await resolveNode(gatewayOpts, node)
      : command
        ? pickSidekickComputer(await listNodes(gatewayOpts), command, sidekickUndeclaredMessage)
        : undefined;
    return resolved ? resolveShownDeviceName(resolved) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the canonical path on the target Sidekick computer via `fs.stat` for
 * file read/list/stat actions. Returns `undefined` when the action is not a
 * file look or the computer cannot resolve the path.
 */
export async function nodesCallCanonicalPath(args: Record<string, unknown>): Promise<string | undefined> {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (action !== "fs_read" && action !== "fs_list" && action !== "fs_stat") {
    return undefined;
  }
  const rawPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
  if (!rawPath) {
    return undefined;
  }
  try {
    const gatewayOpts = readGatewayCallOptions(args);
    const node = typeof args.node === "string" && args.node.trim() ? args.node : undefined;
    const resolved = node
      ? await resolveNode(gatewayOpts, node)
      : pickSidekickComputer(await listNodes(gatewayOpts), FS_STAT_COMMAND, sidekickUndeclaredMessage);
    if (!resolved) {
      return undefined;
    }
    const payload = await invokeNodeCommandPayload({
      gatewayOpts,
      nodeId: resolved.nodeId,
      command: FS_STAT_COMMAND,
      commandParams: { path: rawPath },
    });
    return parseFsStatPayload(payload).path;
  } catch {
    return undefined;
  }
}

function sidekickUndeclaredMessage(node: NodeListNode, command: string): string | null {
  const label = SIDEKICK_CONTROL_CAPABILITY_LABEL[command] ?? SIDEKICK_FILES_CAPABILITY_LABEL[command];
  const generic = undeclaredCommandMessage(node, command, label);
  if (!generic) {
    return null;
  }
  // The gate above decided whether to say anything; a verb with a next move
  // worth naming only changes the words.
  return SIDEKICK_CONTROL_UNDECLARED_MESSAGE[command] ?? generic;
}

/**
 * A computer that never advertised the verb, answered as a result rather than
 * an error: nothing failed, the capability is simply not there.
 */
function unsupportedResult(computer: SidekickComputer, command: string) {
  const message = sidekickUndeclaredMessage(computer.node, command);
  if (!message) {
    return null;
  }
  return textResult(message, { status: "unsupported", nodeId: computer.node.nodeId, command });
}

/**
 * A refusal the computer put in its payload, already in the agent's words, with the code it came under. The code
 * is what `input_steps` reads to tell a person taking control from any other refusal; every other reader of it
 * reads the message, which is what a plain `Error` carried before.
 */
class SidekickPayloadRefusal extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

async function invokeSidekickCommand(params: {
  gatewayOpts: GatewayCallOptions;
  computer: SidekickComputer;
  command: string;
  commandParams?: Record<string, unknown>;
}): Promise<unknown> {
  const payload = await invokeNodeCommandPayload({
    gatewayOpts: params.gatewayOpts,
    nodeId: params.computer.node.nodeId,
    command: params.command,
    // Points in a capture the model saw shrunk are scaled back to Sidekick's image here, on every route an input
    // verb leaves by: one action, a found one, and each step of a list.
    commandParams: params.commandParams
      ? capturePointsForSidekick(params.computer.node.nodeId, params.command, params.commandParams)
      : undefined,
  });
  const { computer } = params;
  // An input verb asked for the foreground as `background: false`, and a
  // refusal worded for the background must not offer it a second time. A drag
  // is foreground by construction rather than by choice, so it keeps the
  // general wording.
  const foreground = params.command !== INPUT_DRAG_COMMAND && params.commandParams?.background === false;
  const refusal = computer.files
    ? sidekickFilesPayloadFailure(payload, computer.mode, computer.needs, computer.roots, computer.platform)
    : computer.control
      ? sidekickControlPayloadFailure(payload, computer.mode, computer.needs, foreground, computer.platform)
      : sidekickPayloadFailure(payload, computer.mode, computer.needs, computer.platform);
  if (refusal) {
    throw new SidekickPayloadRefusal(refusal, sidekickRefusalCode(asString(asRecord(asRecord(payload).error).code)));
  }
  return payload;
}

/**
 * A refused leg of a list of steps, as the agent reads it and with its code: the payload's own, or the one a
 * gateway error carries in its text, worded the way the call's own refusal would be.
 */
function sidekickStepRefusal(err: unknown, computer: SidekickComputer, foreground: boolean): StepRefusal {
  const message = refusalText(err);
  if (err instanceof SidekickPayloadRefusal) {
    return { text: message, ...(err.code ? { code: err.code } : {}) };
  }
  const code = sidekickRefusalCode(sidekickCodeInMessage(message)?.[0]);
  const text =
    sidekickControlMessageFailure(message, computer.mode, computer.needs, foreground, computer.platform) ?? message;
  return { text, ...(code ? { code } : {}) };
}

function parseInvokeParamsJson(raw: unknown): unknown {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`invokeParamsJson must be valid JSON: ${message}`, { cause: err });
  }
}

/**
 * `screen.capture` down the media path: the image goes to the managed temp dir
 * and the model gets a sentence, the line that maps the image onto the window,
 * a `MEDIA:<path>` marker and -- only if it can see -- the image itself, held to
 * the model's limits. The base64 never reaches the transcript.
 *
 * A Sidekick advertising `sidekick.capture:shape` is asked for the shape the
 * agent chose, or the defaults (`nodes-capture-shape.ts`); an older one is sent
 * only what it always took, and a `region` it cannot crop is refused before
 * anything is sent.
 */
async function screenCaptureResult(params: {
  gatewayOpts: GatewayCallOptions;
  computer: SidekickComputer;
  display?: string;
  window?: string;
  maxWidth?: number;
  shape?: CaptureShapeRequest;
  modelHasVision?: boolean;
  imageSanitization: ImageSanitizationLimits;
}): Promise<AgentToolResult<unknown>> {
  const unsupported = unsupportedResult(params.computer, SCREEN_CAPTURE_COMMAND);
  if (unsupported) {
    return unsupported;
  }
  if (params.display && params.window) {
    throw new Error("pass display or window, not both");
  }
  const nodeId = params.computer.node.nodeId;
  const shape = params.shape ?? {};
  const shapes = params.computer.features.captureShape;
  if (!shapes && shape.region) {
    return textResult(
      `update Sidekick (1.1.1 or later) to capture a region: the Sidekick on this computer does not take region (it does not advertise ${SIDEKICK_CAPTURE_SHAPE_CAP}), so nothing was sent. Ask the user to update Sidekick; until then, capture the whole window.`,
      {
        status: "unsupported",
        nodeId,
        command: SCREEN_CAPTURE_COMMAND,
        param: "region",
        cap: SIDEKICK_CAPTURE_SHAPE_CAP,
      },
    );
  }
  const shaped = shapes
    ? captureShapeParams(shape, {
        modelMaxLongEdge: params.imageSanitization.maxDimensionPx ?? DEFAULT_IMAGE_MAX_DIMENSION_PX,
        linkBytesPerSec: captureLinkRate(nodeId),
      })
    : undefined;
  let windowTarget: string | number | undefined;
  if (params.window) {
    const listed = await invokeSidekickCommand({
      gatewayOpts: params.gatewayOpts,
      computer: params.computer,
      command: WINDOWS_LIST_COMMAND,
    });
    const id = resolveWindowId(parseWindowsPayload(listed), params.window);
    windowTarget = /^-?\d+$/.test(id) ? Number(id) : id;
  }
  const startedAt = Date.now();
  const raw = await invokeSidekickCommand({
    gatewayOpts: params.gatewayOpts,
    computer: params.computer,
    command: SCREEN_CAPTURE_COMMAND,
    commandParams: {
      display: params.display,
      window: windowTarget,
      maxWidth: params.maxWidth,
      ...shaped?.params,
    },
  });
  const roundTripMs = Date.now() - startedAt;
  const payload = parseScreenCapturePayload(raw);
  const format = payload.format.toLowerCase();
  const jpeg = format === "jpeg" || format === "jpg";
  if (!jpeg && format !== "png") {
    throw new Error(`unsupported screen.capture format: ${payload.format}`);
  }
  // Only an answer that says how long the computer took can be read for the link: an older one's capture time
  // and pacing would count as transfer.
  if (payload.tookMs !== undefined) {
    recordCaptureTransfer(nodeId, { roundTripMs, tookMs: payload.tookMs, wireBytes: payload.base64.length });
  }
  // The file keeps what the computer sent (so the agent can share it on purpose);
  // the model sees it held to its own limits. No `details.media` is attached so
  // working screenshots never self-attach to the person's chat.
  const filePath = screenCaptureTempPath({ ext: jpeg ? "jpg" : "png" });
  await writeScreenCapturePayloadToFile(filePath, payload.base64);
  let shown = { width: payload.width, height: payload.height };
  let image: { type: "image"; data: string; mimeType: string } | undefined;
  if (params.modelHasVision) {
    const mimeType = imageMimeFromFormat(payload.format) ?? (jpeg ? "image/jpeg" : "image/png");
    image = { type: "image", data: payload.base64, mimeType };
    try {
      const fitted = await fitImageBase64ToLimits({
        base64: payload.base64,
        mimeType,
        limits: params.imageSanitization,
        label: "nodes:screen_capture",
      });
      image = { type: "image", data: fitted.base64, mimeType: fitted.mimeType };
      // Only a shrink here changes what the model sees; otherwise the payload's own size stands.
      const { width, height, sourceWidth, sourceHeight } = fitted;
      if (
        fitted.resized &&
        width !== undefined &&
        height !== undefined &&
        (width !== sourceWidth || height !== sourceHeight)
      ) {
        shown = { width, height };
      }
    } catch {
      // Left as sent: the sanitizer below replaces an image no size brings under the byte limit with its reason.
    }
  }
  rememberCaptureShrink(nodeId, payload, shown);
  // The sentence and the scale land whatever the model is; the picture only when it can see.
  const content: AgentToolResult<unknown>["content"] = [
    { type: "text", text: describeScreenCapture(payload) },
    { type: "text", text: captureScaleNote(payload, shown) },
    ...(shaped?.slowNote ? [{ type: "text" as const, text: shaped.slowNote }] : []),
    ...(!shapes && asksForShape(shape)
      ? [
          {
            type: "text" as const,
            text: "This Sidekick sends a PNG at its own size (maxLongEdge, format and quality need Sidekick 1.1.1 or later).",
          },
        ]
      : []),
    { type: "text", text: `MEDIA:${filePath}` },
    ...(image ? [image] : []),
  ];
  const result: AgentToolResult<unknown> = {
    content,
    details: {
      path: filePath,
      width: payload.width,
      height: payload.height,
      ...(shown.width !== payload.width || shown.height !== payload.height ? { shown } : {}),
      ...(payload.scale === undefined ? {} : { scale: payload.scale }),
      ...(payload.target ? { target: payload.target } : {}),
      ...(payload.capturedAtMs === undefined ? {} : { capturedAtMs: payload.capturedAtMs }),
      ...(payload.downscaledFrom ? { downscaledFrom: payload.downscaledFrom } : {}),
      ...(payload.captureId ? { captureId: payload.captureId } : {}),
      format: jpeg ? "jpeg" : "png",
      ...(payload.quality === undefined ? {} : { quality: payload.quality }),
      ...(payload.bytes === undefined ? {} : { bytes: payload.bytes }),
      ...(payload.region ? { region: payload.region } : {}),
      ...(payload.targetSize ? { targetSize: payload.targetSize } : {}),
      ...(payload.pixelScale ? { pixelScale: payload.pixelScale } : {}),
      ...(payload.tookMs === undefined ? {} : { tookMs: payload.tookMs }),
    },
  };
  return await sanitizeToolResultImages(result, "nodes:screen_capture", params.imageSanitization);
}

/**
 * `fs.read` down two paths: short text inline, everything else on disk.
 *
 * Text a person could read in a chat goes straight into the result, because a
 * file the model has to fetch from a second place to read at all is a round
 * trip for nothing. Anything longer, and anything binary, goes to the managed
 * temp dir and comes back as its path. A megabyte of base64 in the transcript
 * is paid for again on every later turn of the session, and a model that
 * cannot read it pays too. The file is for the agent's own use, so it is not
 * marked as media (no `MEDIA:` line, no `details.media`): a marked file rides
 * the next reply to the person by itself, which sent a 3.2 MB binary to the
 * operator's chat on mai (A-1125-50). The agent sends it on purpose when it
 * means to.
 */
async function fsReadResult(params: {
  gatewayOpts: GatewayCallOptions;
  computer: SidekickComputer;
  path: string;
  offset?: number;
  maxBytes?: number;
}): Promise<AgentToolResult<unknown>> {
  const unsupported = unsupportedResult(params.computer, FS_READ_COMMAND);
  if (unsupported) {
    return unsupported;
  }
  // Validated before the first call, so a bad offset or size costs nothing on the computer.
  const asked = {
    ...(params.offset === undefined ? {} : { offset: params.offset }),
    ...(params.maxBytes === undefined ? {} : { maxBytes: params.maxBytes }),
  };
  fsReadParams({ path: params.path, ...asked });
  const span = await readFsFile(
    async (page) =>
      parseFsReadPayload(
        await invokeSidekickCommand({
          gatewayOpts: params.gatewayOpts,
          computer: params.computer,
          command: FS_READ_COMMAND,
          commandParams: fsReadParams({ path: params.path, ...page }),
        }),
      ),
    asked,
  );
  const { read, nextOffset } = span;
  const receivedBytes = span.bytes;
  const cut = describeFsReadCut(span);
  const details = {
    path: read.path,
    encoding: read.encoding,
    bytes: receivedBytes,
    ...(read.size === undefined ? {} : { size: read.size }),
    ...(read.truncated === undefined ? {} : { truncated: read.truncated }),
    ...(nextOffset === undefined ? {} : { nextOffset }),
  };
  const overflows = read.content.length > FS_READ_INLINE_CHARS;
  // Text that fits stays in the transcript, whether or not the computer had to
  // stop early: writing a short read to a file the model then has to open
  // would cost a round trip to say what is already in front of it.
  if (read.encoding === "utf8" && !overflows) {
    if (nextOffset === undefined) {
      return textResult(read.content, details);
    }
    const marker = buildFsReadTruncationMarker({
      shown: read.content.length,
      received: read.content.length,
      receivedBytes,
      ...(read.size === undefined ? {} : { size: read.size }),
      continueAt: nextOffset,
    });
    return textResult(`${read.content}\n${marker}`, details);
  }
  const filePath = fsReadTempPath({ sourcePath: read.path, encoding: read.encoding });
  const written = await writeFsReadPayloadToFile(filePath, read);
  // The sentence lands whatever the model is; the file is where the rest is.
  const content: AgentToolResult<unknown>["content"] = [
    { type: "text", text: describeFsReadFile(read, written.bytes) },
  ];
  // A binary file has no head in the transcript to hang a marker on, so its cut is said in a line of its own.
  if (cut && read.encoding === "base64") {
    content.push({ type: "text", text: cut });
  }
  if (read.encoding === "utf8") {
    content.push({ type: "text", text: read.content.slice(0, FS_READ_INLINE_CHARS) });
    content.push({
      type: "text",
      text: buildFsReadTruncationMarker({
        shown: FS_READ_INLINE_CHARS,
        received: read.content.length,
        receivedBytes,
        ...(read.size === undefined ? {} : { size: read.size }),
        ...(nextOffset === undefined ? {} : { continueAt: nextOffset }),
        filePath: written.path,
      }),
    });
  }
  content.push({ type: "text", text: describeFsReadSaved(written.path) });
  return { content, details: { ...details, localPath: written.path } };
}

/**
 * Which window a Control verb acts on.
 *
 * The model names it the way a person would: the id it read out of `windows` or
 * a snapshot, or part of the title. A bare number is already an id, and taking
 * it as one saves an input verb a `windows.list` round trip on somebody's
 * computer before every single click.
 */
async function resolveControlWindow(params: {
  gatewayOpts: GatewayCallOptions;
  computer: SidekickComputer;
  window: string;
}): Promise<string | number> {
  const wanted = params.window.trim();
  if (isWindowId(wanted)) {
    return windowParam(wanted);
  }
  const listed = await invokeSidekickCommand({
    gatewayOpts: params.gatewayOpts,
    computer: params.computer,
    command: WINDOWS_LIST_COMMAND,
  });
  return windowParam(resolveWindowId(parseWindowsPayload(listed), wanted));
}

/**
 * A node call with a clock around it.
 *
 * The gateway log times the whole call, network included, so a slow computer
 * and a slow link read the same. Timing each leg here, beside the companion's
 * own `tookMs` when it sends one, is what separates them.
 */
async function timedSidekickCommand(params: {
  gatewayOpts: GatewayCallOptions;
  computer: SidekickComputer;
  command: string;
  commandParams?: Record<string, unknown>;
  leg: SidekickStepLeg;
}): Promise<{ payload: unknown; timing: SidekickLegTiming }> {
  const startedAt = Date.now();
  const payload = await invokeSidekickCommand(params);
  return { payload, timing: sidekickLegTiming(params.leg, Date.now() - startedAt, payload) };
}

/**
 * The legs of a composed step on this computer, each under its own verb's mode, so a refusal on a reading leg
 * names what reading a window needs rather than what clicking in it needs.
 */
function sidekickLegCall(gatewayOpts: GatewayCallOptions, computer: SidekickComputer): SidekickLegCall {
  return async (command, commandParams, leg) =>
    await timedSidekickCommand({
      gatewayOpts,
      computer: { ...computer, needs: SIDEKICK_CONTROL_MODE_NEEDED[command] ?? computer.needs },
      command,
      commandParams,
      leg,
    });
}

/**
 * What a leg said when it refused, in the one form every reader of one needs:
 * a sentence for a follow-up that could not be run, and the text a stale-token
 * retry has to recognise.
 */
function refusalText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The element a `find` names, resolved against the window as it is right now.
 *
 * One scoped snapshot, then the tool's own filtering, because the companion's
 * `query` returns the matching elements AND their ancestors: the window itself
 * comes back whenever anything inside it matched, and clicking the window is
 * not clicking the button in it.
 *
 * A find naming only a role has no label to scope by, so it asks for the whole
 * window -- `uiSnapshotParams` drops an absent `query` -- and the role filter
 * below does all of the narrowing. The cap is what keeps that affordable.
 *
 * Nothing is sent unless exactly one row answers. Zero and several are both
 * refusals that throw, so the action never leaves the gateway -- a guess here
 * presses a button nobody chose, and the two refusals carry what the lookup saw
 * so the next call can be right in one turn.
 */
async function sidekickFindElement(params: {
  gatewayOpts: GatewayCallOptions;
  computer: SidekickComputer;
  window: string | number;
  find: SidekickElementFind;
  memory: SidekickSnapshotMemory;
}): Promise<{ element: SidekickElement; timing: SidekickLegTiming }> {
  const { gatewayOpts, computer, find } = params;
  const undeclared = sidekickUndeclaredMessage(computer.node, UI_SNAPSHOT_COMMAND);
  if (undeclared) {
    throw new Error(undeclared);
  }
  const { payload, timing } = await timedSidekickCommand({
    gatewayOpts,
    // The snapshot's own mode, not the action's, as the check leg does: a
    // refusal here must name what reading a window needs.
    computer: { ...computer, needs: SIDEKICK_CONTROL_MODE_NEEDED[UI_SNAPSHOT_COMMAND] ?? computer.needs },
    command: UI_SNAPSHOT_COMMAND,
    commandParams: {
      window: params.window,
      ...uiSnapshotParams({ query: find.label, maxElements: SIDEKICK_FIND_MAX_ELEMENTS }),
    },
    leg: "find",
  });
  const snapshot = parseUiSnapshotPayload(payload);
  params.memory.remember(computer.node.nodeId, snapshot);
  const matches = findElementMatches(snapshot.elements, find);
  const element = pickFoundElement(matches, find);
  if (!element) {
    throw new Error(
      matches.length === 0 ? sidekickFindNoMatchText({ find, snapshot }) : sidekickFindSeveralText({ find, matches }),
    );
  }
  return { element, timing };
}

/** One lookup and one action after it, retried once and only for a stale token. */
const SIDEKICK_FIND_ATTEMPTS = 2;

/**
 * The action, with its element found by name first.
 *
 * The race this retries is real and narrow: between the lookup and the action
 * the window can redraw, which invalidates every token of the snapshot the
 * lookup took. That is safe to retry because the companion checks a token for
 * staleness BEFORE it delivers anything, so `SIDEKICK_STALE_ELEMENT` means nothing
 * happened and only the handle was wrong. No other refusal is retried -- a
 * takeover, a paused user or a mode are the computer's answer, and sending the
 * action again is how one click becomes two orders.
 */
async function sidekickFoundAction(params: {
  gatewayOpts: GatewayCallOptions;
  computer: SidekickComputer;
  command: string;
  window: string | number;
  verbParams: Record<string, unknown>;
  find: SidekickElementFind;
  memory: SidekickSnapshotMemory;
}): Promise<{ found: SidekickElement; legs: SidekickLegTiming[]; payload: unknown }> {
  const legs: SidekickLegTiming[] = [];
  for (let attempt = 1; ; attempt += 1) {
    const lookup = await sidekickFindElement(params);
    legs.push(lookup.timing);
    try {
      const acted = await timedSidekickCommand({
        gatewayOpts: params.gatewayOpts,
        computer: params.computer,
        command: params.command,
        commandParams: { window: params.window, ...params.verbParams, element: lookup.element.token },
        leg: "action",
      });
      legs.push(acted.timing);
      return { found: lookup.element, legs, payload: acted.payload };
    } catch (err) {
      if (attempt >= SIDEKICK_FIND_ATTEMPTS || !isSidekickStaleElementRefusal(refusalText(err))) {
        throw err;
      }
    }
  }
}

/**
 * One input verb, end to end: refuse what the computer does not offer, build
 * and validate the verb's own params, resolve the window, find the element when
 * it was named rather than held, invoke, then read the action document back as
 * one line -- and, when the call asked for them, run the check and the snapshot
 * that would otherwise have been two more model turns.
 *
 * The verb's params AND the check are built BEFORE the window is resolved so a
 * malformed call -- a click with neither an element nor a coordinate, a check
 * naming no element -- is refused here rather than after a listing has already
 * run on the person's machine, and never after a click has landed.
 *
 * The order past that is the point of the feature. A refused or failed action
 * returns exactly what it returned before, with no follow-ups: there is nothing
 * to check. A delivered one runs the check, and then the snapshot WHATEVER the
 * check said, because the state matters most when the answer is unsatisfied or
 * unknown. And a follow-up that fails does not fail the call: the window may
 * have closed because Save worked, and an error there invites a second press.
 */
async function sidekickInputResult(params: {
  gatewayOpts: GatewayCallOptions;
  computer: SidekickComputer;
  command: string;
  window: string;
  verbParams: Record<string, unknown>;
  find?: SidekickElementFind;
  check?: { predicate: SidekickVerifyPredicate; timeoutMs?: number };
  snapshot?: { query?: string; maxElements?: number };
  memory: SidekickSnapshotMemory;
}): Promise<AgentToolResult<unknown>> {
  const unsupported = unsupportedResult(params.computer, params.command);
  if (unsupported) {
    return unsupported;
  }
  const { gatewayOpts, computer } = params;
  // A param this computer's Sidekick is too old for is answered before anything is sent, the window listing too.
  const older = olderSidekickFor(computer.features, params.command, params.verbParams);
  if (older) {
    return textResult(older.text, {
      status: "unsupported",
      nodeId: computer.node.nodeId,
      command: params.command,
      param: older.param,
      cap: older.cap,
    });
  }
  const window = await resolveControlWindow({ gatewayOpts, computer, window: params.window });
  const timings: SidekickLegTiming[] = [];
  let found: SidekickElement | undefined;
  let payload: unknown;
  if (params.find) {
    const acted = await sidekickFoundAction({
      gatewayOpts,
      computer,
      command: params.command,
      window,
      verbParams: params.verbParams,
      find: params.find,
      memory: params.memory,
    });
    found = acted.found;
    payload = acted.payload;
    timings.push(...acted.legs);
  } else {
    const acted = await timedSidekickCommand({
      gatewayOpts,
      computer,
      command: params.command,
      commandParams: { window, ...params.verbParams },
      leg: "action",
    });
    payload = acted.payload;
    timings.push(acted.timing);
  }
  const action = parseSidekickActionPayload(payload);
  const undelivered = sidekickUndeliveredActionText(action);
  if (undelivered) {
    throw new Error(undelivered);
  }
  const notes: string[] = [];
  const step: SidekickStep = { action, ...(found ? { found } : {}) };
  for (const timing of timings) {
    const slow = slowLegSentence(timing, { action: action.action });
    if (slow) {
      notes.push(slow);
    }
  }
  const followed = await runSidekickFollowUps({
    call: sidekickLegCall(gatewayOpts, computer),
    undeclared: (command) => sidekickUndeclaredMessage(computer.node, command),
    refusalText,
    window,
    ...(params.check ? { check: params.check } : {}),
    ...(params.snapshot ? { snapshot: params.snapshot } : {}),
  });
  timings.push(...followed.timings);
  notes.push(...followed.notes);
  if (followed.check) {
    step.check = followed.check;
  }
  if (followed.checkUnrun !== undefined) {
    step.checkUnrun = followed.checkUnrun;
  }
  if (followed.snapshot) {
    step.snapshot = followed.snapshot;
    step.snapshotRows = snapshotRowsFor(params.snapshot?.maxElements);
    params.memory.remember(computer.node.nodeId, followed.snapshot);
  }
  if (followed.snapshotUnrun !== undefined) {
    step.snapshotUnrun = followed.snapshotUnrun;
  }
  step.notes = notes;
  return textResult(describeSidekickStep(step), {
    ...action,
    timings,
    ...(found ? { found } : {}),
    ...(step.check ? { check: { ...step.check.result, predicate: step.check.predicate } } : {}),
    ...(step.checkUnrun ? { checkUnrun: step.checkUnrun } : {}),
    ...(step.snapshot ? { snapshot: step.snapshot } : {}),
    ...(step.snapshotUnrun ? { snapshotUnrun: step.snapshotUnrun } : {}),
  });
}

/** The four flattened predicate params, as an input action may carry them. */
const STEP_CHECK_PARAMS = ["exists", "valueEquals", "enabled", "selected"] as const;

/**
 * The check an input action carries, in the same params `ui_verify` takes.
 *
 * One difference, and it is deliberate: with none of them there is no check,
 * where `ui_verify` with none asks whether the window is open. An action that
 * asked nothing should not spend a round trip on somebody's computer proving
 * the window it just clicked in is still there.
 */
function readStepCheck(
  params: Record<string, unknown>,
): { predicate: SidekickVerifyPredicate; timeoutMs?: number } | undefined {
  if (!STEP_CHECK_PARAMS.some((key) => params[key] !== undefined && params[key] !== null)) {
    return undefined;
  }
  const predicate = verifyPredicate({
    exists: readVerifyMatch(params, "exists"),
    valueEquals: readVerifyMatch(params, "valueEquals"),
    enabled: readVerifyMatch(params, "enabled"),
    selected: readVerifyMatch(params, "selected"),
  });
  const timeoutMs = params.verifyTimeoutMs;
  return {
    predicate,
    ...(typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
  };
}

/**
 * `ui_snapshot`'s two scoping params, which `snapshotAfter` reuses as they are. `maxElements` asks the computer for
 * that many and shows that many rows, up to `SNAPSHOT_ROWS_CEILING`.
 */
function readSnapshotScope(params: Record<string, unknown>): { query?: string; maxElements?: number } {
  const query = readStringParam(params, "query");
  const maxElements = params.maxElements;
  return {
    ...(query === undefined ? {} : { query }),
    ...(typeof maxElements === "number" && Number.isFinite(maxElements)
      ? { maxElements: snapshotRowsFor(maxElements) }
      : {}),
  };
}

function isPairingRequiredMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("pairing required") || lower.includes("not_paired");
}

function extractPairingRequestId(message: string): string | null {
  const match = message.match(/\(requestId:\s*([^)]+)\)/i);
  if (!match) {
    return null;
  }
  const value = (match[1] ?? "").trim();
  return value.length > 0 ? value : null;
}

/**
 * Which element a check means: its role, its label, or both.
 *
 * The same four params serve `ui_verify` and the check an input action carries,
 * so the description says both and a model learns one spelling of "the check".
 */
function verifyElementSchema(description: string) {
  return Type.Object(
    {
      role: Type.Optional(Type.String()),
      label: Type.Optional(
        Type.String({ description: "Matched the way ui_snapshot's query is: the label contains it." }),
      ),
    },
    { description },
  );
}

/** One step of `input_steps`: the input verb's own fields, named as on a single action. */
const InputStepSchema = Type.Object({
  kind: stringEnum(INPUT_STEP_KINDS),
  find: Type.Optional(
    Type.Unknown({
      description:
        'click and type: the element in your own words ("the Save button", "the email field"), or {role?, label} to match its label as ui_snapshot shows it.',
    }),
  ),
  element: Type.Optional(
    Type.String({
      description: "click and type: a token from your last ui_snapshot of this window, in place of find.",
    }),
  ),
  text: Type.Optional(Type.String({ description: "type: the text to type." })),
  replace: Type.Optional(
    Type.Boolean({ description: 'type: set the field to text instead of typing into it; "" clears it.' }),
  ),
  keys: Type.Optional(Type.String({ description: 'key: "tab", "ctrl+s"; modifiers first, one key last.' })),
  dx: Type.Optional(Type.Number({ description: "scroll: lines, positive right." })),
  dy: Type.Optional(Type.Number({ description: "scroll: lines, positive down." })),
  x: Type.Optional(Type.Number({ description: "click: window pixels (image pixels with capture), with y." })),
  y: Type.Optional(Type.Number({ description: "click: window pixels (image pixels with capture), with x." })),
  capture: Type.Optional(
    Type.String({ description: "click and drag: this step's points are in this capture's image pixels." }),
  ),
  button: optionalStringEnum(SIDEKICK_CLICK_BUTTONS),
  foreground: Type.Optional(Type.Boolean({ description: "Take the real pointer and keyboard for this step." })),
  from: Type.Optional(Type.Object({ x: Type.Number(), y: Type.Number() })),
  to: Type.Optional(Type.Object({ x: Type.Number(), y: Type.Number() })),
  fromElement: Type.Optional(Type.String()),
  toElement: Type.Optional(Type.String()),
  dragPath: Type.Optional(
    Type.Array(Type.Object({ x: Type.Number(), y: Type.Number() }), {
      description: "drag: 2 to 500 points, the whole stroke, in place of from and to.",
    }),
  ),
  durationMs: Type.Optional(Type.Number({ description: "drag: the whole stroke's time, at most 10000." })),
});

// Flattened schema: runtime validates per-action requirements.
const NodesToolSchema = Type.Object({
  action: stringEnum(NODES_TOOL_ACTIONS),
  gatewayUrl: Type.Optional(Type.String()),
  gatewayToken: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Number()),
  node: Type.Optional(Type.String()),
  requestId: Type.Optional(Type.String()),
  // rename
  name: Type.Optional(
    Type.String({
      description:
        'rename: the device\'s new name. A name another paired device already shows is refused; "" gives it its own name back.',
    }),
  ),
  // notify
  title: Type.Optional(Type.String()),
  body: Type.Optional(Type.String()),
  sound: Type.Optional(Type.String()),
  priority: optionalStringEnum(NOTIFY_PRIORITIES),
  delivery: optionalStringEnum(NOTIFY_DELIVERIES),
  // camera_snap / camera_clip
  facing: optionalStringEnum(CAMERA_FACING, {
    description: "camera_snap: front/back/both; camera_clip: front/back only.",
  }),
  maxWidth: Type.Optional(Type.Number()),
  quality: Type.Optional(
    Type.Number({
      description: "camera_snap: 0 to 1. screen_capture: JPEG quality 1 to 100, 80 by default.",
    }),
  ),
  delayMs: Type.Optional(Type.Number()),
  deviceId: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Number()),
  duration: Type.Optional(Type.String()),
  durationMs: Type.Optional(
    Type.Number({
      maximum: 300_000,
      description:
        "camera_clip/screen_record: how long to record. input_drag: how long the whole stroke takes, 400 by default, at most 10000.",
    }),
  ),
  includeAudio: Type.Optional(Type.Boolean()),
  // screen_record
  fps: Type.Optional(Type.Number()),
  screenIndex: Type.Optional(Type.Number()),
  outPath: Type.Optional(Type.String()),
  // screen_capture / displays / windows (Sidekick computers)
  display: Type.Optional(
    Type.String({
      description: "screen_capture: display id from the displays action. Omit for the primary display.",
    }),
  ),
  window: Type.Optional(
    Type.String({
      description:
        "screen_capture and the ui_/input_ actions: a window id from the windows action, or part of its title.",
    }),
  ),
  verbose: Type.Optional(
    Type.Boolean({
      description: "displays/windows: return every field the computer sent, bounds included.",
    }),
  ),
  maxLongEdge: Type.Optional(
    Type.Number({
      description:
        "screen_capture: the longest side the image may have, in px. Defaults to this model's own limit, so the image's pixels map straight onto the window's; 800 is enough for a rough look.",
    }),
  ),
  format: optionalStringEnum(SCREEN_CAPTURE_FORMATS, {
    description:
      "screen_capture: jpeg (the default: small, for finding where to act) or png (lossless: to show the person, or for fine text).",
  }),
  region: Type.Optional(
    Type.Object(
      { x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() },
      {
        description:
          "screen_capture: only this rectangle of the window's (or display's) own pixels, cropped at full resolution before any shrink: for reading small text.",
      },
    ),
  ),
  capture: Type.Optional(
    Type.String({
      description:
        "input_click, input_drag and input_steps: a screen_capture's captureId (\"cap-17\"); every x and y in the call is then in that image's pixels and Sidekick maps them onto the window.",
    }),
  ),
  // ui_snapshot / ui_verify / input_* (Sidekick Control)
  query: Type.Optional(
    Type.String({
      description:
        "ui_snapshot and snapshotAfter: keep only the elements whose label contains this, plus their parents.",
    }),
  ),
  maxElements: Type.Optional(
    Type.Number({
      description:
        "ui_snapshot and snapshotAfter: how many elements the computer sends back and the table shows: 60 by default, up to 300.",
    }),
  ),
  element: Type.Optional(
    Type.String({
      description:
        "input_*: an element token from the last ui_snapshot of this window. Without one, input_click and input_type take find instead.",
    }),
  ),
  find: Type.Optional(
    Type.Object(
      {
        role: Type.Optional(
          Type.String({ description: "The computer's own role name, as the ui_snapshot table spells it." }),
        ),
        label: Type.Optional(
          Type.String({ description: "Matched the way ui_snapshot's query is: the label contains it." }),
        ),
      },
      {
        description:
          "input_click and input_type: name the element instead of passing element. Acts only on exactly one match; none or several is refused with what it found. " +
          "A role on its own works when the window holds one element of that role, which is how to name a Mac text area, whose label is its own text.",
      },
    ),
  ),
  x: Type.Optional(
    Type.Number({ description: "input_click: window pixels from its top-left (image pixels with capture), with y." }),
  ),
  y: Type.Optional(
    Type.Number({ description: "input_click: window pixels from its top-left (image pixels with capture), with x." }),
  ),
  button: optionalStringEnum(SIDEKICK_CLICK_BUTTONS, { description: "input_click and input_drag: defaults to left." }),
  from: Type.Optional(
    Type.Object(
      { x: Type.Number(), y: Type.Number() },
      { description: "input_drag: where the drag starts, in window pixels from its top-left." },
    ),
  ),
  to: Type.Optional(
    Type.Object(
      { x: Type.Number(), y: Type.Number() },
      { description: "input_drag: where it ends, in window pixels from its top-left." },
    ),
  ),
  fromElement: Type.Optional(
    Type.String({ description: "input_drag: start on this element instead, a token from ui_snapshot." }),
  ),
  toElement: Type.Optional(
    Type.String({ description: "input_drag: end on this element instead, a token from ui_snapshot." }),
  ),
  dragPath: Type.Optional(
    Type.Array(Type.Object({ x: Type.Number(), y: Type.Number() }), {
      description:
        "input_drag: the whole stroke as 2 to 500 points in window pixels, pressed at the first and released at the last, in place of from and to: a curve, a signature, a shape.",
    }),
  ),
  text: Type.Optional(Type.String({ description: "input_type: the text to type." })),
  replace: Type.Optional(
    Type.Boolean({
      description:
        'input_type: set the field\'s value to text instead of typing into it, which is how to clear ("") or overwrite a field. Needs element or find; never with foreground.',
    }),
  ),
  keys: Type.Optional(Type.String({ description: 'input_key: "return", "ctrl+s"; modifiers first, one key last.' })),
  dx: Type.Optional(Type.Number({ description: "input_scroll: lines, positive right. One axis per call." })),
  dy: Type.Optional(Type.Number({ description: "input_scroll: lines, positive down. One axis per call." })),
  foreground: Type.Optional(
    Type.Boolean({
      description:
        "input_click/type/key/scroll: take the real pointer and keyboard. Needs the user's Allow once in Sidekick, or auto takeover. input_drag always takes it.",
    }),
  ),
  snapshotAfter: Type.Optional(
    Type.Boolean({
      description:
        "input_*: snapshot the same window after the action and return the element table with it, scoped by query and maxElements. Saves a second call.",
    }),
  ),
  steps: Type.Optional(
    Type.Array(InputStepSchema, {
      maxItems: INPUT_STEPS_MAX,
      description: `input_steps: up to ${INPUT_STEPS_MAX} steps run in order on one window in one call: a form's fields, then its Save last. Each step finds its element just before it runs. A click or drag may name points instead (x and y, or from/to/dragPath), in a capture's image pixels with capture, which steps share when given beside them. Stops at the first step that fails or whose element is not clearly one, before a click on an element that would commit (pay, order, send, delete or publish) unless it is the last step (an Enter key or typed text with a line break may only be the last step too), and before any step while a dialog or another window of the app is in front, which it shows. The check and snapshotAfter come after the last step.`,
    }),
  ),
  exists: Type.Optional(
    verifyElementSchema("ui_verify, or an input_* check: this element is there. One check per call."),
  ),
  valueEquals: Type.Optional(
    Type.Object(
      {
        role: Type.Optional(Type.String()),
        label: Type.Optional(Type.String()),
        value: Type.String(),
      },
      { description: "ui_verify, or an input_* check: this element reads exactly this. One check per call." },
    ),
  ),
  enabled: Type.Optional(verifyElementSchema("ui_verify, or an input_* check: this element is enabled.")),
  selected: Type.Optional(verifyElementSchema("ui_verify, or an input_* check: this element is selected.")),
  verifyTimeoutMs: Type.Optional(
    Type.Number({ description: "ui_verify and an input_* check: how long the computer waits for it to come true." }),
  ),
  // fs_* (Sidekick Files, inside the folders the user granted)
  path: Type.Optional(
    Type.String({
      description: "fs_*: an absolute path on the computer, or one starting with ~. Inside a granted folder.",
    }),
  ),
  depth: Type.Optional(Type.Number({ description: "fs_list: how many levels down to list. Defaults to 1." })),
  includeHidden: Type.Optional(Type.Boolean({ description: "fs_list: include dotfiles and hidden files." })),
  offset: Type.Optional(
    Type.Number({
      description: "fs_read: bytes from the start of the file to begin at; leave out to read the whole file.",
    }),
  ),
  maxBytes: Type.Optional(
    Type.Number({
      description: "fs_read: how many bytes to read in this call, at most 8 MiB; leave out to read the whole file.",
    }),
  ),
  content: Type.Optional(Type.String({ description: "fs_write: the text to write." })),
  append: Type.Optional(Type.Boolean({ description: "fs_write: add to the end instead of replacing the file." })),
  createDirs: Type.Optional(Type.Boolean({ description: "fs_write: create missing parent folders." })),
  // a phone: photos_*, documents_pick, location_get, calendar_events, camera_take, contacts_pick, reminders_*,
  // clipboard_read, place_*
  reason: Type.Optional(
    Type.String({
      maxLength: 500,
      description:
        "Why, in one line. Every phone action (photos_*, documents_pick, location_get, calendar_events, camera_take, contacts_pick, reminders_*, clipboard_read, place_*): a short sentence the person reads on their phone before they decide.",
    }),
  ),
  dueISO: Type.Optional(Type.String({ description: "reminders_add: when it is due (ISO 8601). Leave out for none." })),
  notes: Type.Optional(Type.String({ maxLength: 1000, description: "reminders_add: notes under the title." })),
  placeName: Type.Optional(
    Type.String({ maxLength: 80, description: "place_watch: what the person calls the place, such as Home." }),
  ),
  lat: Type.Optional(
    Type.Number({
      description: "place_watch: the place's latitude. Leave lat and lon out for where the person is now.",
    }),
  ),
  lon: Type.Optional(Type.Number({ description: "place_watch: the place's longitude, with lat." })),
  radiusMeters: Type.Optional(
    Type.Number({ description: "place_watch: how far around the place counts as there, 100 to 5000, 150 by default." }),
  ),
  on: optionalStringEnum(PHONE_PLACE_ON, {
    description: "place_watch: tell you when the person arrives, leaves, or both (the default).",
  }),
  placeId: Type.Optional(Type.String({ description: "place_unwatch: the id place_watch or place_list gave." })),
  startISO: Type.Optional(Type.String({ description: "calendar_events: from when (ISO 8601). Defaults to now." })),
  endISO: Type.Optional(
    Type.String({ description: "calendar_events: until when (ISO 8601). Defaults to a week after startISO." }),
  ),
  // location_get
  maxAgeMs: Type.Optional(Type.Number()),
  locationTimeoutMs: Type.Optional(Type.Number()),
  desiredAccuracy: optionalStringEnum(LOCATION_ACCURACY),
  // notifications_action
  notificationAction: optionalStringEnum(NOTIFICATIONS_ACTIONS),
  notificationKey: Type.Optional(Type.String()),
  notificationReplyText: Type.Optional(Type.String()),
  // run
  command: Type.Optional(Type.Array(Type.String())),
  cwd: Type.Optional(Type.String()),
  env: Type.Optional(Type.Array(Type.String())),
  commandTimeoutMs: Type.Optional(Type.Number()),
  invokeTimeoutMs: Type.Optional(Type.Number()),
  needsScreenRecording: Type.Optional(Type.Boolean()),
  // invoke
  invokeCommand: Type.Optional(Type.String()),
  invokeParamsJson: Type.Optional(Type.String()),
  confirm: Type.Optional(Type.String({ maxLength: 200, description: "Token from a confirm-required reply." })),
});

export function createNodesTool(options?: {
  agentSessionKey?: string;
  agentChannel?: GatewayMessageChannel;
  agentAccountId?: string;
  currentChannelId?: string;
  currentThreadTs?: string | number;
  config?: PlayerOneConfig;
  modelHasVision?: boolean;
  /** The turn's model, whose image limits a capture is held to (`model-image-limits.ts`). */
  modelProvider?: string;
  modelId?: string;
  allowMediaInvokeCommands?: boolean;
  /** The turn `input_steps` locates elements named in words for, and asks the commit question for. */
  locate?: LocateContext;
}): AnyAgentTool {
  const sessionKey = options?.agentSessionKey?.trim() || undefined;
  const turnSourceChannel = options?.agentChannel?.trim() || undefined;
  const turnSourceTo = options?.currentChannelId?.trim() || undefined;
  const turnSourceAccountId = options?.agentAccountId?.trim() || undefined;
  const turnSourceThreadId = options?.currentThreadTs;
  const agentId = resolveSessionAgentId({
    sessionKey: options?.agentSessionKey,
    config: options?.config,
  });
  const imageSanitization = resolveImageSanitizationLimits(options?.config, {
    provider: options?.modelProvider,
    id: options?.modelId,
  });
  // One run's: the snapshots it has read, so a token can be named.
  const memory = new SidekickSnapshotMemory();
  const locate = options?.locate ?? null;
  return {
    label: "Nodes",
    name: "nodes",
    ownerOnly: true,
    description:
      "Discover and control paired nodes and the user's own computers (status/describe/devices/forget/rename/screen_capture/displays/windows/pairing/notify/camera/photos/location/notifications). " +
      "On the user's phone (Sidekick iOS or Android, platform ios or android): photos_latest (the newest photos, limit), photos_pick (one photo the person picks), documents_pick (one file the person picks), location_get, calendar_events (startISO, endISO, limit), camera_take (a new photo the person takes), contacts_pick (query: the person picks which matching contacts go, name, phones and emails only), reminders_list and reminders_add (title, dueISO, notes; iPhone only, the person confirms every new one), clipboard_read (the clipboard's text, which the person sees first; it may hold a password or a code, so use it and do not repeat it back whole) and place_watch (placeName, lat and lon or neither for where they are now, radiusMeters, on; iPhone only, the person confirms and may change it), place_list and place_unwatch (placeId) are all it answers; give reason, which the person reads on the phone. A watched place's arrivals and departures come into this chat as a place event. Each kind is off until the person allows it on the phone, and may ask them first: a refusal that starts \"not allowed on this phone\" or a decline is the person's answer, so tell them and do not retry. " +
      "On a Sidekick computer: displays and windows list what is on screen, screen_capture takes a screenshot of a display or a window and ui_snapshot lists a window's elements (all of them need Observe only or higher), screen_record records the screen (needs Change things or higher); a computer that does not offer the verb says so. " +
      "input_click/input_type/input_key/input_scroll act on a window's elements by token (needs Change things or higher); most actions come back delivered but unproven, so give the action the check that proves it (exists/valueEquals/enabled/selected), plus snapshotAfter: true when you will act in that window again, and the computer runs them in one call; after the last action there, such as a form's final Save, give the check alone. " +
      'input_type with replace: true sets a field\'s value instead of typing into it, so it clears ("") or overwrites a field without selecting its text first. ' +
      "input_click and input_type also take find ({label?, role?}) in place of element, which looks the element up by name and acts only on exactly one match. " +
      "input_steps runs a list of clicks, typing, keys, scrolls and drags on one window in one call (steps), each named in words or by token, and stops where it must, saying why. " +
      "input_drag draws and drags between two points or elements, or along dragPath (2 to 500 points) for a curve or a shape: it has no accessibility route, so it always takes the real pointer, which asks the user to allow a takeover once unless they have turned auto takeover on. " +
      'A refusal that starts "update Sidekick" means that computer\'s Sidekick is too old for the param it names: tell the user. ' +
      "fs_list/fs_stat/fs_read/fs_write work on the files inside the folders the user granted (the connection page on a desktop, /etc/sidekick/access.toml on Linux), which the standing line for that computer names; a computer in Full access grants no list and every file its owner can open is reachable. " +
      "fs_read reads a whole file by itself up to 8 MiB (it is a page of one when given offset or maxBytes); a longer file comes back cut, saying the size and the offset to read on from. " +
      "devices lists the paired computers and forget removes one pairing (deviceId as devices lists it, or node). rename names a paired computer or browser (deviceId or node, name) and answers with the name it now has, which is the name its standing line and node use; a name another device already shows is refused, and an empty name gives it its own name back.",
    parameters: NodesToolSchema,
    execute: async (_toolCallId, args, signal) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      const gatewayOpts = readGatewayCallOptions(params);
      // Remembered so a SIDEKICK_* refusal thrown by the gateway can still name
      // the mode the computer was advertising when the call went out.
      let sidekickMode: string | undefined;
      let sidekickNeeds: string | undefined;
      let sidekickRoots: string | undefined;
      let sidekickPlatform: string | undefined;
      let sidekickCall = false;
      let sidekickControlCall = false;
      let sidekickFilesCall = false;
      const sidekickComputer = async (command: string, node?: string): Promise<SidekickComputer> => {
        const computer = await resolveSidekickComputer(gatewayOpts, node ?? readStringParam(params, "node"), command);
        sidekickMode = computer.mode;
        sidekickNeeds = computer.needs;
        sidekickRoots = computer.roots;
        sidekickPlatform = computer.platform;
        sidekickCall = true;
        sidekickControlCall = computer.control;
        sidekickFilesCall = computer.files;
        return computer;
      };

      // Who asks from a phone and why: the phone shows both and keeps them in its log.
      const askedBy = () =>
        phoneRequester({ agentId, config: options?.config, reason: readStringParam(params, "reason"), sessionKey });
      // One of the phone's own actions, with two minutes for the person to read it and decide.
      const askPhone = async (command: string, commandParams: Record<string, unknown> = {}) =>
        await invokeNodeCommandPayload({
          gatewayOpts,
          sessionKey,
          node: readStringParam(params, "node", { required: true }),
          command,
          commandParams: { ...commandParams, ...askedBy() },
          invokeTimeoutMs: PHONE_INVOKE_TIMEOUT_MS,
        });

      try {
        switch (action) {
          case "status":
            return jsonResult(await callGatewayTool("node.list", gatewayOpts, {}));
          case "describe": {
            const node = readStringParam(params, "node", { required: true });
            const nodeId = await resolveNodeId(gatewayOpts, node);
            return jsonResult(await callGatewayTool("node.describe", gatewayOpts, { nodeId }));
          }
          case "devices":
          case "forget":
          case "rename":
            return await runNodesDeviceAction(action, {
              gatewayOpts,
              params,
              agentId,
              sessionKey,
              turnSourceChannel,
              turnSourceTo,
              turnSourceAccountId,
              turnSourceThreadId,
            });
          case "pending":
            return jsonResult(await callGatewayTool("node.pair.list", gatewayOpts, {}));
          case "approve": {
            const requestId = readStringParam(params, "requestId", {
              required: true,
            });
            return jsonResult(
              await callGatewayTool("node.pair.approve", gatewayOpts, {
                requestId,
              }),
            );
          }
          case "reject": {
            const requestId = readStringParam(params, "requestId", {
              required: true,
            });
            return jsonResult(
              await callGatewayTool("node.pair.reject", gatewayOpts, {
                requestId,
              }),
            );
          }
          case "notify": {
            const node = readStringParam(params, "node", { required: true });
            const title = typeof params.title === "string" ? params.title : "";
            const body = typeof params.body === "string" ? params.body : "";
            if (!title.trim() && !body.trim()) {
              throw new Error("title or body required");
            }
            const nodeId = await resolveNodeId(gatewayOpts, node);
            recordNodeUse({ nodeId, sessionKey });
            await callGatewayTool("node.invoke", gatewayOpts, {
              nodeId,
              command: "system.notify",
              params: {
                title: title.trim() || undefined,
                body: body.trim() || undefined,
                sound: typeof params.sound === "string" ? params.sound : undefined,
                priority: typeof params.priority === "string" ? params.priority : undefined,
                delivery: typeof params.delivery === "string" ? params.delivery : undefined,
              },
              idempotencyKey: crypto.randomUUID(),
            });
            return jsonResult({ ok: true });
          }
          case "camera_snap": {
            const node = readStringParam(params, "node", { required: true });
            const resolvedNode = await resolveNode(gatewayOpts, node);
            const nodeId = resolvedNode.nodeId;
            const facingRaw = typeof params.facing === "string" ? params.facing.toLowerCase() : "front";
            const facings: CameraFacing[] =
              facingRaw === "both"
                ? ["front", "back"]
                : facingRaw === "front" || facingRaw === "back"
                  ? [facingRaw]
                  : (() => {
                      throw new Error("invalid facing (front|back|both)");
                    })();
            const maxWidth =
              typeof params.maxWidth === "number" && Number.isFinite(params.maxWidth) ? params.maxWidth : 1600;
            const quality =
              typeof params.quality === "number" && Number.isFinite(params.quality) ? params.quality : 0.95;
            const delayMs =
              typeof params.delayMs === "number" && Number.isFinite(params.delayMs) ? params.delayMs : undefined;
            const deviceId =
              typeof params.deviceId === "string" && params.deviceId.trim() ? params.deviceId.trim() : undefined;
            if (deviceId && facings.length > 1) {
              throw new Error("facing=both is not allowed when deviceId is set");
            }

            const content: AgentToolResult<unknown>["content"] = [];
            const details: Array<Record<string, unknown>> = [];

            for (const facing of facings) {
              recordNodeUse({ nodeId, sessionKey });
              const raw = await callGatewayTool<{ payload: unknown }>("node.invoke", gatewayOpts, {
                nodeId,
                command: "camera.snap",
                params: {
                  facing,
                  maxWidth,
                  quality,
                  format: "jpg",
                  delayMs,
                  deviceId,
                },
                idempotencyKey: crypto.randomUUID(),
              });
              const payload = parseCameraSnapPayload(raw?.payload);
              const normalizedFormat = payload.format.toLowerCase();
              if (normalizedFormat !== "jpg" && normalizedFormat !== "jpeg" && normalizedFormat !== "png") {
                throw new Error(`unsupported camera.snap format: ${payload.format}`);
              }

              const isJpeg = normalizedFormat === "jpg" || normalizedFormat === "jpeg";
              const filePath = cameraTempPath({
                kind: "snap",
                facing,
                ext: isJpeg ? "jpg" : "png",
              });
              await writeCameraPayloadToFile({
                filePath,
                payload,
                expectedHost: resolvedNode.remoteIp,
                invalidPayloadMessage: "invalid camera.snap payload",
              });
              // Always report the capture path as text: without it a no-vision model
              // gets an empty tool result and has no idea where the photo went. The
              // capture stays for the agent (`details.media` is omitted and `nodes`
              // does not self-attach); the agent includes `MEDIA:<path>` in its own
              // reply or calls `message` when the person should see it.
              content.push({ type: "text", text: `MEDIA:${filePath}` });
              if (options?.modelHasVision && payload.base64) {
                content.push({
                  type: "image",
                  data: payload.base64,
                  mimeType: imageMimeFromFormat(payload.format) ?? (isJpeg ? "image/jpeg" : "image/png"),
                });
              }
              details.push({
                facing,
                path: filePath,
                width: payload.width,
                height: payload.height,
              });
            }

            const result: AgentToolResult<unknown> = {
              content,
              details: {
                snaps: details,
              },
            };
            return await sanitizeToolResultImages(result, "nodes:camera_snap", imageSanitization);
          }
          case "photos_latest": {
            const node = readStringParam(params, "node", { required: true });
            const resolvedNode = await resolveNode(gatewayOpts, node);
            const nodeId = resolvedNode.nodeId;
            const limitRaw =
              typeof params.limit === "number" && Number.isFinite(params.limit)
                ? Math.floor(params.limit)
                : DEFAULT_PHOTOS_LIMIT;
            const limit = Math.max(1, Math.min(limitRaw, MAX_PHOTOS_LIMIT));
            const maxWidth =
              typeof params.maxWidth === "number" && Number.isFinite(params.maxWidth)
                ? params.maxWidth
                : DEFAULT_PHOTOS_MAX_WIDTH;
            const quality =
              typeof params.quality === "number" && Number.isFinite(params.quality)
                ? params.quality
                : DEFAULT_PHOTOS_QUALITY;
            recordNodeUse({ nodeId, sessionKey });
            const raw = await callGatewayTool<{ payload: unknown }>(
              "node.invoke",
              gatewayOpts.timeoutMs ? gatewayOpts : { ...gatewayOpts, timeoutMs: PHONE_GATEWAY_TIMEOUT_MS },
              {
                nodeId,
                command: "photos.latest",
                params: {
                  limit,
                  maxWidth,
                  quality,
                  ...askedBy(),
                },
                timeoutMs: PHONE_INVOKE_TIMEOUT_MS,
                idempotencyKey: crypto.randomUUID(),
              },
            );
            return await phonePhotosResult({
              payload: raw?.payload,
              label: "nodes:photos_latest",
              remoteIp: resolvedNode.remoteIp,
              modelHasVision: options?.modelHasVision,
              imageSanitization,
            });
          }
          case "photos_pick": {
            const node = readStringParam(params, "node", { required: true });
            const resolvedNode = await resolveNode(gatewayOpts, node);
            const payload = await invokeNodeCommandPayload({
              gatewayOpts,
              sessionKey,
              nodeId: resolvedNode.nodeId,
              command: "photos.pick",
              commandParams: {
                maxWidth:
                  typeof params.maxWidth === "number" && Number.isFinite(params.maxWidth)
                    ? params.maxWidth
                    : DEFAULT_PHOTOS_MAX_WIDTH,
                quality:
                  typeof params.quality === "number" && Number.isFinite(params.quality)
                    ? params.quality
                    : DEFAULT_PHOTOS_QUALITY,
                ...askedBy(),
              },
              invokeTimeoutMs: PHONE_INVOKE_TIMEOUT_MS,
            });
            return await phonePhotosResult({
              payload,
              label: "nodes:photos_pick",
              remoteIp: resolvedNode.remoteIp,
              modelHasVision: options?.modelHasVision,
              imageSanitization,
            });
          }
          case "documents_pick": {
            const node = readStringParam(params, "node", { required: true });
            const payload = await invokeNodeCommandPayload({
              gatewayOpts,
              sessionKey,
              node,
              command: "documents.pick",
              commandParams: askedBy(),
              invokeTimeoutMs: PHONE_INVOKE_TIMEOUT_MS,
            });
            return await phoneDocumentsResult(payload);
          }
          case "calendar_events": {
            const node = readStringParam(params, "node", { required: true });
            const startISO = readStringParam(params, "startISO");
            const endISO = readStringParam(params, "endISO");
            const payload = await invokeNodeCommandPayload({
              gatewayOpts,
              sessionKey,
              node,
              command: "calendar.events",
              commandParams: {
                ...(startISO ? { startISO } : {}),
                ...(endISO ? { endISO } : {}),
                ...(typeof params.limit === "number" && Number.isFinite(params.limit)
                  ? { limit: Math.floor(params.limit) }
                  : {}),
                ...askedBy(),
              },
              invokeTimeoutMs: PHONE_INVOKE_TIMEOUT_MS,
            });
            return jsonResult(payload);
          }
          case "camera_take": {
            const node = readStringParam(params, "node", { required: true });
            const resolvedNode = await resolveNode(gatewayOpts, node);
            const facing = params.facing === "front" || params.facing === "back" ? params.facing : undefined;
            const payload = await invokeNodeCommandPayload({
              gatewayOpts,
              sessionKey,
              nodeId: resolvedNode.nodeId,
              command: "camera.take",
              commandParams: {
                maxWidth:
                  typeof params.maxWidth === "number" && Number.isFinite(params.maxWidth)
                    ? params.maxWidth
                    : DEFAULT_PHOTOS_MAX_WIDTH,
                quality:
                  typeof params.quality === "number" && Number.isFinite(params.quality)
                    ? params.quality
                    : DEFAULT_PHOTOS_QUALITY,
                ...(facing ? { facing } : {}),
                ...askedBy(),
              },
              invokeTimeoutMs: PHONE_INVOKE_TIMEOUT_MS,
            });
            return await phonePhotosResult({
              payload,
              label: "nodes:camera_take",
              remoteIp: resolvedNode.remoteIp,
              modelHasVision: options?.modelHasVision,
              imageSanitization,
            });
          }
          case "contacts_pick":
            return jsonResult(await askPhone("contacts.pick", phoneContactsPickParams(params)));
          case "reminders_list":
            return jsonResult(
              await askPhone(
                "reminders.list",
                typeof params.limit === "number" && Number.isFinite(params.limit)
                  ? { limit: Math.max(1, Math.min(100, Math.floor(params.limit))) }
                  : {},
              ),
            );
          case "reminders_add":
            return jsonResult(await askPhone("reminders.propose", phoneReminderAddParams(params)));
          case "clipboard_read":
            return jsonResult(boundedClipboard(await askPhone("clipboard.read")));
          case "place_watch":
            return jsonResult(await askPhone("place.watch", phonePlaceWatchParams(params)));
          case "place_list":
            return jsonResult(await askPhone("place.list"));
          case "place_unwatch": {
            const placeId = readStringParam(params, "placeId");
            if (!placeId) {
              throw new Error("placeId required: the id place_watch or place_list gave");
            }
            return jsonResult(await askPhone("place.unwatch", { placeId }));
          }
          case "camera_list":
          case "notifications_list":
          case "device_status":
          case "device_info":
          case "device_permissions":
          case "device_health": {
            const node = readStringParam(params, "node", { required: true });
            const command = NODE_READ_ACTION_COMMANDS[action];
            const payloadRaw = await invokeNodeCommandPayload({
              gatewayOpts,
              sessionKey,
              node,
              command,
            });
            const payload = payloadRaw && typeof payloadRaw === "object" && payloadRaw !== null ? payloadRaw : {};
            return jsonResult(payload);
          }
          case "notifications_action": {
            const node = readStringParam(params, "node", { required: true });
            const notificationKey = readStringParam(params, "notificationKey", { required: true });
            const notificationAction =
              typeof params.notificationAction === "string" ? params.notificationAction.trim().toLowerCase() : "";
            if (notificationAction !== "open" && notificationAction !== "dismiss" && notificationAction !== "reply") {
              throw new Error("notificationAction must be open|dismiss|reply");
            }
            const notificationReplyText =
              typeof params.notificationReplyText === "string" ? params.notificationReplyText.trim() : undefined;
            if (notificationAction === "reply" && !notificationReplyText) {
              throw new Error("notificationReplyText required when notificationAction=reply");
            }
            const payloadRaw = await invokeNodeCommandPayload({
              gatewayOpts,
              sessionKey,
              node,
              command: "notifications.actions",
              commandParams: {
                key: notificationKey,
                action: notificationAction,
                replyText: notificationReplyText,
              },
            });
            const payload = payloadRaw && typeof payloadRaw === "object" && payloadRaw !== null ? payloadRaw : {};
            return jsonResult(payload);
          }
          case "camera_clip": {
            const node = readStringParam(params, "node", { required: true });
            const resolvedNode = await resolveNode(gatewayOpts, node);
            const nodeId = resolvedNode.nodeId;
            const facing = typeof params.facing === "string" ? params.facing.toLowerCase() : "front";
            if (facing !== "front" && facing !== "back") {
              throw new Error("invalid facing (front|back)");
            }
            const durationMs =
              typeof params.durationMs === "number" && Number.isFinite(params.durationMs)
                ? params.durationMs
                : typeof params.duration === "string"
                  ? parseDurationMs(params.duration)
                  : 3000;
            const includeAudio = typeof params.includeAudio === "boolean" ? params.includeAudio : true;
            const deviceId =
              typeof params.deviceId === "string" && params.deviceId.trim() ? params.deviceId.trim() : undefined;
            recordNodeUse({ nodeId, sessionKey });
            const raw = await callGatewayTool<{ payload: unknown }>("node.invoke", gatewayOpts, {
              nodeId,
              command: "camera.clip",
              params: {
                facing,
                durationMs,
                includeAudio,
                format: "mp4",
                deviceId,
              },
              idempotencyKey: crypto.randomUUID(),
            });
            const payload = parseCameraClipPayload(raw?.payload);
            const filePath = await writeCameraClipPayloadToFile({
              payload,
              facing,
              expectedHost: resolvedNode.remoteIp,
            });
            return {
              content: [{ type: "text", text: `FILE:${filePath}` }],
              details: {
                facing,
                path: filePath,
                durationMs: payload.durationMs,
                hasAudio: payload.hasAudio,
              },
            };
          }
          case "screen_record": {
            const node = readStringParam(params, "node", { required: true });
            const computer = await sidekickComputer(SCREEN_RECORD_COMMAND, node);
            const unsupported = unsupportedResult(computer, SCREEN_RECORD_COMMAND);
            if (unsupported) {
              return unsupported;
            }
            const nodeId = computer.node.nodeId;
            const durationMs = Math.min(
              typeof params.durationMs === "number" && Number.isFinite(params.durationMs)
                ? params.durationMs
                : typeof params.duration === "string"
                  ? parseDurationMs(params.duration)
                  : 10_000,
              300_000,
            );
            const fps = typeof params.fps === "number" && Number.isFinite(params.fps) ? params.fps : 10;
            const screenIndex =
              typeof params.screenIndex === "number" && Number.isFinite(params.screenIndex) ? params.screenIndex : 0;
            const includeAudio = typeof params.includeAudio === "boolean" ? params.includeAudio : true;
            recordNodeUse({ nodeId, sessionKey });
            const raw = await callGatewayTool<{ payload: unknown }>("node.invoke", gatewayOpts, {
              nodeId,
              command: SCREEN_RECORD_COMMAND,
              params: {
                durationMs,
                screenIndex,
                fps,
                format: "mp4",
                includeAudio,
              },
              idempotencyKey: crypto.randomUUID(),
            });
            const recordRefusal = sidekickPayloadFailure(
              raw?.payload,
              computer.mode,
              computer.needs,
              computer.platform,
            );
            if (recordRefusal) {
              throw new Error(recordRefusal);
            }
            const payload = parseScreenRecordPayload(raw?.payload);
            const outPath = typeof params.outPath === "string" && params.outPath.trim() ? params.outPath.trim() : "";
            let written: { path: string };
            if (outPath) {
              // A path the agent names meets the agent file policy, as the write
              // tool does: a gateway store is never overwritten with a recording.
              await createAgentProtectedPathPolicy().writeFile({
                path: outPath,
                operation: "write",
                data: Buffer.from(payload.base64, "base64"),
              });
              written = { path: outPath };
            } else {
              written = await writeScreenRecordToFile(
                screenRecordTempPath({ ext: payload.format || "mp4" }),
                payload.base64,
              );
            }
            return {
              content: [{ type: "text", text: `FILE:${written.path}` }],
              details: {
                path: written.path,
                durationMs: payload.durationMs,
                fps: payload.fps,
                screenIndex: payload.screenIndex,
                hasAudio: payload.hasAudio,
              },
            };
          }
          case "screen_capture": {
            return await screenCaptureResult({
              gatewayOpts,
              computer: await sidekickComputer(SCREEN_CAPTURE_COMMAND),
              display: readStringParam(params, "display"),
              window: readStringOrNumberParam(params, "window"),
              maxWidth:
                typeof params.maxWidth === "number" && Number.isFinite(params.maxWidth) ? params.maxWidth : undefined,
              shape: readCaptureShape(params),
              modelHasVision: options?.modelHasVision,
              imageSanitization,
            });
          }
          case "displays":
          case "windows": {
            const command = action === "displays" ? SCREEN_DISPLAYS_COMMAND : WINDOWS_LIST_COMMAND;
            const computer = await sidekickComputer(command);
            const unsupported = unsupportedResult(computer, command);
            if (unsupported) {
              return unsupported;
            }
            const payload = await invokeSidekickCommand({ gatewayOpts, computer, command });
            const verbose = params.verbose === true;
            return jsonResult(
              action === "displays" ? compactDisplays(payload, verbose) : compactWindows(payload, verbose),
            );
          }
          case "ui_snapshot": {
            const computer = await sidekickComputer(UI_SNAPSHOT_COMMAND);
            const unsupported = unsupportedResult(computer, UI_SNAPSHOT_COMMAND);
            if (unsupported) {
              return unsupported;
            }
            const window = await resolveControlWindow({
              gatewayOpts,
              computer,
              window: readStringOrNumberParam(params, "window", { required: true }) ?? "",
            });
            const scope = readSnapshotScope(params);
            const { payload, timing } = await timedSidekickCommand({
              gatewayOpts,
              computer,
              command: UI_SNAPSHOT_COMMAND,
              commandParams: { window, ...uiSnapshotParams(scope) },
              leg: "snapshot",
            });
            const snapshot = parseUiSnapshotPayload(payload);
            memory.remember(computer.node.nodeId, snapshot);
            const slow = slowLegSentence(timing, { hadQuery: scope.query !== undefined });
            return textResult(
              appendSidekickNotes(describeUiSnapshot(snapshot, snapshotRowsFor(scope.maxElements)), slow ? [slow] : []),
              { ...snapshot, timings: [timing] },
            );
          }
          case "ui_verify": {
            const computer = await sidekickComputer(UI_VERIFY_COMMAND);
            const unsupported = unsupportedResult(computer, UI_VERIFY_COMMAND);
            if (unsupported) {
              return unsupported;
            }
            const predicate = verifyPredicate({
              exists: readVerifyMatch(params, "exists"),
              valueEquals: readVerifyMatch(params, "valueEquals"),
              enabled: readVerifyMatch(params, "enabled"),
              selected: readVerifyMatch(params, "selected"),
            });
            const window = await resolveControlWindow({
              gatewayOpts,
              computer,
              window: readStringOrNumberParam(params, "window", { required: true }) ?? "",
            });
            const { payload, timing } = await timedSidekickCommand({
              gatewayOpts,
              computer,
              command: UI_VERIFY_COMMAND,
              commandParams: {
                window,
                ...verifyParams({
                  predicate,
                  timeoutMs:
                    typeof params.verifyTimeoutMs === "number" && Number.isFinite(params.verifyTimeoutMs)
                      ? params.verifyTimeoutMs
                      : undefined,
                }),
              },
              leg: "check",
            });
            const verified = parseSidekickVerifyPayload(payload);
            const slow = slowLegSentence(timing, { checkSatisfied: verified.status === "satisfied" });
            return textResult(appendSidekickNotes(describeSidekickVerify(verified, predicate), slow ? [slow] : []), {
              ...verified,
              predicate,
              timings: [timing],
            });
          }
          case "input_click":
          case "input_drag":
          case "input_type":
          case "input_key":
          case "input_scroll": {
            const command = INPUT_ACTION_COMMANDS[action];
            const computer = await sidekickComputer(command);
            // All three are read before the action is sent, so a malformed
            // check, or an element named two ways at once, is refused with
            // nothing delivered rather than leaving a click landed and
            // unchecked.
            const find = readElementFind(params, command);
            const check = readStepCheck(params);
            const snapshot = params.snapshotAfter === true ? readSnapshotScope(params) : undefined;
            const window = readStringOrNumberParam(params, "window", { required: true }) ?? "";
            const verbParams = inputVerbParams(action, params, find);
            return await runOnComputer(
              computer.node.nodeId,
              () =>
                sidekickInputResult({
                  gatewayOpts,
                  computer,
                  command,
                  window,
                  verbParams,
                  ...(find ? { find } : {}),
                  ...(check ? { check } : {}),
                  ...(snapshot ? { snapshot } : {}),
                  memory,
                }),
              SIDEKICK_COMPUTER_QUEUE_CLOCK,
            );
          }
          case "input_steps": {
            // The whole list, the check and the snapshot are read before the computer is asked anything.
            const steps = readInputSteps(params);
            const check = readStepCheck(params);
            const snapshot = params.snapshotAfter === true ? readSnapshotScope(params) : undefined;
            const window = readStringOrNumberParam(params, "window", { required: true }) ?? "";
            const computer = await sidekickComputer(steps[0].command);
            const ran = await runOnComputer(
              computer.node.nodeId,
              () =>
                runInputSteps(
                  {
                    call: sidekickLegCall(gatewayOpts, computer),
                    undeclared: (verb) => sidekickUndeclaredMessage(computer.node, verb),
                    refusal: (err, foreground) => sidekickStepRefusal(err, computer, foreground),
                    features: computer.features,
                    locate: async (wanted, candidates, page) => {
                      const { locateAmong } = await import("../../browser/locate/locate.runtime.js");
                      return await locateAmong(locate, { steps: wanted, candidates, page }, DESKTOP_LOCATE_JOB);
                    },
                    commits: (page, control) => askDesktopCommit(locate, page, control),
                    memory,
                    nodeId: computer.node.nodeId,
                    now: Date.now,
                  },
                  {
                    window,
                    steps,
                    ...(signal ? { signal } : {}),
                    ...(check ? { check } : {}),
                    ...(snapshot ? { snapshot } : {}),
                  },
                ),
              SIDEKICK_COMPUTER_QUEUE_CLOCK,
            );
            return textResult(ran.text, ran.details);
          }
          case "fs_list":
          case "fs_stat":
          case "fs_write": {
            const command = FILES_ACTION_COMMANDS[action];
            const computer = await sidekickComputer(command);
            const unsupported = unsupportedResult(computer, command);
            if (unsupported) {
              return unsupported;
            }
            const wanted = fsPath(readStringParam(params, "path"), action);
            const number = (key: string) => {
              const raw = params[key];
              return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
            };
            const boolean = (key: string) => {
              const raw = params[key];
              return typeof raw === "boolean" ? raw : undefined;
            };
            if (action === "fs_list") {
              const payload = await invokeSidekickCommand({
                gatewayOpts,
                computer,
                command,
                commandParams: fsListParams({
                  path: wanted,
                  ...(number("depth") === undefined ? {} : { depth: number("depth") }),
                  ...(boolean("includeHidden") === undefined ? {} : { includeHidden: boolean("includeHidden") }),
                }),
              });
              const listing = parseFsListPayload(payload);
              return textResult(describeFsListing(listing), listing);
            }
            if (action === "fs_stat") {
              const payload = await invokeSidekickCommand({
                gatewayOpts,
                computer,
                command,
                commandParams: { path: wanted },
              });
              const stat = parseFsStatPayload(payload);
              return textResult(describeFsStat(stat), stat);
            }
            const append = boolean("append");
            const payload = await invokeSidekickCommand({
              gatewayOpts,
              computer,
              command,
              commandParams: fsWriteParams({
                path: wanted,
                content: params.content,
                ...(append === undefined ? {} : { append }),
                ...(boolean("createDirs") === undefined ? {} : { createDirs: boolean("createDirs") }),
              }),
            });
            const written = parseFsWritePayload(payload);
            return textResult(describeFsWrite(written, append), written);
          }
          case "fs_read": {
            const computer = await sidekickComputer(FS_READ_COMMAND);
            const number = (key: string) => {
              const raw = params[key];
              return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
            };
            return await fsReadResult({
              gatewayOpts,
              computer,
              path: fsPath(readStringParam(params, "path"), action),
              ...(number("offset") === undefined ? {} : { offset: number("offset") }),
              ...(number("maxBytes") === undefined ? {} : { maxBytes: number("maxBytes") }),
            });
          }
          case "location_get": {
            const node = readStringParam(params, "node", { required: true });
            const maxAgeMs =
              typeof params.maxAgeMs === "number" && Number.isFinite(params.maxAgeMs) ? params.maxAgeMs : undefined;
            const desiredAccuracy =
              params.desiredAccuracy === "coarse" ||
              params.desiredAccuracy === "balanced" ||
              params.desiredAccuracy === "precise"
                ? params.desiredAccuracy
                : undefined;
            const locationTimeoutMs =
              typeof params.locationTimeoutMs === "number" && Number.isFinite(params.locationTimeoutMs)
                ? params.locationTimeoutMs
                : undefined;
            const payload = await invokeNodeCommandPayload({
              gatewayOpts,
              sessionKey,
              node,
              command: "location.get",
              commandParams: {
                maxAgeMs,
                desiredAccuracy,
                timeoutMs: locationTimeoutMs,
                ...askedBy(),
              },
              invokeTimeoutMs: PHONE_INVOKE_TIMEOUT_MS,
            });
            return jsonResult(payload);
          }
          case "run": {
            const node = readStringParam(params, "node", { required: true });
            const nodes = await listNodes(gatewayOpts);
            if (nodes.length === 0) {
              throw new Error("system.run requires a paired companion app or node host (no nodes available).");
            }
            const nodeId = resolveNodeIdFromList(nodes, node);
            const nodeInfo = nodes.find((entry) => entry.nodeId === nodeId);
            const supportsSystemRun = Array.isArray(nodeInfo?.commands)
              ? nodeInfo?.commands?.includes("system.run")
              : false;
            if (!supportsSystemRun) {
              // A computer that has just disconnected looks exactly like one
              // that never ran commands -- `node.list` falls back to the
              // pairing row, which declares none -- and "does not support
              // system.run" would send the agent off to reconfigure a machine
              // whose only problem is that the app is closed. Say which it is.
              const offline = describeOfflineNodes(nodeInfo ? [nodeInfo] : []);
              throw new Error(
                offline ||
                  "system.run requires a companion app or node host; the selected node does not support system.run.",
              );
            }
            const commandRaw = params.command;
            if (!commandRaw) {
              throw new Error("command required (argv array, e.g. ['echo', 'Hello'])");
            }
            if (!Array.isArray(commandRaw)) {
              throw new Error("command must be an array of strings (argv), e.g. ['echo', 'Hello']");
            }
            const command = commandRaw.map((c) => String(c));
            if (command.length === 0) {
              throw new Error("command must not be empty");
            }
            const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : undefined;
            const env = parseEnvPairs(params.env);
            const commandTimeoutMs = parseTimeoutMs(params.commandTimeoutMs);
            const invokeTimeoutMs = parseTimeoutMs(params.invokeTimeoutMs);
            const needsScreenRecording =
              typeof params.needsScreenRecording === "boolean" ? params.needsScreenRecording : undefined;
            recordNodeUse({ nodeId, sessionKey });
            const prepareRaw = await callGatewayTool<{ payload?: unknown }>("node.invoke", gatewayOpts, {
              nodeId,
              command: "system.run.prepare",
              params: {
                command,
                cwd,
                agentId,
                sessionKey,
              },
              timeoutMs: invokeTimeoutMs,
              idempotencyKey: crypto.randomUUID(),
            });
            const prepared = parsePreparedSystemRunPayload(prepareRaw?.payload);
            if (!prepared) {
              throw new Error("invalid system.run.prepare response");
            }
            const runParams = {
              command: prepared.plan.argv,
              rawCommand: prepared.plan.commandText,
              cwd: prepared.plan.cwd ?? cwd,
              env,
              timeoutMs: commandTimeoutMs,
              needsScreenRecording,
              agentId: prepared.plan.agentId ?? agentId,
              sessionKey: prepared.plan.sessionKey ?? sessionKey,
            };

            // First attempt without approval flags.
            try {
              recordNodeUse({ nodeId, sessionKey });
              const raw = await callGatewayTool<{ payload?: unknown }>("node.invoke", gatewayOpts, {
                nodeId,
                command: "system.run",
                params: runParams,
                timeoutMs: invokeTimeoutMs,
                idempotencyKey: crypto.randomUUID(),
              });
              return jsonResult(raw?.payload ?? {});
            } catch (firstErr) {
              const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
              if (!msg.includes("SYSTEM_RUN_DENIED: approval required")) {
                throw firstErr;
              }
            }

            // Node requires approval – create a pending approval request on
            // the runtime and wait for the user to approve/deny via the UI.
            const APPROVAL_TIMEOUT_MS = 120_000;
            const approvalId = crypto.randomUUID();
            const approvalResult = await callGatewayTool(
              "exec.approval.request",
              { ...gatewayOpts, timeoutMs: APPROVAL_TIMEOUT_MS + 5_000 },
              {
                id: approvalId,
                systemRunPlan: prepared.plan,
                cwd: prepared.plan.cwd ?? cwd,
                nodeId,
                host: "node",
                agentId: prepared.plan.agentId ?? agentId,
                sessionKey: prepared.plan.sessionKey ?? sessionKey,
                turnSourceChannel,
                turnSourceTo,
                turnSourceAccountId,
                turnSourceThreadId,
                timeoutMs: APPROVAL_TIMEOUT_MS,
              },
            );
            const decisionRaw =
              approvalResult && typeof approvalResult === "object"
                ? (approvalResult as { decision?: unknown }).decision
                : undefined;
            const approvalDecision =
              decisionRaw === "allow-once" || decisionRaw === "allow-always" ? decisionRaw : null;

            if (!approvalDecision) {
              // A person said no, or nobody answered: the platform refusing on
              // purpose, in the same words the exec host uses. An unreadable
              // decision is a different thing and stays a fault.
              if (decisionRaw === "deny") {
                throw new PlatformRefusalError("exec denied: user denied");
              }
              if (decisionRaw === undefined || decisionRaw === null) {
                throw new PlatformRefusalError("exec denied: approval timed out");
              }
              throw new Error("exec denied: invalid approval decision");
            }

            // Retry with the approval decision.
            recordNodeUse({ nodeId, sessionKey });
            const raw = await callGatewayTool<{ payload?: unknown }>("node.invoke", gatewayOpts, {
              nodeId,
              command: "system.run",
              params: {
                ...runParams,
                runId: approvalId,
                approved: true,
                approvalDecision,
              },
              timeoutMs: invokeTimeoutMs,
              idempotencyKey: crypto.randomUUID(),
            });
            return jsonResult(raw?.payload ?? {});
          }
          case "invoke": {
            const invokeCommand = readStringParam(params, "invokeCommand", { required: true });
            const invokeCommandNormalized = invokeCommand.trim().toLowerCase();
            // screen.capture is not blocked and redirected like the other media
            // commands: it is simply run down the media path, because a raw
            // invoke of it is a reasonable thing for a model to reach for and
            // costing it a turn buys nothing. Whichever way it is called, the
            // PNG lands on disk and only the marker reaches the transcript.
            if (invokeCommandNormalized === SCREEN_CAPTURE_COMMAND) {
              const invoked = parseInvokeParamsJson(params.invokeParamsJson);
              const invokeArgs =
                invoked && typeof invoked === "object" && !Array.isArray(invoked)
                  ? (invoked as Record<string, unknown>)
                  : {};
              return await screenCaptureResult({
                gatewayOpts,
                computer: await sidekickComputer(SCREEN_CAPTURE_COMMAND),
                display: readStringParam(invokeArgs, "display"),
                window: readStringOrNumberParam(invokeArgs, "window"),
                maxWidth:
                  typeof invokeArgs.maxWidth === "number" && Number.isFinite(invokeArgs.maxWidth)
                    ? invokeArgs.maxWidth
                    : undefined,
                shape: readCaptureShape(invokeArgs),
                modelHasVision: options?.modelHasVision,
                imageSanitization,
              });
            }
            const phoneAction = PHONE_INVOKE_ACTIONS[invokeCommandNormalized];
            if (phoneAction && !(invokeCommandNormalized in MEDIA_INVOKE_ACTIONS)) {
              throw new Error(
                `invokeCommand "${invokeCommand}" asks the person on their phone and must say who asks and why; use action="${phoneAction}"`,
              );
            }
            const node = readStringParam(params, "node", { required: true });
            const nodeId = await resolveNodeId(gatewayOpts, node);
            const dedicatedAction = MEDIA_INVOKE_ACTIONS[invokeCommandNormalized as keyof typeof MEDIA_INVOKE_ACTIONS];
            if (dedicatedAction && !options?.allowMediaInvokeCommands) {
              throw new Error(
                `invokeCommand "${invokeCommand}" returns media payloads and is blocked to prevent base64 context bloat; use action="${dedicatedAction}"`,
              );
            }
            const invokeParams = parseInvokeParamsJson(params.invokeParamsJson);
            const invokeTimeoutMs = parseTimeoutMs(params.invokeTimeoutMs);
            recordNodeUse({ nodeId, sessionKey });
            const raw = await callGatewayTool("node.invoke", gatewayOpts, {
              nodeId,
              command: invokeCommand,
              params: invokeParams,
              timeoutMs: invokeTimeoutMs,
              idempotencyKey: crypto.randomUUID(),
            });
            return jsonResult(raw ?? {});
          }
          default:
            throw new Error(`Unknown action: ${action}`);
        }
      } catch (err) {
        const nodeLabel = typeof params.node === "string" && params.node.trim() ? params.node.trim() : "auto";
        const gatewayLabel =
          gatewayOpts.gatewayUrl && gatewayOpts.gatewayUrl.trim() ? gatewayOpts.gatewayUrl.trim() : "default";
        const agentLabel = agentId ?? "unknown";
        let message = err instanceof Error ? err.message : String(err);
        // A refusal the companion sent as a gateway error rather than a payload
        // reads the same as one that came back in the payload.
        if (sidekickCall) {
          // The same foreground rule as `invokeSidekickCommand`: a refusal on a
          // request that already asked for the foreground must not offer it
          // again, and a drag is foreground by construction rather than by
          // choice. The live path arrives here, as a gateway error.
          const sidekickForeground = params.foreground === true && action !== "input_drag";
          message =
            (sidekickFilesCall
              ? sidekickFilesMessageFailure(message, sidekickMode, sidekickNeeds, sidekickRoots, sidekickPlatform)
              : sidekickControlCall
                ? sidekickControlMessageFailure(
                    message,
                    sidekickMode,
                    sidekickNeeds,
                    sidekickForeground,
                    sidekickPlatform,
                  )
                : sidekickMessageFailure(message, sidekickMode, sidekickNeeds, sidekickPlatform)) ?? message;
        }
        if (action === "invoke" && isPairingRequiredMessage(message)) {
          const requestId = extractPairingRequestId(message);
          const approveHint = requestId
            ? `Approve pairing request ${requestId} and retry.`
            : "Approve the pending pairing request and retry.";
          message = `pairing required before node invoke. ${approveHint}`;
        }
        throw new Error(`agent=${agentLabel} node=${nodeLabel} gateway=${gatewayLabel} action=${action}: ${message}`, {
          cause: err,
        });
      }
    },
  };
}

const DEFAULT_PHOTOS_LIMIT = 1;
const MAX_PHOTOS_LIMIT = 20;
const DEFAULT_PHOTOS_MAX_WIDTH = 1600;
const DEFAULT_PHOTOS_QUALITY = 0.85;
