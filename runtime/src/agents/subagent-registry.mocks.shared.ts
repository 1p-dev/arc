import { vi } from "vitest";

const noop = () => {};

vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(async () => ({
    status: "ok",
    startedAt: 111,
    endedAt: 222,
  })),
}));

vi.mock("../infra/agent-events.js", () => ({
  QUEUED_LIFECYCLE_PHASE: "queued",
  onAgentEvent: vi.fn(() => noop),
}));
