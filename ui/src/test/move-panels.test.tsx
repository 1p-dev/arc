/** @vitest-environment jsdom */

/**
 * The two move panels: "Move to another Arc" on the Backup tab (the code,
 * its copy and revoke, the move part by part from this side) and "Pull from
 * another Arc" on the Restore tab (paste, the claimed summary and its
 * blockers, confirm, progress, every refusal in plain words), driven through
 * lane 5's own restore reducer.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useReducer, type Dispatch } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ImportStatusResponse,
  MoveStatusResponse,
  PullStatusResponse,
} from "@/gateway/backupApi";
import { ENGRAM_KEPT_WORDS, MOVE_REFUSAL_WORDS, PREVIEW_BLOCKER_WORDS, REAUTH_REFUSAL_WORDS } from "@/gateway/backupWords";
import MovePanel from "@/pages/backups/move/MovePanel";
import PullPanel from "@/pages/backups/move/PullPanel";
import { looksLikeMoveCode, moveHeadline, pullProgress } from "@/pages/backups/move/move-view";
import {
  initialRestoreState,
  restoreReducer,
  type RestoreAction,
  type RestoreState,
} from "@/pages/backups/restore/restore-state";
import { fakeGateway, rpcError } from "./backup-fixtures";

const state = vi.hoisted(() => ({
  gateway: null as unknown as ReturnType<typeof import("./backup-fixtures").fakeGateway>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const CODE = `player-one-move-1.${"A".repeat(120)}`;
const SUMMARY = {
  sourceRuntimeVersion: "0.3.300",
  sourceInstanceLabel: "Old office",
  counts: { chat: 5 },
  restoredBytes: 4e9,
  hasInstanceEntity: true,
  includesSecrets: false,
  encrypted: false,
};

function moveStatus(over: Partial<MoveStatusResponse> = {}): MoveStatusResponse {
  return {
    exportId: "exp1",
    state: "waiting",
    expiresAt: "2026-09-30T18:00:00.000Z",
    claimedBy: null,
    partsConfirmed: 0,
    partsTotal: 3,
    refusal: null,
    parts: [
      { partNumber: 1, bytes: 100, state: "waiting" },
      { partNumber: 2, bytes: 100, state: "waiting" },
      { partNumber: 3, bytes: 100, state: "waiting" },
    ],
    refusalDetail: null,
    ...over,
  };
}

function pullStatus(over: Partial<PullStatusResponse> = {}): PullStatusResponse {
  return {
    importId: "imp1",
    state: "awaitingConfirmation",
    parts: [],
    refusal: null,
    refusalDetail: null,
    ...over,
  };
}

const moveProps = {
  includeSecrets: false,
  passphrase: null,
  passphraseProblem: null,
  estimate: null,
  askReauth: vi.fn(async () => ({ password: "pw" })),
};

beforeEach(() => {
  moveProps.askReauth = vi.fn(async () => ({ password: "pw" }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the move view", () => {
  it("knows a move code by its shape, and nothing else", () => {
    expect(looksLikeMoveCode(`  ${CODE}\n`)).toBe(true);
    expect(looksLikeMoveCode("player-one-move-1.short")).toBe(false);
    expect(looksLikeMoveCode("https://old.example.test")).toBe(false);
    expect(looksLikeMoveCode(`${CODE}!`)).toBe(false);
  });

  it("takes a code from an instance on a build from before the rename (ruling 45)", () => {
    // Literal on purpose: the prefix the old build's Backups page shows.
    expect(looksLikeMoveCode(`easy-move-1.${"A".repeat(120)}`)).toBe(true);
    expect(looksLikeMoveCode("easy-move-1.short")).toBe(false);
    expect(looksLikeMoveCode(`easy-move-2.${"A".repeat(120)}`)).toBe(false);
  });

  it("says where a move is, from the old instance's side", () => {
    expect(moveHeadline(moveStatus()).text).toMatch(
      /^Waiting for the new instance\. Paste the code there by /,
    );
    expect(
      moveHeadline(moveStatus({ claimedBy: { peerId: "p", label: "new.example.test" } })).text,
    ).toBe(
      "An instance that says it is new.example.test has the code. Waiting for it to start. If that isn't your new instance, revoke the code.",
    );
    expect(
      moveHeadline(moveStatus({ state: "expired", claimedBy: { peerId: "p", label: "new.example.test" } })).text,
    ).toBe("The move ran out of time before every part arrived. Get a new code.");
    expect(
      moveHeadline(
        moveStatus({
          state: "sending",
          partsConfirmed: 1,
          parts: [
            { partNumber: 1, bytes: 1, state: "confirmed" },
            { partNumber: 2, bytes: 1, state: "sending" },
            { partNumber: 3, bytes: 1, state: "waiting" },
          ],
        }),
      ).text,
    ).toBe("Sending part 2 of 3");
    expect(moveHeadline(moveStatus({ state: "done", partsConfirmed: 3 })).text).toMatch(
      /^Moved: all 3 parts confirmed\. If the backup has a passphrase or unlock code, make sure you have it outside this Arc\. Then stop this Arc, before you restore on the new one\.$/,
    );
    expect(moveHeadline(moveStatus({ state: "expired" })).tone).toBe("error");
    expect(
      moveHeadline(
        moveStatus({
          state: "failed",
          refusal: "part_too_large",
          refusalDetail: { partNumber: 2, bytes: 2e9 },
        }),
      ).text,
    ).toMatch(/^Part 2 \(.*\) is larger than a move can carry\./);
  });

  it("counts a pull's parts and bytes", () => {
    expect(pullProgress([]).line).toBe("Waiting for the first part from the old instance.");
    const progress = pullProgress([
      { partNumber: 1, bytesDone: 100, bytes: 100, state: "received" },
      { partNumber: 2, bytesDone: 50, bytes: 100, state: "receiving" },
    ]);
    expect(progress).toMatchObject({
      received: 1,
      total: 2,
      bytesDone: 150,
      bytes: 200,
      percent: 75,
    });
    expect(progress.line).toMatch(/^Pulling part 2 of 2 · /);
  });
});

describe("Move to another Arc", () => {
  it("can be pressed at once, while the size is still being measured, and goes straight to Preparing", async () => {
    let issue: (value: unknown) => void = () => undefined;
    state.gateway = fakeGateway({
      // Neither answer has come yet.
      "backup.move.availability": () => new Promise(() => undefined),
      "backup.export.list": () => ({ items: [], nextCursor: null, total: 0 }),
      "backup.export.start": () => ({ exportId: "exp1", mode: null }),
      "backup.move.issue": () => new Promise((resolve) => { issue = resolve; }),
      "backup.move.status": () => moveStatus({ state: "preparing" }),
    });
    render(<MovePanel {...moveProps} estimate={null} />);
    const button = screen.getByRole("button", { name: /Get a move code/ });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(await screen.findByRole("status")).toHaveTextContent("Preparing your backup…");
    expect(screen.queryByRole("button", { name: /Get a move code/ })).toBeNull();
    issue({ exportId: "exp1", code: CODE, expiresAt: "2026-09-30T18:00:00.000Z" });
    expect(((await screen.findByLabelText(/Your move code/)) as HTMLInputElement).value).toBe(CODE);
  });

  it("is offered disabled, with the download instead, when this instance has no public address", async () => {
    state.gateway = fakeGateway({
      "backup.move.availability": () => ({
        available: false,
        refusal: "no_public_address",
        maxPartBytes: 1e9,
      }),
      "backup.export.list": () => ({ items: [], nextCursor: null, total: 0 }),
    });
    render(<MovePanel {...moveProps} />);
    expect(
      await screen.findByText(/has no public address.*Download the backup instead/),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /Get a move code/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("issues the code with the backup it prepares in one request, so the re-check is spent once, and follows the move until it is done", async () => {
    let status = moveStatus();
    const calls: Array<[string, Record<string, unknown>]> = [];
    state.gateway = fakeGateway({
      "backup.move.availability": () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
      "backup.export.list": () => ({ items: [], nextCursor: null, total: 0 }),
      "backup.export.start": (params) => {
        calls.push(["backup.export.start", params]);
        return { exportId: "exp1", mode: "wholeSet" };
      },
      "backup.move.issue": (params) => {
        calls.push(["backup.move.issue", params]);
        return { exportId: "exp1", code: CODE, expiresAt: "2026-09-30T18:00:00.000Z" };
      },
      "backup.move.status": () => status,
      "backup.move.revoke": () => {
        status = moveStatus({ state: "revoked" });
        return { revoked: true };
      },
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(<MovePanel {...moveProps} />);
    const button = await screen.findByRole("button", { name: /Get a move code/ });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);

    const field = (await screen.findByLabelText(/Your move code/)) as HTMLInputElement;
    expect(field.value).toBe(CODE);
    expect(moveProps.askReauth).toHaveBeenCalledTimes(1);
    // A fresh sign-in's code is single use: a second request carrying it would be refused.
    expect(calls.map(([method]) => method)).toEqual(["backup.move.issue"]);
    expect(calls[0]?.[1]).toEqual({ includeSecrets: false, reauth: { password: "pw" } });
    expect(await screen.findByText(/^Waiting for the new instance\./)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Copy/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CODE));

    // The new instance claims it and the parts move: the panel follows.
    status = moveStatus({
      state: "sending",
      claimedBy: { peerId: "p", label: "new.example.test" },
      partsConfirmed: 1,
      parts: [
        { partNumber: 1, bytes: 100, state: "confirmed" },
        { partNumber: 2, bytes: 100, state: "sending" },
        { partNumber: 3, bytes: 100, state: "waiting" },
      ],
    });
    expect(await screen.findByText("Sending part 2 of 3", {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("list", { name: "Parts of the move" }).textContent).toMatch(
      /Part 1.*Moved.*Part 2.*Sending.*Part 3.*Waiting/,
    );

    fireEvent.click(screen.getByRole("button", { name: /Revoke code/ }));
    expect(await screen.findByText(/You revoked this code/)).toBeTruthy();
    // An ended move no longer shows its code, and offers a new one.
    expect(screen.queryByLabelText(/Your move code/)).toBeNull();
    expect(screen.getByRole("button", { name: /Get a new code/ })).toBeTruthy();
  });

  it("says a refusal to issue in plain words", async () => {
    state.gateway = fakeGateway({
      "backup.move.availability": () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
      "backup.export.list": () => ({ items: [], nextCursor: null, total: 0 }),
      "backup.export.start": () => ({ exportId: "exp1", mode: "wholeSet" }),
      "backup.move.issue": () => {
        throw rpcError("reauth_failed");
      },
    });
    render(<MovePanel {...moveProps} />);
    const button = await screen.findByRole("button", { name: /Get a move code/ });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe(
      REAUTH_REFUSAL_WORDS.reauth_failed,
    );
  });
});

/** PullPanel over lane 5's own reducer, with the tab's confirm and cancel. */
function PullHarness({
  confirm,
  cancel,
  server,
}: {
  confirm: () => Promise<void>;
  cancel: (dispatch: Dispatch<RestoreAction>) => Promise<void>;
  server?: ImportStatusResponse;
}) {
  const [restore, dispatch] = useReducer(restoreReducer, undefined, () =>
    initialRestoreState("restore"),
  );
  const withServer: RestoreState = server ? { ...restore, server } : restore;
  return (
    <PullPanel
      state={withServer}
      dispatch={dispatch}
      unlock={async () => undefined}
      confirm={confirm}
      cancel={() => cancel(dispatch)}
      askReauth={async () => ({ password: "pw" })}
    />
  );
}

function importStatus(preview: ImportStatusResponse["preview"]): ImportStatusResponse {
  return {
    importId: "imp1",
    status: "uploading",
    phase: "receiving",
    source: "pull",
    progress: { entitiesDone: 0, entitiesTotal: 0 },
    parts: [],
    preview,
    hold: null,
    checklist: [],
    error: null,
  };
}

/** The checks' answer when nothing stops the restore. */
function checksPassed(): NonNullable<ImportStatusResponse["preview"]> {
  return {
    summary: SUMMARY,
    fullRestore: true,
    fresh: { fresh: true, checkedAt: "2026-10-01T10:00:00.000Z" },
    blockers: [],
    counts: { new: 0, collision: 0, missingDep: 0 },
    projectMappings: [],
    requiresTargetProject: false,
    projects: [],
    brings: [],
    leftBehind: [],
    leftBehindCount: 0,
  };
}

describe("Pull from another Arc", () => {
  it("refuses what is not a move code before asking anything", async () => {
    state.gateway = fakeGateway({});
    render(<PullHarness confirm={async () => undefined} cancel={async () => undefined} />);
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: /Pull/ }));
    expect((await screen.findByRole("alert")).textContent).toBe(MOVE_REFUSAL_WORDS.invalid_code);
    expect(state.gateway.request).not.toHaveBeenCalled();
  });

  it("claims the code, shows what is coming, and moves nothing until Start pulling", async () => {
    let pull = pullStatus();
    const confirm = vi.fn(async () => {
      pull = pullStatus({
        state: "pulling",
        parts: [{ partNumber: 1, bytesDone: 50, bytes: 100, state: "receiving" }],
      });
    });
    state.gateway = fakeGateway({
      "backup.pull.start": (params) => {
        expect(params).toEqual({ code: CODE, reauth: { password: "pw" } });
        return { importId: "imp1", summary: SUMMARY, encrypted: false, sourceHost: "old.example.test" };
      },
      "backup.pull.status": () => pull,
    });
    render(<PullHarness confirm={confirm} cancel={async () => undefined} server={importStatus(checksPassed())} />);
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Pull/ }));

    expect(
      await screen.findByText(/From old\.example\.test · Arc 0\.3\.300 · 4\.00 GB once restored · the whole instance/),
    ).toBeTruthy();
    // The summary's own label is only what the old instance calls itself: the code's host is shown instead.
    expect(screen.queryByText(/Old office/)).toBeNull();
    expect(screen.getByText(/Nothing moves until you start/)).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Start pulling/ }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  });

  it("keeps Start pulling off while a check fails, and says which", async () => {
    state.gateway = fakeGateway({
      "backup.pull.start": () => ({ importId: "imp1", summary: SUMMARY, encrypted: false, sourceHost: "old.example.test" }),
      "backup.pull.status": () => pullStatus(),
    });
    const server = importStatus({
      summary: SUMMARY,
      fullRestore: true,
      fresh: null,
      blockers: [
        { code: "not_fresh", detail: null },
        { code: "wont_fit", detail: { neededBytes: 10, freeBytes: 1 } },
      ],
      counts: { new: 0, collision: 0, missingDep: 0 },
      projectMappings: [],
      requiresTargetProject: false,
      projects: [],
      brings: [],
      leftBehind: [],
      leftBehindCount: 0,
    });
    render(
      <PullHarness
        confirm={async () => undefined}
        cancel={async () => undefined}
        server={server}
      />,
    );
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Pull/ }));
    const list = await screen.findByRole("list", { name: "What stops this restore" });
    expect(list.textContent).toContain(PREVIEW_BLOCKER_WORDS.not_fresh);
    expect(list.textContent).toContain(PREVIEW_BLOCKER_WORDS.wont_fit);
    expect(
      (screen.getByRole("button", { name: /Start pulling/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("keeps Start pulling off until the checks have answered, whatever the summary says", async () => {
    state.gateway = fakeGateway({
      "backup.pull.start": () => ({ importId: "imp1", summary: SUMMARY, encrypted: false, sourceHost: "old.example.test" }),
      "backup.pull.status": () => pullStatus(),
    });
    // No import status yet (or none that could be read): only the claim's summary.
    render(<PullHarness confirm={async () => undefined} cancel={async () => undefined} />);
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Pull/ }));
    expect(await screen.findByText(/Checking that this instance can take this backup/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Start pulling/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/Nothing moves until you start/)).toBeNull();
  });

  it("keeps Start pulling off when a check could not run, and says so", async () => {
    state.gateway = fakeGateway({
      "backup.pull.start": () => ({ importId: "imp1", summary: SUMMARY, encrypted: false, sourceHost: "old.example.test" }),
      "backup.pull.status": () => pullStatus(),
    });
    const server = importStatus({
      ...checksPassed(),
      fresh: null,
      blockers: [{ code: "check_failed", detail: { check: "fresh", message: "scheduled-task backup adapter is unavailable" } }],
    });
    render(<PullHarness confirm={async () => undefined} cancel={async () => undefined} server={server} />);
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Pull/ }));
    const list = await screen.findByRole("list", { name: "What stops this restore" });
    expect(list.textContent).toContain(PREVIEW_BLOCKER_WORDS.check_failed);
    expect((screen.getByRole("button", { name: /Start pulling/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says which built-in items a full restore replaces before Start pulling, with Engram kept", async () => {
    state.gateway = fakeGateway({
      "backup.pull.start": () => ({ importId: "imp1", summary: SUMMARY, encrypted: false, sourceHost: "old.example.test" }),
      "backup.pull.status": () => pullStatus(),
    });
    const server = importStatus({
      summary: SUMMARY,
      fullRestore: true,
      fresh: { fresh: true, checkedAt: "2026-10-01T10:00:00.000Z" },
      blockers: [],
      counts: { new: 0, collision: 0, missingDep: 0 },
      projectMappings: [],
      requiresTargetProject: false,
      projects: [],
      brings: [],
      leftBehind: [],
      leftBehindCount: 0,
      replacesBuiltIns: { agents: ["Main"], memorySpaces: ["main-mem"], contactLists: ["Main"], workspaces: [] },
    });
    render(<PullHarness confirm={async () => undefined} cancel={async () => undefined} server={server} />);
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Pull/ }));
    const list = await screen.findByRole("list", { name: "This restore replaces" });
    expect(Array.from(list.querySelectorAll("li")).map((item) => item.textContent)).toEqual([
      "Agents: Main, with its settings and files",
      "Memory: main-mem",
      "Contacts: everyone in the Main list",
    ]);
    expect(screen.getByText(ENGRAM_KEPT_WORDS)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Start pulling/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says every refusal of the code in plain words, and starts over", async () => {
    state.gateway = fakeGateway({
      "backup.pull.start": () => {
        throw rpcError("already_claimed");
      },
    });
    const cancel = vi.fn(async (dispatch: Dispatch<RestoreAction>) => dispatch({ type: "reset" }));
    render(<PullHarness confirm={async () => undefined} cancel={cancel} />);
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Pull/ }));
    expect((await screen.findByRole("alert")).textContent).toBe(MOVE_REFUSAL_WORDS.already_claimed);
    fireEvent.click(screen.getByRole("button", { name: /Try another code/ }));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    expect(await screen.findByLabelText("Move code")).toBeTruthy();
  });

  it("goes back to the paste field, saying why, when the re-check is refused", async () => {
    state.gateway = fakeGateway({
      "backup.pull.start": () => {
        throw rpcError("reauth_failed");
      },
    });
    render(<PullHarness confirm={async () => undefined} cancel={async () => undefined} />);
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Pull/ }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      REAUTH_REFUSAL_WORDS.reauth_failed,
    );
    expect(screen.getByLabelText("Move code")).toBeTruthy();
  });

  it("shows a reopened pull that awaits confirmation its summary and Start pulling, never the pulling screen", async () => {
    state.gateway = fakeGateway({ "backup.pull.status": () => pullStatus() });
    const confirm = vi.fn(async () => undefined);
    const fresh = {
      fresh: false as const,
      checkedAt: "2026-10-01T10:00:00.000Z",
      findings: [{ area: { kind: "store" as const, censusKey: "path:state:team-chat.db", store: "teamChat" as const }, count: 808, examples: [] }],
    };
    // The page opened by the import's link: the import says it is a pull, and
    // its status carries the listing's summary and host; the panel has not
    // reported anything yet.
    const Reopened = ({ blockers }: { blockers: NonNullable<ImportStatusResponse["preview"]>["blockers"] }) => {
      const [restore, dispatch] = useReducer(restoreReducer, undefined, () =>
        [
          { type: "import/opened", importId: "imp1" },
          {
            type: "server/status",
            status: {
              ...importStatus({
                summary: SUMMARY,
                fullRestore: true,
                fresh: blockers.length > 0 ? fresh : null,
                blockers,
                counts: { new: 0, collision: 0, missingDep: 0 },
                projectMappings: [],
                requiresTargetProject: false,
                projects: [],
                brings: [],
                leftBehind: [],
                leftBehindCount: 0,
              }),
              sourceHost: "old.example.test",
            },
          },
        ].reduce((current, action) => restoreReducer(current, action as RestoreAction), initialRestoreState("restore")),
      );
      return (
        <PullPanel
          state={restore}
          dispatch={dispatch}
          unlock={async () => undefined}
          confirm={confirm}
          cancel={async () => undefined}
          askReauth={async () => ({ password: "pw" })}
        />
      );
    };
    const { unmount } = render(<Reopened blockers={[]} />);
    // Never the paste field, and never "pulling" with nothing to press.
    expect(screen.queryByLabelText("Move code")).toBeNull();
    expect(
      await screen.findByText(/From old\.example\.test · Arc 0\.3\.300 · 4\.00 GB once restored · the whole instance/),
    ).toBeTruthy();
    expect(screen.queryByText(/carries on by itself/)).toBeNull();
    expect(state.gateway.request).toHaveBeenCalledWith("backup.pull.status", { importId: "imp1" });
    fireEvent.click(screen.getByRole("button", { name: /Start pulling/ }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    unmount();

    // Held by the fresh check: what this instance already has, by name.
    render(<Reopened blockers={[{ code: "not_fresh", detail: null }]} />);
    const found = await screen.findByRole("list", { name: "What this instance already has" });
    expect(found.textContent).toContain("808 team chat threads");
    expect((screen.getByRole("button", { name: /Start pulling/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the parts arriving once confirmed", async () => {
    let pull = pullStatus();
    state.gateway = fakeGateway({
      "backup.pull.start": () => ({ importId: "imp1", summary: SUMMARY, encrypted: false, sourceHost: "old.example.test" }),
      "backup.pull.status": () => pull,
    });
    const Harness = () => {
      const [restore, dispatch] = useReducer(restoreReducer, undefined, () =>
        initialRestoreState("restore"),
      );
      // The checks have answered and nothing stops the restore.
      return (
        <PullPanel
          state={{ ...restore, server: importStatus(checksPassed()) }}
          dispatch={dispatch}
          unlock={async () => undefined}
          confirm={async () => {
            pull = pullStatus({
              state: "pulling",
              parts: [
                { partNumber: 1, bytesDone: 100, bytes: 100, state: "received" },
                { partNumber: 2, bytesDone: 25, bytes: 100, state: "receiving" },
              ],
            });
            await act(async () => dispatch({ type: "pull/confirmed" }));
          }}
          cancel={async () => undefined}
          askReauth={async () => ({ password: "pw" })}
        />
      );
    };
    render(<Harness />);
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: /Pull/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Start pulling/ }));
    expect(await screen.findByText(/^Pulling part 2 of 2 · /, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Backup pulled" })).toBeTruthy();
    expect(screen.getByText(/carries on by itself/)).toBeTruthy();
  });
});
