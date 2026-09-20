/**
 * The runtime's refusal tokens, as sentences a person can act on.
 *
 * The handlers answer with the service's own `reason` -- `invalid_code`,
 * `peer_refused`, `no_origin` -- which is a machine token and not a sentence in
 * anybody's language. Someone standing at the approve box with a code being
 * read out to them cannot act on `invalid_code`.
 *
 * So the words are here, keyed on the TOKEN. That is the distinction the
 * "never gate on English" rule turns on: this keys on runtime state, which is
 * what the rule asks for, and never on the prose around it. A token with no
 * entry falls through to whatever the runtime said, so a new refusal is
 * readable-ish rather than swallowed.
 *
 * Its own file because it is a stopgap that should not outlive its cause. The
 * fix belongs at the other end: a structured reason on the error
 * (`error.details.reason`) plus an operator sentence the runtime owns, at which
 * point this file is deleted rather than translated. Until then the tokens are
 * a second copy of a runtime vocabulary with no pin on it -- see the note in
 * `engram/inbox/`.
 */
const A2A_REFUSAL_SENTENCES: Record<string, string> = {
  human_confirmation_required: "Only a person signed in here can do this.",
  missing_scope: "Your sign-in does not allow this. Ask whoever runs this installation.",
  unknown_request:
    "That request is not waiting any more. It may have been answered, run out of time, or used up its tries.",
  // The code is DERIVED from the exchange now, not chosen by the other side, so
  // a mismatch is a mistyped code or somebody in the middle. The sentence says
  // both, in that order, because the first is far more likely and the second is
  // the one worth knowing.
  invalid_code:
    "That code does not match. Check it with them and try again -- and if it keeps not matching, stop: somebody may be in the middle.",
  too_many_attempts: "Too many wrong codes, so the request has been dropped. Ask them to start again.",
  already_granted: "They already have access to this agent.",
  already_requested: "You have already asked for this one.",
  expired: "The code has run out. Ask again to get a new one.",
  peer_refused: "The other installation turned this down.",
  // The one refusal on this surface that means somebody may be in the middle.
  // It says what to do rather than what happened, because a person reading it
  // has a code on screen and somebody on the phone.
  peer_key_changed:
    "The other installation is answering in a different name from the one it started with. Stop here and tell them: " +
    "do not finish this. Start again once you have spoken.",
  unreachable: "Could not reach the other installation.",
  refused: "The other installation refused.",
  malformed_reply: "The other installation answered with something Easy could not read.",
  bad_url: "That does not look like a link to a shared agent. Ask them to send it again.",
  self_peer: "That link points back at this installation, and sharing needs two.",
  bad_public_key: "The other installation did not identify itself properly.",
  unknown_agent: "There is no such agent on this installation.",
  imported_agent: "That agent belongs to another installation, so it cannot be shared from here.",
  no_origin: "This installation does not know its own address, so there is no link to give anybody.",
  unknown_project: "That project does not exist here. Pick one from the list, or leave it unset for the default.",
  invalid_profile:
    "The name or description you gave could not be used. Keep them to plain text, one paragraph, and within the lengths the boxes allow.",
  unknown_publication: "There is no such shared agent.",
  not_local: "That agent is not one of ours.",
  not_imported: "That agent did not come from another installation.",
  unknown_grant: "The approval behind this is gone, so there is nothing to act on.",
  identity_unavailable:
    "This installation cannot read its own identity, so it cannot pair with anything. Whoever runs it needs to look at that.",
  corrupt_identity_file:
    "This installation cannot read its own identity, so it cannot pair with anything. Whoever runs it needs to look at that.",
  unwritable_identity_file:
    "This installation cannot save its own identity, so it cannot pair with anything. Whoever runs it needs to look at that.",
  // Opening a publication to anyone. Each of these says what to do next,
  // because the person reading it is deciding whether to put an agent of theirs
  // in front of the public.
  not_sandboxed:
    "Only a sandboxed agent can be opened to anyone. Put this one in the jail first: everything an open link admits is a stranger, " +
    "and the jail is what bounds what they can reach.",
  already_open: "This agent already has a public link. Suspend, rotate or close that one first.",
  not_open: "There is no public link here to act on.",
  invalid_settings: "One of those numbers is outside what this can be set to.",
};

/**
 * One refusal, as the page should say it.
 *
 * Two ways in, and the first is the one that should be used. With a `detail`
 * argument the caller has the runtime's structured `details.reason` and this
 * looks the token up whole -- no parsing, nothing that could mistake a colon in
 * a sentence for a separator. Without one it falls back to splitting the
 * combined `<token>: <detail>` message, which is all a caller had before the
 * structured reason existed and is what the parity pin exercises.
 *
 * The detail can be the other instance's own words, so it is kept either way.
 */
export function a2aRefusalSentence(message: string, detail?: string): string {
  if (detail !== undefined) {
    const sentence = A2A_REFUSAL_SENTENCES[message];
    if (!sentence) return detail ? `${message}: ${detail}` : message;
    return detail ? `${sentence} (${detail})` : sentence;
  }
  const separator = message.indexOf(":");
  const token = (separator === -1 ? message : message.slice(0, separator)).trim();
  const sentence = A2A_REFUSAL_SENTENCES[token];
  if (!sentence) return message;
  const rest = separator === -1 ? "" : message.slice(separator + 1).trim();
  return rest ? `${sentence} (${rest})` : sentence;
}
