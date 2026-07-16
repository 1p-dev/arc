import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPOSER_DRAFT_MAX_WAIT_MS,
  COMPOSER_DRAFT_TTL_MS,
  chatComposerDraftId,
  composerDraftStorageKey,
  createComposerDraftScheduler,
  readComposerDraft,
  removeComposerDraft,
  writeComposerDraft,
} from "@/lib/composer-drafts";

describe("composer drafts", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it("uses the session identity for existing chats", () => {
    expect(chatComposerDraftId({
      sessionKey: "agent:main:aa:chat-1",
      agentId: "main",
      projectId: "project-a",
    })).toBe("agent:main:aa:chat-1");
  });

  it("partitions new-chat drafts by canonical agent URL and project", () => {
    expect(chatComposerDraftId({ agentId: "main", projectId: "project-a" }))
      .toBe("url:/chat?project=project-a");
    expect(chatComposerDraftId({ agentId: "research agent", projectId: "project-b" }))
      .toBe("url:/chat/research%20agent?project=project-b");
  });

  it("expires drafts after two days", () => {
    writeComposerDraft("draft-a", "Still working", { storage: localStorage, now: 100 });

    expect(readComposerDraft("draft-a", {
      storage: localStorage,
      now: 100 + COMPOSER_DRAFT_TTL_MS - 1,
    })).toBe("Still working");
    expect(readComposerDraft("draft-a", {
      storage: localStorage,
      now: 100 + COMPOSER_DRAFT_TTL_MS,
    })).toBeNull();
    expect(localStorage.getItem(composerDraftStorageKey("draft-a"))).toBeNull();
  });

  it("migrates legacy text and prunes expired records on the next write", () => {
    localStorage.setItem(composerDraftStorageKey("legacy"), "Old plain text");
    localStorage.setItem(composerDraftStorageKey("expired"), JSON.stringify({
      version: 1,
      text: "Too old",
      updatedAt: 0,
    }));

    writeComposerDraft("current", "Current text", {
      storage: localStorage,
      now: COMPOSER_DRAFT_TTL_MS + 1,
    });

    expect(readComposerDraft("legacy", {
      storage: localStorage,
      now: COMPOSER_DRAFT_TTL_MS + 1,
    })).toBe("Old plain text");
    expect(localStorage.getItem(composerDraftStorageKey("expired"))).toBeNull();
    expect(readComposerDraft("current", {
      storage: localStorage,
      now: COMPOSER_DRAFT_TTL_MS + 1,
    })).toBe("Current text");
  });

  it("saves one second after typing pauses", () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const scheduler = createComposerDraftScheduler(save);

    scheduler.schedule();
    vi.advanceTimersByTime(900);
    scheduler.schedule();
    vi.advanceTimersByTime(999);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(save).toHaveBeenCalledOnce();
  });

  it("checkpoints continuous input at the five-second maximum wait", () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const scheduler = createComposerDraftScheduler(save);

    scheduler.schedule();
    for (let elapsed = 900; elapsed < COMPOSER_DRAFT_MAX_WAIT_MS; elapsed += 900) {
      vi.advanceTimersByTime(900);
      scheduler.schedule();
    }
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(save).toHaveBeenCalledOnce();
  });

  it("cannot restore a submitted draft from a pending save", () => {
    vi.useFakeTimers();
    const draftId = "submitted-draft";
    writeComposerDraft(draftId, "Send this now", { storage: localStorage });
    const scheduler = createComposerDraftScheduler(() => {
      writeComposerDraft(draftId, "Send this now", { storage: localStorage });
    });

    scheduler.schedule();
    scheduler.cancel();
    removeComposerDraft(draftId, { storage: localStorage });

    expect(localStorage.getItem(composerDraftStorageKey(draftId))).toBeNull();
    vi.advanceTimersByTime(COMPOSER_DRAFT_MAX_WAIT_MS);
    expect(localStorage.getItem(composerDraftStorageKey(draftId))).toBeNull();
  });
});
