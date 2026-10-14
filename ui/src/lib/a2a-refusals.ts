/**
 * The runtime's refusal tokens, as sentences a person can act on.
 *
 * The handlers answer with the service's own `reason` -- `invalid_code`,
 * `peer_refused`, `no_origin` -- which is a machine token and not a sentence in
 * anybody's language. Someone standing at the approve box with a code they
 * were sent cannot act on `invalid_code`.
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
  // The code is a secret the ASKING installation minted (pairing wire 4), and
  // this side checks it against a proof that installation sent. So a mismatch
  // is a code that lost a piece on the way, a code for a different request, or
  // a request that is not from the person who sent the code. In that order,
  // because the first is far more likely and the last is the one worth knowing.
  invalid_code:
    "That code does not match this request. Paste the whole code again, and check it is for this request and not another. " +
    "If it keeps not matching, stop and turn the request down: it may not be from the person who sent you the code, or somebody may be in the middle.",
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
  // The refusal pairing wire 4 exists to make. A mistyped code cannot cause it:
  // that dies on the owner's side, which then never says approved.
  peer_unproven:
    "Whatever answered that link said it had approved, and could not prove it holds the code you sent. Nothing was added. " +
    "The link did not lead to the installation your code was entered on, or somebody is in the middle. Stop, and get the link again from that person directly.",
  peer_unproven_ended:
    "Whatever answered that link kept saying it had approved without proving it holds the code you sent, so the request has been dropped. Nothing was added. " +
    "Get the link again from that person directly before you ask again.",
  unreachable: "Could not reach the other installation.",
  refused: "The other installation refused.",
  malformed_reply: "The other installation answered with something Player One could not read.",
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
  unknown_peer: "That installation is not one this one is connected to any more.",
  invalid_label: "That name cannot be used. Keep it to one line of plain text, within the length the box allows.",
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
  // Chat invites, the team room's door.
  not_hosted_chat:
    "Only a chat another installation started with one of your shared agents can have others invited into it, and never a public link's chat.",
  invalid_invite: "That expiry or number of uses is outside what an invite can be set to.",
  unknown_invite: "There is no such invite here.",
  // Joining a chat another installation hosts. An invite gives no access by
  // itself, so the first one says what to do instead.
  bad_join_link: "That is not an invite to a chat. Ask them to send the invite link again.",
  join_no_grant:
    "You are not connected to the agent that invite is for, so you cannot join its chat. Ask for its share link and connect to it first.",
  join_unconfirmed: "Their installation could not be asked, or did not confirm the join. Nothing was joined; try again shortly.",
  join_invalid: "Their installation does not recognise that invite for your connection. Ask them for a new one.",
  join_revoked: "They took that invite back.",
  join_expired: "That invite has run out. Ask them for a new one.",
  join_used_up: "That invite has been used as many times as it allows. Ask them for a new one.",
  join_chat_gone: "The chat that invite was for is not there any more.",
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
