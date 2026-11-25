import { describe, expect, it } from "vitest";
import { APP_VIEW_MAX_CHARS, APP_VIEW_MAX_PARAMS, APP_VIEW_VALUE_MAX_CHARS, appThemeMode, isAppPopoutMessage, readAppViewMessage, readAppViewQuery } from "./app-view";

/**
 * What an app says it shows (`app-view.ts`): the app's own words, so the query is read strictly and rebuilt, never
 * pasted onto the frame's address or the window's route.
 */

describe("the view an app says it shows", () => {
  it("rebuilds the query, encoding every value, with or without a leading ?", () => {
    expect(readAppViewQuery("chat=agent:main:main&tab=organization")).toBe("chat=agent%3Amain%3Amain&tab=organization");
    expect(readAppViewQuery("?chat=agent:main:main&tab=organization")).toBe("chat=agent%3Amain%3Amain&tab=organization");
    expect(readAppViewQuery("tab=<script>alert(1)</script>")).toBe("tab=%3Cscript%3Ealert%281%29%3C%2Fscript%3E");
    expect(readAppViewQuery("next=javascript:alert(1)#x")).toBe("next=javascript%3Aalert%281%29%23x");
  });

  it("takes the empty query as the app's default view", () => {
    expect(readAppViewQuery("")).toBe("");
    expect(readAppViewQuery("?")).toBe("");
  });

  it("takes as many names as the limit, and refuses one more", () => {
    const params = (n: number) => Array.from({ length: n }, (_, i) => `p${i}=x`).join("&");
    expect(readAppViewQuery(params(APP_VIEW_MAX_PARAMS))).toBe(params(APP_VIEW_MAX_PARAMS));
    expect(readAppViewQuery(params(APP_VIEW_MAX_PARAMS + 1))).toBeNull();
  });

  it("counts a name given twice as two", () => {
    const repeated = Array.from({ length: APP_VIEW_MAX_PARAMS + 1 }, () => "tab=x").join("&");
    expect(readAppViewQuery(repeated)).toBeNull();
  });

  it.each([
    ["a capital letter", "Tab=x"],
    ["a leading digit", "1tab=x"],
    ["a leading underscore", "__proto__=x"],
    ["a space", "my tab=x"],
    ["a space spelt as a plus", "my+tab=x"],
    ["an encoded slash", "a%2Fb=x"],
    ["a dot", "a.b=x"],
    ["no name at all", "=x"],
    ["a name past 32 characters", `${"a".repeat(33)}=x`],
  ])("refuses a name with %s", (_why, raw) => {
    expect(readAppViewQuery(raw)).toBeNull();
  });

  it("takes a value at its limit, and refuses one character more", () => {
    expect(readAppViewQuery(`chat=${"a".repeat(APP_VIEW_VALUE_MAX_CHARS)}`)).toBe(`chat=${"a".repeat(APP_VIEW_VALUE_MAX_CHARS)}`);
    expect(readAppViewQuery(`chat=${"a".repeat(APP_VIEW_VALUE_MAX_CHARS + 1)}`)).toBeNull();
  });

  it("refuses a query longer than the limit, however few its names", () => {
    expect(readAppViewQuery(`a=${"%41".repeat(Math.ceil(APP_VIEW_MAX_CHARS / 3))}`)).toBeNull();
  });

  it.each([
    ["an encoded line break", "tab=org%0Aanization"],
    ["an encoded null", "tab=%00"],
    ["an encoded escape", "tab=%1B%5B2J"],
    ["an encoded DEL", "tab=%7F"],
    ["a raw tab", "tab=a\tb"],
  ])("refuses a value with a control character: %s", (_why, raw) => {
    expect(readAppViewQuery(raw)).toBeNull();
  });

  it.each([
    ["a number", 42],
    ["nothing", null],
    ["undefined", undefined],
    ["an object", { tab: "organization" }],
    ["an array", ["tab=organization"]],
  ])("refuses a query that is not a string: %s", (_why, raw) => {
    expect(readAppViewQuery(raw)).toBeNull();
  });
});

describe("the view message", () => {
  it("is exactly { t: view, query }", () => {
    expect(readAppViewMessage({ t: "view", query: "tab=organization" })).toBe("tab=organization");
    expect(readAppViewMessage({ t: "view", query: "" })).toBe("");
  });

  it.each([
    ["no query", { t: "view" }],
    ["a query that is not a string", { t: "view", query: 7 }],
    ["another field in place of the query", { t: "view", href: "/admin" }],
    ["a field riding along", { t: "view", query: "tab=organization", href: "/admin" }],
    ["another kind", { t: "open", query: "tab=organization" }],
    ["a hostile query", { t: "view", query: "Tab=%0A" }],
    ["an array", ["view", "tab=organization"]],
    ["nothing", null],
    ["a string", "tab=organization"],
  ])("refuses %s", (_why, data) => {
    expect(readAppViewMessage(data)).toBeNull();
  });
});

describe("the pop-out message", () => {
  it("is exactly { t: popout }", () => {
    expect(isAppPopoutMessage({ t: "popout" })).toBe(true);
  });

  it.each([
    ["a field riding along", { t: "popout", href: "https://evil.example.com/" }],
    ["a query riding along", { t: "popout", query: "tab=organization" }],
    ["another kind", { t: "view" }],
    ["an array", ["popout"]],
    ["nothing", null],
    ["a string", "popout"],
  ])("is not %s", (_why, data) => {
    expect(isAppPopoutMessage(data)).toBe(false);
  });
});

describe("Arc's look as the frame is told it", () => {
  it("is dark only when the resolved theme is dark, and light otherwise", () => {
    expect(appThemeMode("dark")).toBe("dark");
    expect(appThemeMode("light")).toBe("light");
    expect(appThemeMode(undefined)).toBe("light");
    expect(appThemeMode("system")).toBe("light");
    expect(appThemeMode("Dark")).toBe("light");
  });
});
