/**
 * The language the operator's voice notes are transcribed in: the card's,
 * else the browser's hint, else none (the provider detects it). The hint is
 * the browser tag's primary subtag, strict like every write, and survives a
 * restart.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../test-helpers/state-dir-env.js";
import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "./operator-card-facts.js";
import {
  checkBrowserLanguage,
  loadOperatorLanguageHint,
  OPERATOR_LANGUAGE_HINT_FILENAME,
  readOperatorLanguageHint,
  resetOperatorLanguageForTests,
  resolveOperatorLanguage,
  setOperatorLanguageHint,
} from "./operator-language.js";

let snapshot: ReturnType<typeof snapshotStateDirEnv>;
let stateDir: string;

beforeEach(() => {
  snapshot = snapshotStateDirEnv();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-language-"));
  setStateDirEnv(stateDir);
  resetOperatorLanguageForTests();
  resetOperatorCardFactsForTests();
});

afterEach(() => {
  resetOperatorLanguageForTests();
  resetOperatorCardFactsForTests();
  restoreStateDirEnv(snapshot);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("resolveOperatorLanguage", () => {
  it("answers nothing with neither a card language nor a hint, so the provider detects it", () => {
    registerOperatorCardFacts(() => ({}));
    expect(resolveOperatorLanguage()).toBeUndefined();
  });

  it("takes the browser's hint while the card has no language", () => {
    registerOperatorCardFacts(() => ({}));
    setOperatorLanguageHint("en-GB");
    expect(resolveOperatorLanguage()).toEqual({ language: "en", source: "hint" });
  });

  it("the card wins over the hint", () => {
    registerOperatorCardFacts(() => ({ language: "mt" }));
    setOperatorLanguageHint("en-GB");
    expect(resolveOperatorLanguage()).toEqual({ language: "mt", source: "card" });
  });
});

describe("the browser language hint", () => {
  it("keeps the primary subtag of a browser tag, and refuses what the card could not hold", () => {
    expect(checkBrowserLanguage("en-GB")).toMatchObject({ ok: true, language: "en" });
    expect(checkBrowserLanguage("pt_BR")).toMatchObject({ ok: true, language: "pt" });
    expect(checkBrowserLanguage("MT")).toMatchObject({ ok: true, language: "mt" });
    expect(checkBrowserLanguage("English")).toMatchObject({ ok: false });
    expect(checkBrowserLanguage(42)).toMatchObject({ ok: false });
  });

  it("stores nothing on a refusal", () => {
    expect(setOperatorLanguageHint("Klingon").ok).toBe(false);
    expect(readOperatorLanguageHint()).toBeUndefined();
    expect(fs.existsSync(path.join(stateDir, OPERATOR_LANGUAGE_HINT_FILENAME))).toBe(false);
  });

  it("survives a restart through its file", () => {
    setOperatorLanguageHint("mt-MT");
    resetOperatorLanguageForTests();
    expect(readOperatorLanguageHint()).toBeUndefined();
    expect(loadOperatorLanguageHint()).toBe("mt");
  });
});
