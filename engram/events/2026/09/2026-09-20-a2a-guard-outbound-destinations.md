> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A's outbound calls get one guarded path, and what writing it taught

Lane `{guard}`, round 2026-09-20-a2a-sharing, branch `lane/a2a-guard` from main `478a5b467`. Clears the root `TODO.md` release gate, "NO TAGGED RELEASE MAY CARRY A2A until its outbound calls are guarded".

## The defect

`createA2aSignedFetch` (`runtime/src/a2a/signed-fetch.ts`) resolved its transport as `params.fetchImpl ?? resolveProxyFetchFromEnv() ?? fetch`. No address guard, no DNS pinning, no size cap, no timeout -- on the three pairing POSTs to the origin in a pasted link, before any approval exists, and on the conversation JSON-RPC, its SSE stream and the agent card behind them. The `a2a_connections` tool's `request` action takes that URL from the MODEL, so it was an SSRF primitive rather than a social-engineering risk: three signed POSTs to any address the box can route to, with the timing and the error shape readable.

## The fix, and its one owner

`runtime/src/a2a/outbound-fetch.ts` owns where an A2A call may go and what it may spend. `a2aShareFetchPolicy` is gone from `profile/fetch.ts`; the card fetch imports the same policy, so there is one answer rather than two that agree today. It is `fetchWithSsrFGuard` plus five things:

1. The whole ORIGIN is pinned, not the hostname. `hostnameAllowlist` has no concept of a port or a scheme, so a peer pinned by name alone still admits `:2375` on the same box and a downgrade from https to http.
2. `personApprovedOrigin` is a required argument. Never inferred from the URL's shape, which is the one thing an attacker chooses.
3. Only canonical literals open (see the measurement below).
4. Link-local is never opened, whoever typed it: 169.254.169.254 is a metadata endpoint on most machines this runs on, and nobody pairs with one.
5. Caps per kind of call, counted as the body arrives, because `content-length` is a claim.

## Three things worth keeping

**The idle timeout on a conversation stream cannot be tight, and the reason is a property of the host.** `watchA2aConversationReplies` (`a2a/conversation/reply-source.ts`) watches for ten minutes and sends NOTHING while an agent thinks -- there is no keep-alive on that stream. So any idle timeout under the host's own deadline cuts a legitimate turn. The client's sits above it (11 min idle, 12 min total), and what an idle timeout buys there is the half-open connection, not the hostile peer: the total deadline bounds a stream that never ends and the byte caps bound one that never stops talking. The numbers are pinned against the host's exported constants by a test, so moving one goes red.

**A legacy IPv4 literal never reaches a policy as itself, and the measurement is what settles it.** `node -e` on this box: `new URL("http://2130706433").hostname` is `127.0.0.1`, and so are `0177.0.0.1`, `0x7f.0.0.1` and `127.1` -- the WHATWG host parser runs its own IPv4 parser. So there was no live bypass in the share card's policy and none is claimed. What still matters is which predicate a policy opens on: `isPrivateIpAddress` answers true for a legacy literal by failing CLOSED, which is right for refusing and exactly wrong for opening, so an opening built on it would open whatever it could not parse the day something hands it a raw hostname. The opening parses with `normalizeIpAddress` + `parseCanonicalIpAddress` instead.

**"Refused" and "refused before a socket opened" are different products.** Against a metadata endpoint a refusal after the TCP handshake has already answered the question that was being asked. Every refusal case in `outbound-fetch.test.ts` asserts a connection counter on the real server, not just the error type.

## The decision that changes behaviour, stated rather than buried

The private-network opening follows `personDrivenConnection` (`PERSON_CLIENT_MODES` = UI, WEBCHAT), the same answer that gates `a2a.pair.code`, `a2a.pair.approve` and `a2a.pair.claim`. A second, looser definition of "is a person driving this" for the same question would be exactly the drift `AGENTS.md` warns about. **Consequence:** an operator pairing two instances over 127.0.0.1 from `1p gateway call` (mode `cli`) is refused `destination_not_allowed` and has to paste the link on the Connections page. Pairing with a public instance from the CLI is unaffected. Changing it means one entry in `PERSON_CLIENT_MODES`, which changes the three human-only methods too.

It is also why the two two-instance e2e files and `test/a2a/pairing-steps.ts` now drive `a2a.pair.request` through `personRpc` rather than the fixture's `mode: "cli"` client. That is a truer model of the journey -- a paste is something somebody does at the page -- and driven the old way the pairing is correctly refused while the failure looks exactly like a product defect. The share card lane predicted this precisely.

## Refusals

One sentence, `a2a_destination_not_allowed`, for an off-origin port, a metadata address, a name that resolved inward, a redirect and a bad scheme alike: a caller that could tell those apart would be reading this instance's network out of the refusals. It travels as a typed `destination_not_allowed` on the pairing path (`A2aPeerCallFailure`, `A2aStartRequestFailure`), which the `a2a_connections` tool turns into a sentence telling the person to paste the link themselves. On the CONVERSATION path it reports as `peer_unreachable` with the sentence in `detail`, deliberately: `A2aTransportRefusal` crosses into the conversation layer, the delivery-state entries and the UI, and a fifth member is a change three surfaces have to agree on for a case that means, accurately, that this instance did not reach the peer. `classifyA2aCallFailure` gained an explicit arm for it, because a guard refusal is the strongest never-arrived there is and falling through to `uncertain` would leave this instance reconciling for ever against a task on a peer it never called.

## Proxy composition

`resolveProxyFetchFromEnv()` is gone from this path and must not come back: it hands undici a proxy dispatcher that REPLACES the guard's pinned one, so the address checks would run and something else would make the connection. The guard's own `trusted_env_proxy` mode is used when and only when a proxy is configured. With no proxy the destination is checked and the connection is pinned to the addresses that were checked; with a proxy the destination is still checked, both the literal and this instance's own resolution, but the socket is the proxy's, so the pin is not in force and the operator's proxy is trusted to resolve honestly. Either way the policy is the same policy.

## Current retrieval

- an internal note
