/** @vitest-environment jsdom */
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The decision-model notice on the new-chat landing: it shows only once the
 * runtime has said there is no decision model the judge can use, and "Set one
 * up" opens a chat with main in Default Project whose first send asks for help
 * and pins the setup skill.
 */

const mocks = vi.hoisted(() => ({
  purposes: { current: null as unknown },
  navigate: vi.fn(),
  assignInitial: vi.fn(),
  selectProject: vi.fn(),
}));

vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => ({ purposes: mocks.purposes.current, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: vi.fn() }) }));
vi.mock("react-router-dom", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({ useSelectProjectForNavigation: () => mocks.selectProject }));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "default",
  assignInitialSessionProject: (...args: unknown[]) => mocks.assignInitial(...args),
}));

import { DecisionModelNotice } from "@/components/chat-home/notices/DecisionModelNotice";
import {
  DECISION_MODEL_NOTICE_DISMISSED_KEY,
  DECISION_MODEL_NOTICE_SNOOZE_MS,
  DECISION_MODEL_NOTICE_SNOOZED_UNTIL_KEY,
} from "@/components/chat-home/notices/decision-model-notice-dismissal";
import { decisionModelReadiness } from "@/components/chat-home/notices/decision-model-readiness";
import {
  DECISION_MODEL_SETUP_PROMPT,
  DECISION_MODEL_SETUP_SKILL,
} from "@/components/chat-home/notices/decision-model-setup";
import type { PurposeProvider } from "@/gateway/modelPurposesApi";

const row = { id: "jev-1.13.0", name: "Jev" };
const typesafe = (over: Partial<PurposeProvider>): PurposeProvider => ({
  provider: "typesafe",
  rows: [row],
  default: "jev-1.13.0",
  usable: false,
  reason: "not-connected",
  ...over,
});
const openai = (over: Partial<PurposeProvider>): PurposeProvider => ({
  provider: "openai",
  rows: [{ id: "gpt-6-luna", name: "GPT-6 Luna" }],
  usable: false,
  reason: "not-connected",
  ...over,
});
const withJudgement = (providers: PurposeProvider[]) => ({ revision: 1, purposes: { judgement: { providers } } });

beforeEach(() => {
  window.localStorage.clear();
  mocks.purposes.current = null;
  mocks.navigate.mockReset();
  mocks.assignInitial.mockReset().mockResolvedValue(undefined);
  mocks.selectProject.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("decisionModelReadiness: there is a decision model when the judge has a target", () => {
  it("is unknown before the runtime answers", () => {
    expect(decisionModelReadiness(undefined)).toBe("unknown");
  });

  it("is missing with nothing connected", () => {
    expect(decisionModelReadiness({ providers: [typesafe({}), openai({})] })).toBe("missing");
  });

  it("is missing when the only usable provider offers no default and nothing is picked", () => {
    expect(decisionModelReadiness({ providers: [typesafe({}), openai({ usable: true, reason: undefined })] })).toBe(
      "missing",
    );
  });

  it("is ready once a provider with a default is usable", () => {
    expect(decisionModelReadiness({ providers: [typesafe({ usable: true, reason: undefined })] })).toBe("ready");
  });

  it("is ready once OpenAI's model is picked", () => {
    const picked = openai({
      usable: true,
      reason: undefined,
      current: { saved: "openai/gpt-6-luna", row: "gpt-6-luna", status: "current" },
    });
    expect(decisionModelReadiness({ providers: [typesafe({}), picked] })).toBe("ready");
  });
});

describe("DecisionModelNotice", () => {
  it("shows nothing before the runtime answers, and nothing once a decision model is usable", () => {
    const { container, rerender } = render(<DecisionModelNotice />);
    expect(container).toBeEmptyDOMElement();
    mocks.purposes.current = withJudgement([typesafe({ usable: true, reason: undefined })]);
    rerender(<DecisionModelNotice />);
    expect(container).toBeEmptyDOMElement();
  });

  it("opens a chat with main in Default Project that asks for help and pins the setup skill", async () => {
    mocks.purposes.current = withJudgement([typesafe({})]);
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("44444444-4444-4444-8444-444444444444");
    render(<DecisionModelNotice />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Set one up" }));
    });

    const sessionKey = "agent:main:aa:44444444-4444-4444-8444-444444444444";
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    // The session is in Default Project before the chat mounts, so the first send cannot race the header's Project.
    expect(mocks.assignInitial).toHaveBeenCalledWith(expect.anything(), sessionKey, "default");
    expect(mocks.assignInitial.mock.invocationCallOrder[0]).toBeLessThan(mocks.navigate.mock.invocationCallOrder[0]);
    expect(mocks.selectProject).toHaveBeenCalledWith("default");
    expect(mocks.navigate).toHaveBeenCalledWith("/chat/agent/main/aa/44444444-4444-4444-8444-444444444444", {
      state: { kickoff: { text: DECISION_MODEL_SETUP_PROMPT, skills: [DECISION_MODEL_SETUP_SKILL] } },
    });
  });

  it("starting the setup chat hides it for two weeks, then it comes back while there is still no decision model", async () => {
    mocks.purposes.current = withJudgement([typesafe({})]);
    const start = Date.UTC(2026, 10, 8, 12);
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    const { container } = render(<DecisionModelNotice />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Set one up" }));
    });

    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(Number(window.localStorage.getItem(DECISION_MODEL_NOTICE_SNOOZED_UNTIL_KEY))).toBe(
      start + DECISION_MODEL_NOTICE_SNOOZE_MS,
    );
    // Not closed for good: that is the close button's.
    expect(window.localStorage.getItem(DECISION_MODEL_NOTICE_DISMISSED_KEY)).toBeNull();
    cleanup();

    now.mockReturnValue(start + DECISION_MODEL_NOTICE_SNOOZE_MS - 1);
    expect(render(<DecisionModelNotice />).container).toBeEmptyDOMElement();
    cleanup();

    now.mockReturnValue(start + DECISION_MODEL_NOTICE_SNOOZE_MS + 1);
    render(<DecisionModelNotice />);
    expect(screen.getByRole("button", { name: "Set one up" })).toBeInTheDocument();
  });

  it("a model connected during the snooze keeps it away after the snooze ends", () => {
    window.localStorage.setItem(DECISION_MODEL_NOTICE_SNOOZED_UNTIL_KEY, "1");
    mocks.purposes.current = withJudgement([typesafe({ usable: true, reason: undefined })]);
    expect(render(<DecisionModelNotice />).container).toBeEmptyDOMElement();
  });

  it("does not open a chat when the Project assignment fails", async () => {
    mocks.purposes.current = withJudgement([typesafe({})]);
    mocks.assignInitial.mockRejectedValue(new Error("project_lookup_failed"));
    render(<DecisionModelNotice />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Set one up" }));
    });

    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Set one up" })).toBeEnabled();
    // A chat that never opened does not snooze the reminder.
    expect(window.localStorage.getItem(DECISION_MODEL_NOTICE_SNOOZED_UNTIL_KEY)).toBeNull();
  });

  it("closing it hides it on this device for good", () => {
    mocks.purposes.current = withJudgement([typesafe({})]);
    const { container } = render(<DecisionModelNotice />);
    fireEvent.click(screen.getByRole("button", { name: "Hide this notice" }));
    expect(container).toBeEmptyDOMElement();
    expect(window.localStorage.getItem(DECISION_MODEL_NOTICE_DISMISSED_KEY)).toBe("1");
    cleanup();
    expect(render(<DecisionModelNotice />).container).toBeEmptyDOMElement();
  });

  it("pins a skill the runtime ships", () => {
    const skill = path.resolve(
      __dirname,
      "../../../runtime/assets/skill-data",
      DECISION_MODEL_SETUP_SKILL,
      "SKILL.md",
    );
    expect(fs.readFileSync(skill, "utf8")).toMatch(new RegExp(`^---\\nname: ${DECISION_MODEL_SETUP_SKILL}\\n`));
  });
});
