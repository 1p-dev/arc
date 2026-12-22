# A strict connect schema signed Sidekick out of a good pairing (2026-09-11)

**Incident.** The operator's PC, running Sidekick v0.2.0-alpha.12, stopped appearing on dev-host and
stayed away for hours. alpha.12 is the first build whose connect frame carries the new optional
`client.hardware` field (runtime half in 2a95f9e32). At 19:10 CEST dev-host's
gateway was still on a build whose connect schema closed the `client` object
(`additionalProperties: false` in `runtime/src/gateway/protocol/schema/frames.ts`), so it answered
the handshake with `{ok:false, error:{code:"INVALID_REQUEST", message:"invalid connect params: at
/client: unexpected property 'hardware'"}}` and closed the socket. The wording is
`formatValidationErrors` in `runtime/src/gateway/protocol/index.ts`, reached from
`server/ws-connection/message-handler.ts` around line 320; it names the offending property, which is
the only reason the companion can now recover by itself.

**Evidence.** Two connections from the PC at 19:10:44, both logged `closed before connect ... code=1005`
(`runtime/src/gateway/server/ws-connection.ts`), and nothing from that machine afterwards. `node.list`
showed the device `connected:false`. The gateway was redeployed with the open schema at 19:22 and ran
for hours without the PC coming back. The Sidekick process on the PC held no sockets at all: it was not
retrying, it had stopped.

**The chain.** The companion's connect-refusal handler had no branch for
a refused frame. The refusal arrived while the device token was presented, so it read as a token the
gateway had stopped accepting: it cleared the device token, took its one-shot `fallback_retry_used`
retry with the next credential, was refused again for the same reason, and with nothing left to
present ended at `End::SignedOut`, which parks the driver until the process stops. That is why the
redeploy could not rescue it and why the PC has lost its pairing: a schema mismatch was spent as a
credential failure, and the credential it spent was the pairing.

**Fix, Sidekick side.** The driver now tells a refused frame from a refused
credential; both arrive as `INVALID_REQUEST`, so the message is the only thing that can. `invalid
connect params: ...` and `protocol mismatch` mean an instance older than the build, so the device
token stays, the computer is never signed out, and the wait sits on the ceiling curve (7s) so an
instance upgrade is picked up without a restart, with the gateway's own words on the `Reconnecting`
state both shells already render. `unauthorized: ...` is untouched and still drops a rejected token.
When the refusal names a descriptive field the driver added after that instance froze its schema
(`hardware` is the whole list today), the driver
leaves it out for the rest of the session and reconnects at once, so a newer Sidekick still connects and
simply does not say what machine it is. Only fields the v3 device-auth signature leaves alone may be
dropped: `platform` and `deviceFamily` are signed, and dropping one would turn a frame nobody can read
into a proof nobody can verify.

**Standing recommendation, runtime side.** The gateway's connect `client` schema should tolerate
unknown properties, so an instance can never refuse a companion over a field it has not learnt. The
companion evolves faster than the instances it connects to, and a descriptive extra is not a reason to
turn a paired computer away. That change landed the same day in 0b910d6b4: `client` is now
`additionalProperties: true` and the frame's other objects stay closed, which is the right shape. It
does not retire the Sidekick fix, because every instance on 0.3.225 or earlier is still strict and will be
for as long as it runs, and the next descriptive field will meet those instances too. The two halves
are independent on purpose: the gateway stops refusing, and the companion stops reading a refusal as a
lost pairing.

**Cost on an affected machine.** A device token cleared this way is gone; the instance still lists the
device but the computer can no longer present anything for it, and no new build of the companion can
conjure the token back. Re-pairing is the only way home, and it is the ordinary sign in: the tray menu
or the curtain's "Sign in again" opens the Connection page, signing in through the browser pairs this
computer and banks a fresh device token. Nothing needs deleting on the instance first. The signing
keypair survives a sign out, so the machine comes
back as the same device id rather than as a second row on the Devices page.
