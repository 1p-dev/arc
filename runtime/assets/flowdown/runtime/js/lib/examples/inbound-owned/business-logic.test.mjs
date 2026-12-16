import test from "node:test";
import assert from "node:assert/strict";
import { fileReference, filedRecord, inboundDedupeKey } from "./business-logic.mjs";

const inboundFor = (message, extra = {}) => ({
  ok: true,
  channel: "email",
  accountId: "receipts",
  senderId: "billing@supplier.example",
  contactId: null,
  messageType: "text",
  subject: "Invoice 4471",
  text: "Your invoice for March is attached.",
  raw: { payload: { message } },
  ...extra,
});

test("dedupe prefers the transport message id and falls back to stable content", () => {
  assert.equal(
    inboundDedupeKey(inboundFor({ messageId: "<rcp-1@example.com>" })),
    "receipt:<rcp-1@example.com>",
  );
  assert.equal(inboundDedupeKey(inboundFor({ id: "rcp-2" })), "receipt:rcp-2");

  const withoutId = inboundFor({});
  assert.match(inboundDedupeKey(withoutId), /^receipt-content:[0-9a-f]{24}$/);
  assert.equal(inboundDedupeKey(withoutId), inboundDedupeKey(inboundFor({})));
  assert.notEqual(
    inboundDedupeKey(withoutId),
    inboundDedupeKey(inboundFor({}, { subject: "Invoice 4472" })),
  );
});

test("the filed record is the normalised message, and the arrival time is the transport's", () => {
  const record = filedRecord(
    inboundFor({ messageId: "<rcp-1@example.com>", timestamp: 1773532800000 }, { contactId: "contact_7" }),
    { reference: "RCP-DEADBEEF" },
  );
  assert.deepEqual(record, {
    reference: "RCP-DEADBEEF",
    channel: "email",
    accountId: "receipts",
    senderId: "billing@supplier.example",
    contactId: "contact_7",
    subject: "Invoice 4471",
    messageId: "<rcp-1@example.com>",
    receivedAt: 1773532800000,
    hasText: true,
  });
});

test("filing the same mail twice writes the same row: nothing in the record reads the clock", () => {
  const inbound = inboundFor({ messageId: "<rcp-1@example.com>", timestamp: 1773532800000 });
  const first = filedRecord(inbound, { reference: "RCP-DEADBEEF" });
  const second = filedRecord(inbound, { reference: "RCP-DEADBEEF" });
  assert.deepEqual(first, second);
});

test("a mail with no usable transport fields still files, with the gaps recorded as null", () => {
  const record = filedRecord(inboundFor({}, { accountId: null, subject: null }), { reference: "RCP-1" });
  assert.equal(record.messageId, null);
  assert.equal(record.receivedAt, null);
  assert.equal(record.accountId, null);
  assert.equal(record.subject, null);
});

test("an attachment-only mail is filed and its empty body is recorded, not refused", () => {
  const record = filedRecord(inboundFor({ messageId: "<html-only@example.com>" }, { text: "   " }), {
    reference: "RCP-1",
  });
  assert.equal(record.hasText, false);
});

test("the reference is stable for a given dedupe key", () => {
  const key = "receipt:<rcp-1@example.com>";
  assert.equal(fileReference(key), fileReference(key));
  assert.match(fileReference(key), /^RCP-[0-9A-F]{8}$/);
  assert.notEqual(fileReference(key), fileReference("receipt:<rcp-2@example.com>"));
});
