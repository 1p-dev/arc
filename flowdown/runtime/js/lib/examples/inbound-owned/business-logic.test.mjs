import test from "node:test";
import assert from "node:assert/strict";
import {
  bookingDedupeKey,
  bookingReference,
  formatBookingReply,
  replySubject,
  validateBookingRead,
} from "./business-logic.mjs";

test("a read must name a known kind, and a booking must carry a summary", () => {
  assert.equal(validateBookingRead({ kind: "booking_request", summary: "Four, Friday 8pm" }).valid, true);
  assert.equal(validateBookingRead({ kind: "not_a_booking" }).valid, true);
  assert.equal(validateBookingRead({ kind: "booking_request", summary: " " }).valid, false);
  assert.equal(validateBookingRead({ kind: "cancellation" }).valid, false);
});

test("dedupe prefers the transport message id and falls back to stable content", () => {
  const withId = { raw: { payload: { message: { messageId: "<bk-1@example.com>" } } } };
  assert.equal(bookingDedupeKey(withId), "booking:<bk-1@example.com>");

  const input = {
    accountId: "bookings",
    senderId: "guest@example.com",
    subject: "Table for four",
    text: "Friday at 8pm please.",
  };
  assert.equal(bookingDedupeKey(input), bookingDedupeKey({ ...input }));
});

test("the reference is stable for a given dedupe key", () => {
  const key = "booking:<bk-1@example.com>";
  assert.equal(bookingReference(key), bookingReference(key));
  assert.match(bookingReference(key), /^BK-[0-9A-F]{8}$/);
  assert.notEqual(bookingReference(key), bookingReference("booking:<bk-2@example.com>"));
});

test("a reply threads on the original subject and does not double the Re: prefix", () => {
  assert.equal(replySubject("Your booking request", "Table for four"), "Re: Table for four");
  assert.equal(replySubject("Your booking request", "Re: Table for four"), "Re: Table for four");
  assert.equal(replySubject("Your booking request", ""), "Your booking request");
});

test("a booking is acknowledged with its reference and a non-booking is told nobody reads this mailbox", () => {
  const booking = formatBookingReply({
    read: { kind: "booking_request", summary: "Four people, Friday 8pm", sourceSubject: "Table for four" },
    reference: "BK-DEADBEEF",
    senderId: "guest@example.com",
    fallbackSubject: "Your booking request",
  });
  assert.match(booking.message, /BK-DEADBEEF/);
  assert.match(booking.message, /Four people, Friday 8pm/);

  const declined = formatBookingReply({
    read: { kind: "not_a_booking", sourceSubject: "" },
    reference: "BK-DEADBEEF",
    senderId: "vendor@example.com",
    fallbackSubject: "This mailbox takes bookings only",
  });
  assert.equal(declined.subject, "This mailbox takes bookings only");
  assert.match(declined.message, /nobody here will read this message/);
  assert.doesNotMatch(declined.message, /BK-DEADBEEF/);
});
