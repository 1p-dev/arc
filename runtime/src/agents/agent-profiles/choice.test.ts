import { describe, expect, it } from "vitest";
import { MAX_CREATION_TOOL_NAMES, parseCreationProfile } from "./choice.js";

/**
 * The profile and tools a creator names for a new agent are checked once, at
 * the tool boundary. A creating agent chooses among the lean profiles and can
 * only take tools away; every value that is not exactly a lean profile's id
 * or a tool this instance knows is refused with what to do instead. Hostile
 * inputs first: an id that only looks like one, a name that is another tool's
 * alias, a pattern standing for tools nobody named, and lists too long to be
 * meant.
 */

const KNOWN = new Set(["exec", "read", "write", "apply_patch", "decide", "web_search", "browser", "site_admin"]);
const deps = { isKnownTool: (name: string) => KNOWN.has(name) };

function parse(input: { profile?: unknown; tools?: unknown; sandbox?: unknown }) {
  return parseCreationProfile(input, deps);
}

function refusal(input: Parameters<typeof parse>[0]) {
  const result = parse(input);
  if (result.ok) {
    throw new Error(`expected a refusal for ${JSON.stringify(input)}`);
  }
  return result;
}

describe("a creation's profile", () => {
  it("is no choice when neither profile nor tools is given: creation as before profiles", () => {
    expect(parse({})).toEqual({ ok: true });
    expect(parse({ profile: null, tools: null })).toEqual({ ok: true });
  });

  it("is taken exactly as a lean profile's id, with nothing denied", () => {
    expect(parse({ profile: "worker" })).toEqual({ ok: true, choice: { profile: "worker", deny: [] } });
    expect(parse({ profile: "coding" })).toEqual({ ok: true, choice: { profile: "coding", deny: [] } });
  });

  it("refuses main and coordinator, which the operator creates, under any spelling and with or without a sandbox", () => {
    for (const profile of ["main", "coordinator", "MAIN", "ｍａｉｎ", " coordinator "]) {
      for (const sandbox of [undefined, true]) {
        const refused = refusal({ profile, sandbox });
        expect(refused.error, profile).toBe("profile_operator_creates");
        expect(refused.message).toContain("the operator creates");
        expect(refused.message).toContain("worker, coding or public");
      }
    }
  });

  it("refuses an unknown id and says which to choose", () => {
    for (const profile of [
      "admin",
      "root",
      "full",
      "messaging",
      "minimal",
      "researcher",
      "sandbox",
      "coder",
      "support",
    ]) {
      const refused = refusal({ profile });
      expect(refused.error, profile).toBe("unknown_profile");
      expect(refused.message).toContain("Choose worker, coding or public");
    }
  });

  it("refuses a value that is not a short string", () => {
    for (const profile of [42, true, {}, ["worker"], "", "w".repeat(65)]) {
      expect(refusal({ profile }).error, JSON.stringify(profile)).toBe("unknown_profile");
    }
  });

  it("never maps a case variant or a normalising spelling onto an id, and names the id to use", () => {
    for (const [profile, id] of [
      ["Worker", "worker"],
      [" worker ", "worker"],
      ["ｗｏｒｋｅｒ", "worker"],
      ["PUBLIC", "public"],
      ["Coding", "coding"],
      ["ＣＯＤＩＮＧ", "coding"],
    ]) {
      const refused = refusal({ profile });
      expect(refused.error, profile).toBe("profile_spelling");
      expect(refused.message).toContain(`use '${id}'`);
    }
  });

  it("refuses a spelling that only looks like an id as unknown", () => {
    // A Cyrillic "о", a zero-width space, a trailing NUL: NFKC maps none of
    // them to the Latin id, so they are no profile at all.
    for (const profile of ["wоrker", "worker​", "worker\u0000"]) {
      expect(refusal({ profile }).error, JSON.stringify(profile)).toBe("unknown_profile");
    }
  });

  it("takes coding with tools to deny, as it takes worker", () => {
    expect(parse({ profile: "coding", tools: { deny: ["EXEC", "browser"] } })).toEqual({
      ok: true,
      choice: { profile: "coding", deny: ["browser", "exec"] },
    });
    // And adds nothing, as for worker.
    expect(refusal({ profile: "coding", tools: { alsoAllow: ["site_admin"] } }).error).toBe("invalid_tools");
  });

  it("refuses the reserved system agents' profiles, which their ids fix", () => {
    for (const profile of ["engram", "passthrough", "Engram"]) {
      expect(refusal({ profile }).error, profile).toBe("profile_reserved");
    }
  });

  it("keeps a quoted value short and on one line in the refusal", () => {
    const refused = refusal({ profile: `x\n${"y".repeat(60)}` });
    expect(refused.message).not.toContain("\n");
    expect(refused.message.length).toBeLessThan(160);
  });
});

describe("a sandboxed agent's profile", () => {
  it("is public or none, and is no choice: the jail's rules stand", () => {
    expect(parse({ sandbox: true })).toEqual({ ok: true });
    expect(parse({ sandbox: true, profile: "public" })).toEqual({ ok: true });
  });

  it("is refused as anything but public", () => {
    expect(refusal({ sandbox: true, profile: "worker" }).error).toBe("sandbox_profile_is_public");
    // A coding agent is not a jailed one: the jail's own prompt and tools stand there.
    expect(refusal({ sandbox: true, profile: "coding" }).error).toBe("sandbox_profile_is_public");
    expect(refusal({ sandbox: true, profile: "coding", tools: { deny: ["exec"] } }).error).toBe(
      "sandbox_profile_is_public",
    );
  });

  it("takes no tools: they are the jail's", () => {
    expect(refusal({ sandbox: true, profile: "public", tools: { deny: ["read"] } }).error).toBe("sandbox_tools_fixed");
  });

  it("is the only agent public is for", () => {
    expect(refusal({ profile: "public" }).error).toBe("public_needs_sandbox");
    expect(refusal({ profile: "public", sandbox: "true" }).error).toBe("public_needs_sandbox");
  });
});

describe("a creation's tools", () => {
  it("need a profile to be taken from", () => {
    expect(refusal({ tools: { deny: ["exec"] } }).error).toBe("tools_need_profile");
  });

  it("are deny, a list of names, and nothing else: no key adds a tool", () => {
    for (const tools of [
      [],
      "exec",
      { allow: ["exec"] },
      { alsoAllow: ["exec"] },
      { deny: [], alsoAllow: [] },
      { deny: "exec" },
      { deny: [1] },
      JSON.parse('{"__proto__": {"deny": []}}'),
    ]) {
      expect(refusal({ profile: "worker", tools }).error, JSON.stringify(tools)).toBe("invalid_tools");
    }
    expect(refusal({ profile: "worker", tools: { alsoAllow: ["exec"] } }).message).toContain("adds none");
  });

  it("are taken in the spelling the policy matches, so an alias is the tool it names", () => {
    expect(parse({ profile: "worker", tools: { deny: ["bash", "EXEC", "oc_exec", " exec "] } })).toEqual({
      ok: true,
      choice: { profile: "worker", deny: ["exec"] },
    });
    expect(parse({ profile: "worker", tools: { deny: ["apply-patch", "judge"] } })).toEqual({
      ok: true,
      choice: { profile: "worker", deny: ["apply_patch", "decide"] },
    });
  });

  it("refuses a tool this instance does not have", () => {
    const refused = refusal({ profile: "worker", tools: { deny: ["exec2"] } });
    expect(refused.error).toBe("unknown_tool");
    expect(refused.message).toContain("context_search");
  });

  it("refuses a wildcard or a tool group, which stand for tools nobody named", () => {
    for (const name of ["*", "exec*", "group:fs", "GROUP:runtime", "group:player-one"]) {
      expect(refusal({ profile: "worker", tools: { deny: [name] } }).error, name).toBe("tool_pattern");
    }
  });

  it("refuses a name that is not one: empty, spaced, or past the length a tool name has", () => {
    for (const name of ["", "web search", "../exec", "e".repeat(129)]) {
      expect(refusal({ profile: "worker", tools: { deny: [name] } }).error, name).toBe("invalid_tools");
    }
  });

  it("refuses an oversized list before reading a name of it", () => {
    const names = Array.from({ length: MAX_CREATION_TOOL_NAMES + 1 }, () => "exec");
    const refused = refusal({ profile: "worker", tools: { deny: names } });
    expect(refused.error).toBe("too_many_tools");
    expect(parse({ profile: "worker", tools: { deny: names.slice(1) } }).ok).toBe(true);
  });
});
