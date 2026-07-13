/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it } from "vitest";
import {
  loadProviderAlertMutes,
  saveProviderAlertMutes,
  withProviderAlertMuteForever,
} from "@/lib/provider-alert-mutes";

describe("provider alert mute storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("persists a provider's acknowledged state across reloads", () => {
    saveProviderAlertMutes({
      "anthropic:default": "usage:red",
      "openai-codex:work": "error:Signed out",
    });

    expect(loadProviderAlertMutes()).toEqual({
      "anthropic:default": "usage:red",
      "openai-codex:work": "error:Signed out",
    });
  });

  it("removes the stored record when no mutes remain", () => {
    saveProviderAlertMutes({ "anthropic:default": "usage:red" });
    saveProviderAlertMutes({});

    expect(loadProviderAlertMutes()).toEqual({});
  });

  it("persists a permanent mute across reloads", () => {
    const mutes = withProviderAlertMuteForever({}, "anthropic:default");
    saveProviderAlertMutes(mutes);

    expect(loadProviderAlertMutes()).toEqual(mutes);
  });
});
