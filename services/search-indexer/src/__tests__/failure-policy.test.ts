import { describe, expect, it } from "vitest";
import { classifyFailure, failureCode, failureBackoffMs } from "../failure-policy.js";
import { GatewayReaderHttpError } from "../gateway-client.js";

function withCode(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("failure classification", () => {
  it("ends the run when the gateway refuses the indexer or the indexer's own database fails", () => {
    for (const status of [401, 403, 407, 429]) {
      expect(classifyFailure(new GatewayReaderHttpError(status, "/sessions/catalog"))).toBe("run");
    }
    expect(classifyFailure(new Error("gateway_reader_credential_unavailable"))).toBe("run");
    expect(classifyFailure(withCode("database or disk is full", "SQLITE_FULL"))).toBe("run");
    expect(classifyFailure(withCode("database is locked", "SQLITE_BUSY"))).toBe("run");
  });

  it("asks the gateway before blaming a session for a timeout or a dropped connection", () => {
    expect(classifyFailure(new Error("gateway_reader_timeout:/sessions/x/history"))).toBe("probe");
    expect(classifyFailure(withCode("connect ECONNREFUSED 172.17.0.1:18789", "ECONNREFUSED"))).toBe("probe");
    expect(classifyFailure(withCode("socket hang up", "ECONNRESET"))).toBe("probe");
    expect(classifyFailure(withCode("getaddrinfo EAI_AGAIN gateway", "EAI_AGAIN"))).toBe("probe");
    for (const status of [502, 503, 504]) {
      expect(classifyFailure(new GatewayReaderHttpError(status, "/sessions/x/history"))).toBe("probe");
    }
  });

  it("blames the item for anything the gateway answered about that item", () => {
    for (const status of [400, 404, 409, 410, 413, 422, 500]) {
      expect(classifyFailure(new GatewayReaderHttpError(status, "/sessions/x/history"))).toBe("item");
    }
    expect(classifyFailure(new Error("gateway_history_cursor_did_not_advance:agent:main:x"))).toBe("item");
    expect(classifyFailure(new Error("gateway_history_lineage_unstable:agent:main:x"))).toBe("item");
    expect(classifyFailure(new Error("history_item_invalid"))).toBe("item");
    expect(classifyFailure(new Error("gateway_reader_response_too_large:/sessions/x/history"))).toBe("item");
    expect(classifyFailure(withCode("UNIQUE constraint failed", "SQLITE_CONSTRAINT_UNIQUE"))).toBe("item");
    expect(classifyFailure(withCode("string or blob too big", "SQLITE_TOOBIG"))).toBe("item");
    expect(classifyFailure(withCode("EACCES: permission denied, scandir '/w/locked'", "EACCES"))).toBe("item");
    expect(classifyFailure(new TypeError("Cannot read properties of undefined (reading 'seq')"))).toBe("item");
  });
});

describe("failure codes", () => {
  it("names a failure by its code, never by free text that could carry content", () => {
    expect(failureCode(new Error("gateway_history_cursor_did_not_advance:agent:main:x"))).toBe(
      "gateway_history_cursor_did_not_advance",
    );
    expect(failureCode(new GatewayReaderHttpError(500, "/sessions/x/history"))).toBe("gateway_reader_http_500");
    expect(failureCode(withCode("EACCES: permission denied, scandir '/private/notes'", "EACCES"))).toBe("EACCES");
    expect(failureCode(withCode("no such table: tasks", "ERR_SQLITE_ERROR"))).toBe("ERR_SQLITE_ERROR");
    expect(failureCode(new SyntaxError("Unexpected token 'h', \"hello secret\" is not valid JSON"))).toBe(
      "SyntaxError",
    );
    expect(failureCode(new Error("the quarterly plan is late"))).toBe("Error");
    expect(failureCode("plain string thrown")).toBe("unknown_error");
  });
});

describe("failure backoff", () => {
  it("doubles from an hour and stops at a day", () => {
    const hour = 60 * 60 * 1000;
    expect([1, 2, 3, 4, 5, 6, 7, 40].map(failureBackoffMs)).toEqual([
      hour,
      2 * hour,
      4 * hour,
      8 * hour,
      16 * hour,
      24 * hour,
      24 * hour,
      24 * hour,
    ]);
  });
});
