import { describe, expect, it } from "vitest";

import {
  chatTitleOrDefault,
  sessionTitle,
} from "@/components/session-helpers";
import type { SessionRow } from "@/monitors/hooks";

const untitledSession: SessionRow = {
  key: "agent:main:aa:8f0c2e69-4b34-47b5-89f0-4490b4ce7835",
  kind: "direct",
  updatedAt: null,
};

const titleCases: Array<[string, Partial<SessionRow>, string]> = [
  ["missing titles", {}, "New Chat"],
  ["empty titles", { label: "   " }, "New Chat"],
  ["internal-only titles", { label: " [[oc:voice-warmup]] " }, "New Chat"],
  ["raw session-key titles", { label: untitledSession.key }, "New Chat"],
  ["readable titles", { label: "Roadmap review" }, "Roadmap review"],
  [
    "a readable derived title after a raw pin label",
    { pinLabel: untitledSession.key, derivedTitle: "Release planning" },
    "Release planning",
  ],
];

describe("sessionTitle", () => {
  it.each(titleCases)("resolves %s", (_case, overrides, expected) => {
    expect(sessionTitle({ ...untitledSession, ...overrides })).toBe(expected);
  });

  it("uses the same fallback for saved titles outside a session row", () => {
    expect(chatTitleOrDefault(untitledSession.key)).toBe("New Chat");
  });
});
