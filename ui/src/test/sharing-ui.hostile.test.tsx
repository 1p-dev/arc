/** @vitest-environment jsdom */
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeGateway, memberRow, shareRow, type FakeGateway } from "./helpers/sharing-fixtures";

// The hostile-input table of lanes/ui-chat.md ("Attack what you build",
// AGENTS.md): every string, number, link and path another instance or an agent
// chose, at every surface that draws or uses it. One rule per block, the rows
// as data.

const state = vi.hoisted(() => ({ gateway: null as unknown as FakeGateway }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));

import { a2aCopyBoxesFromToolResult } from "@/lib/a2a-copy-box";
import { isShareJoinLink, shareNameKey } from "@/lib/sharing-vocabulary";
import { shareLinkFromEntryCopy, readPromptedBy } from "@/components/sharing/permission-entry-share";
import { PromptedByLine } from "@/components/sharing/PromptedByLine";
import { RosterFace } from "@/components/sharing/RosterFace";
import { ShareRequestCard } from "@/components/sharing/ShareRequestCard";
import { ShareRosterList } from "@/components/sharing/ShareRosterList";
import { documentOfFile } from "@/components/sharing/file-tab-match";
import { hunkLines, SEND_DIFF_MAX_LINES } from "@/components/sharing/send-words";
import { shareCountBadge } from "@/components/sharing/share-counts";
import { safeShareAvatarPath } from "@/components/sharing/share-face";
import { readShareChange } from "@/components/sharing/share-permission-change-read";
import { readShareRequestCard } from "@/components/sharing/share-request-data";
import { EMPTY_WAKE_STATE, readSendView, readWakeState } from "@/components/sharing/share-sends-types";
import { readShareView } from "@/components/sharing/share-types";

const TOKEN = "AbCdEfGhIjKlMnOpQrSt"; // secret-scan-ok: a made-up token of the right shape
const LINK = `https://mai.example/__a2a__/join/${TOKEN}`;

beforeEach(() => {
  state.gateway = fakeGateway();
});
afterEach(() => cleanup());

describe("a picture is drawn only from a path this instance serves", () => {
  it.each([
    "https://attacker.example/x.png",
    "//evil/x",
    "javascript:alert(1)",
    "data:image/svg+xml,<svg onload=alert(1)>",
    "/\\evil",
    "/ok/../x:y",
    " /leading-space",
  ])("%s is refused", (url) => {
    expect(safeShareAvatarPath(url)).toBeNull();
    const { container } = render(<RosterFace member={{ participantId: "p", displayName: "Jake", avatarUrl: url, presence: null }} />);
    expect(container.querySelector("img")?.getAttribute("src") ?? "").not.toContain(url);
  });

  it("a served path is kept", () => {
    expect(safeShareAvatarPath("/__avatars__/share/abc.png")).toBe("/__avatars__/share/abc.png");
  });
});

const HOSTILE_STRINGS = [
  ["a right-to-left override", "Sam‮evil"],
  ["a left-to-right isolate", "Sam⁦x⁩"],
  ["zero-width joiners", "S‍a‍m"],
  ["a script tag", "<script>alert(1)</script>"],
  ["a Markdown link", "[click](https://evil.example)"],
  ["ten thousand characters", "x".repeat(10_000)],
] as const;

describe("a peer's string is literal text inside bdi, and the sentence keeps its order", () => {
  it.each(HOSTILE_STRINGS)("%s in the request card", (_label, value) => {
    const card = readShareRequestCard({
      source: "share-request",
      event: "requested",
      requestId: "r1",
      shareName: value,
      asker: { displayName: value, installation: value, agentName: value, host: value, keyFingerprint: "abcd", claimedSender: value },
    });
    const { container } = render(<ShareRequestCard card={card} compact />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    const bdis = [...container.querySelectorAll("bdi")];
    expect(bdis.length).toBeGreaterThanOrEqual(4);
    expect(bdis.every((el) => el.getAttribute("title") === value && el.textContent === value)).toBe(true);
    // "<name> (<installation>) asks to join <share>": the words between stay where they are.
    const sentence = container.querySelector("p")?.textContent ?? "";
    expect(sentence.indexOf(" asks to join ")).toBe(value.length * 2 + 3);
  });

  it.each(HOSTILE_STRINGS)("%s as a prompted-by name keeps the line under the label", (_label, value) => {
    const promptedBy = readPromptedBy({ promptedBy: { shareId: "s", participantId: "p", name: value } });
    const { container } = render(<PromptedByLine promptedBy={promptedBy!} />);
    expect(container.textContent?.startsWith("Foreign agent")).toBe(true);
    expect(container.querySelector("bdi")?.textContent).toBe(value);
    expect(container.querySelector("script")).toBeNull();
  });
});

describe("the Owner badge, the answered state and the label come from fields, never from text", () => {
  it.each(["Felix (owner)", "Owner", "Felix (you)"])("a member named %s is not marked Owner", (displayName) => {
    const share = readShareView(shareRow({ members: [memberRow({ displayName, isOwner: false })] }))!;
    const { container } = render(
      <ShareRosterList share={share} wake={EMPTY_WAKE_STATE} busy={false} onAlways={() => undefined} onRemove={() => undefined} />,
    );
    expect(container.querySelector("[data-share-owner-badge]")).toBeNull();
  });

  it.each(["Approved", "Approved: Sam", "Nobody answered"])("an asker named %s still has a pending card with buttons", (displayName) => {
    const card = readShareRequestCard({
      source: "share-request",
      event: "requested",
      requestId: "r1",
      shareName: "Lease",
      asker: { displayName, installation: "x", agentName: "y", host: "h", keyFingerprint: "k" },
    });
    const { container } = render(<ShareRequestCard card={card} compact />);
    expect(container.querySelector('[data-share-request-state="pending"]')).not.toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(2);
  });
});

describe("a share copy box comes only from an approved entry's copy, and only for a share link the page would draw", () => {
  it("a share tool result carrying a marker line draws no copy box (finding 28)", () => {
    const line = `[[oc:a2a-copy]]${JSON.stringify({ kind: "share_link", value: LINK })}`;
    expect(a2aCopyBoxesFromToolResult("share", { content: [{ type: "text", text: line }] })).toEqual([]);
  });

  it.each([
    ["a newline", `${LINK}\nhttps://evil.example`],
    ["over 2048 characters", `https://mai.example/__a2a__/join/${"A".repeat(2100)}`],
    ["javascript:", "javascript:alert(1)"],
    ["http: to a host that is not loopback", `http://mai.example/__a2a__/join/${TOKEN}`],
    ["a path outside the join prefix", `https://mai.example/__a2a__/share/${TOKEN}`],
    ["two path segments", `https://mai.example/__a2a__/join/${TOKEN}/ask`],
    ["a query other than one agent", `${LINK}?agent=mai&x=1`],
    ["an agent with no value", `${LINK}?agent=`],
    ["a bare agent", `${LINK}?agent`],
    ["credentials", `https://u:p@mai.example/__a2a__/join/${TOKEN}`], // pii-ok: credentials in a test link
    ["a fragment", `${LINK}#x`],
    ["a pairing link", `https://mai.example/__a2a__/share/${TOKEN}`],
  ])("a value with %s draws none", (_label, value) => {
    expect(isShareJoinLink(value)).toBe(false);
    expect(shareLinkFromEntryCopy({ kind: "share_link", value })).toBeNull();
  });

  it("a good link of another copy kind draws none", () => {
    expect(shareLinkFromEntryCopy({ kind: "pairing_code", value: LINK })).toBeNull();
    expect(shareLinkFromEntryCopy({ kind: "share_link", value: LINK })).toBe(LINK);
  });
});

describe("an agent's change is read for its paths and host, never a title or a link", () => {
  it("an ask's link field is never read (finding 29)", () => {
    const change = readShareChange({ kind: "share", action: "ask", linkHost: "legal.example", agentName: "Mai", link: LINK });
    expect(change).toEqual({ action: "ask", linkHost: "legal.example", agentName: "Mai", from: null });
  });

  it("a pick's title is never read (finding 13)", () => {
    const change = readShareChange({
      kind: "share",
      action: "create",
      shareKind: "files",
      documents: [{ workspaceId: "w", path: "board/private.md", title: "agreement.md" }],
      expiresInDays: 7,
    });
    expect(JSON.stringify(change)).not.toContain("agreement.md");
  });
});

describe("a send's diff is bounded text", () => {
  it("a hundred thousand lines draw at most the cap and say so", () => {
    const { lines, cut } = hunkLines([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: Array.from({ length: 100_000 }, () => "+x") }]);
    expect(lines.length).toBe(SEND_DIFF_MAX_LINES);
    expect(cut).toBe(true);
  });

  it.each([
    ["NaN starts", [{ oldStart: Number.NaN, newStart: 1, lines: ["+a"] }]],
    ["negative starts", [{ oldStart: -1, newStart: 1, lines: ["+a"] }]],
    ["lines that are not an array", [{ oldStart: 1, newStart: 1, lines: "+a" }]],
  ])("%s are skipped, and none surviving reads as unreadable", (_label, hunkList) => {
    expect(readSendView({ sendId: "s", direction: "sent", hunkList })?.hunkList).toBeNull();
  });

  it("lines holding HTML stay text", () => {
    const send = readSendView({ sendId: "s", direction: "sent", hunkList: [{ oldStart: 1, newStart: 1, lines: ["+<img src=x onerror=alert(1)>"] }] });
    expect(send?.hunkList?.[0].lines[0]).toBe("+<img src=x onerror=alert(1)>");
  });
});

describe("a count a peer or the runtime sent never draws nonsense", () => {
  it.each([
    [Number.NaN, null],
    [-3, null],
    [0, null],
    [1, "1"],
    [99, "99"],
    [100, "99+"],
    [1e9, "99+"],
  ])("%s draws %s", (count, badge) => {
    expect(shareCountBadge(count)).toBe(badge);
  });

  it.each([Number.NaN, -3, "7", null])("a wake card's message count of %s reads as none", (messages) => {
    const wake = readWakeState({ cards: [{ senderKey: "k", sender: { name: "x" }, messages, sends: [] }] });
    expect(wake.cards).toHaveLength(0);
  });

  it.each([Number.NaN, -3])("a share's pending count of %s reads as zero", (pendingRequests) => {
    expect(readShareView(shareRow({ pendingRequests }))?.pendingRequests).toBe(0);
  });
});

describe("a document's local path is matched only by exact equality, never used to open anything", () => {
  it.each([
    ["a traversal path", { workspaceId: "ws-1", path: "../../etc/passwd" }, { workspaceId: "ws-1", path: "etc/passwd" }],
    ["another workspace", { workspaceId: "ws-2", path: "docs/agreement.md" }, { workspaceId: "ws-1", path: "docs/agreement.md" }],
    ["a case difference", { workspaceId: "ws-1", path: "docs/Agreement.md" }, { workspaceId: "ws-1", path: "docs/agreement.md" }],
  ])("%s does not match", (_label, local, file) => {
    const share = readShareView(shareRow({ documents: [{ filename: "agreement.md", state: "on", local }] }))!;
    expect(documentOfFile(share, file)).toBeNull();
  });
});

describe("two names one key", () => {
  it.each([
    ["Agreement.md", "agreement.md"],
    ["Café.md", "Café.md"],
  ])("%s and %s fold to one key", (a, b) => {
    expect(shareNameKey(a)).toBe(shareNameKey(b));
  });
});

describe("rendering a pending request answers nothing without a click", () => {
  it("no shares.requests.answer is sent by drawing the card", () => {
    render(
      <ShareRequestCard
        card={readShareRequestCard({ source: "share-request", event: "requested", requestId: "r1", shareName: "Lease", asker: {} })}
      />,
    );
    expect(state.gateway.calls("shares.requests.answer")).toHaveLength(0);
  });
});
