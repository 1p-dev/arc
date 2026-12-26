import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { sessionIndexList, sessionIndexOnStart, sessionIndexSearch } from "./session-index.js";

/**
 * SQLite's LIKE folds the letters A to Z and no others, so a search for "żurrieq"
 * missed a chat titled "Żurrieq". Both searches of the catalogue answer the same.
 */

function chat(name: string, columns: { title?: string; firstText?: string; lastText?: string }) {
  const sessionKey = `agent:main:aa:${name}`;
  sessionIndexOnStart({
    sessionKey,
    sessionId: `${name}-id`,
    lineage: { rootKey: sessionKey, depth: 0, leadKey: null },
  });
  getPlayerOneDb()
    .prepare("UPDATE session_index SET title = ?, firstText = ?, lastText = ? WHERE sessionKey = ?")
    .run(columns.title ?? null, columns.firstText ?? null, columns.lastText ?? null, sessionKey);
  return sessionKey;
}

const listed = (titleQuery: string, extra: Parameters<typeof sessionIndexList>[0] = {}) =>
  sessionIndexList({ titleQuery, ...extra })
    .map((row) => row.sessionKey)
    .toSorted();
const searched = (query: string) =>
  sessionIndexSearch(query)
    .map((row) => row.sessionKey)
    .toSorted();

let capital: string;
let lower: string;
let other: string;

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  capital = chat("capital", { title: "Żurrieq harbour plan" });
  lower = chat("lower", { title: "notes on żurrieq" });
  // Differs from the needle in the one letter that is not ASCII.
  other = chat("other", { title: "Zurrieq and Xurrieq" });
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("searching chat titles for a letter outside A-Z", () => {
  it("finds a capital by its small letter, and the small letter by the capital", () => {
    expect(listed("żurrieq")).toEqual([capital, lower].toSorted());
    expect(listed("ŻURRIEQ")).toEqual([capital, lower].toSorted());
    expect(searched("żurrieq")).toEqual([capital, lower].toSorted());
    expect(searched("ŻURRIEQ")).toEqual([capital, lower].toSorted());
  });

  it("does not find a title that differs in that letter", () => {
    expect(listed("żurrieq")).not.toContain(other);
    expect(searched("żurrieq")).not.toContain(other);
  });

  it("matches a letter from other alphabets the same way", () => {
    const greek = chat("greek", { title: "Σχέδιο" });
    const cyrillic = chat("cyrillic", { title: "ПЛАН работы" });
    expect(listed("σχέδιο")).toEqual([greek]);
    expect(searched("σχέδιο")).toEqual([greek]);
    expect(listed("план")).toEqual([cyrillic]);
    expect(searched("план")).toEqual([cyrillic]);
  });

  it("keeps the ASCII letters case-blind in a query that holds one outside A-Z", () => {
    expect(listed("HARBOUR żurrieq")).toEqual([]);
    expect(listed("żURRIEQ")).toEqual([capital, lower].toSorted());
    const mixed = chat("mixed", { title: "Plan: Żurrieq HARBOUR" });
    expect(listed("żurrieq harbour")).toEqual([capital, mixed].toSorted());
  });

  it("takes a % or _ in the query as the character it is", () => {
    const literal = chat("literal", { title: "Żu_100% done" });
    chat("wild", { title: "Żuxy1000 done" });
    expect(listed("żu_100%")).toEqual([literal]);
    expect(searched("żu_100%")).toEqual([literal]);
  });

  it("pages over the matches, not over a wider set that was cut afterwards", () => {
    chat("third", { title: "Żurrieq again" });
    chat("fourth", { title: "Zzz unrelated" });
    expect(sessionIndexList({ titleQuery: "żurrieq", limit: 2, offset: 0 })).toHaveLength(2);
    expect(sessionIndexList({ titleQuery: "żurrieq", limit: 2, offset: 2 })).toHaveLength(1);
  });
});

describe("searching the first and last message text", () => {
  it("finds a capital outside A-Z by its small letter in either", () => {
    const first = chat("first", { title: "one", firstText: "Ċensu came by" });
    const last = chat("last", { title: "two", lastText: "see ĊENSU later" });
    expect(searched("ċensu")).toEqual([first, last].toSorted());
  });
});

describe("searching with ASCII only", () => {
  it("is still blind to the case of A-Z", () => {
    expect(listed("ZURRIEQ")).toEqual([other]);
    expect(searched("zurrieq")).toEqual([other]);
  });
});
