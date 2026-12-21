/**
 * Telephone numbers, in one form. Every number a line stores (its own, the
 * operator's) and every number a provider reports is reduced to E.164 here
 * and compared as such, so "0044 20 79460123", "+44 20 7946 0123" and
 * "(+44) 20-7946-0123" are one number, and a number typed without its country
 * code is refused rather than stored and silently never matched (operator
 * steer, 2026-09-04: with operator numbers now granting the chat's owner
 * authority, a stored form that cannot match downgrades the operator without
 * a word).
 *
 * The parsing is libphonenumber-js's, the port of Google's libphonenumber,
 * on its smallest metadata build; this module is its only import site.
 */
import { parsePhoneNumberFromString } from "libphonenumber-js/min";

/** The form a number must take, worded for the operator. */
export const PHONE_NUMBER_FORM = "international form with the country code, +442079460123 or 00442079460123";

/**
 * The E.164 form of a number that carries its country code as "+" or "00",
 * spacing and punctuation aside. Undefined for a national number, an
 * invalid one, or anything that is not a number.
 */
export function toE164(value: string): string | undefined {
  const compact = value.replace(/[\s().-]/g, "");
  if (!compact) {
    return undefined;
  }
  const international = compact.startsWith("00") ? `+${compact.slice(2)}` : compact;
  if (!international.startsWith("+")) {
    return undefined;
  }
  const parsed = parsePhoneNumberFromString(international);
  return parsed?.isValid() ? parsed.number : undefined;
}

/** Are these the same number? Only when both reduce to the same E.164; a number without a country code matches nothing. */
export function samePhoneNumber(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) {
    return false;
  }
  const left = toE164(a);
  return left !== undefined && left === toE164(b);
}
