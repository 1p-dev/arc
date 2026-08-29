# Email Channel — Integration Testing

The pure modules are covered end-to-end by 139 unit tests with fakes. This
document is the manual recipe for validating against a **live IMAP + SMTP
stack** before flipping the channel on in production. Automated live
integration is step 7 of the SPEC build order; the harness below is the
first half of that.

## Test stack

Use **Greenmail** — it speaks both IMAP and SMTP, single container, no
Gmail-token juggling. MailHog is SMTP-only so it does not cover the inbound
path.

```bash
docker run -d \
  --name greenmail \
  -p 3025:3025 \   # SMTP
  -p 3143:3143 \   # IMAP
  -e GREENMAIL_OPTS="-Dgreenmail.setup.test.all -Dgreenmail.users=support:support@example.com:pw" \
  greenmail/standalone:2.1.2
```

This creates one mailbox `support@example.com` with password `pw`, listening
on ports 3025 (SMTP) and 3143 (IMAP). TLS disabled for local testing.

## Live-integration env

```bash
export EMAIL_INTEGRATION=1
export EMAIL_INT_IMAP_HOST=localhost
export EMAIL_INT_IMAP_PORT=3143
export EMAIL_INT_SMTP_HOST=localhost
export EMAIL_INT_SMTP_PORT=3025
export EMAIL_INT_USER=support
export EMAIL_INT_PASS=pw
```

Config to feed `EmailChannelRuntime`:

```ts
const config: EmailChannelConfig = {
  accounts: {
    support: {
      address: "support@example.com",
      displayName: "Support (local test)",
      inbound: {
        mode: "imap",
        imap: {
          host: process.env.EMAIL_INT_IMAP_HOST!,
          port: Number(process.env.EMAIL_INT_IMAP_PORT),
          secure: false,
          user: process.env.EMAIL_INT_USER!,
          pass: { type: "env", name: "EMAIL_INT_PASS" },
          pollIntervalMs: 5000,
          useIdle: true,
          folder: "INBOX",
          processExisting: true,
        },
      },
      outbound: {
        smtp: {
          host: process.env.EMAIL_INT_SMTP_HOST!,
          port: Number(process.env.EMAIL_INT_SMTP_PORT),
          secure: false,
          user: process.env.EMAIL_INT_USER!,
          pass: { type: "env", name: "EMAIL_INT_PASS" },
        },
        replyToMode: "thread",
        from: "Support <support@example.com>",
      },
      // …filters, bounce, etc as per SPEC.
    },
  },
};
```

## Manual test recipe

1. **SMTP probe** — boot a runtime, call `transport.probe()`. Expect no
   error and a 220 banner in greenmail's logs.
2. **Outbound** — call `rt.send("support", { sessionKey: "int-1", to:
   [{ address: "support@example.com" }], subject: "Hello", body: "first" })`.
   Check greenmail's `/api/service/readinessProbe` and list mailboxes to see
   the message arrive.
3. **Inbound** — send a second message to `support@example.com` via
   greenmail's SMTP. Within ~1s the monitor should drain it, normalise,
   filter, and invoke the dispatch callback with `sessionKey:
   agent:main:email:dm:<from-addr>`.
4. **Threading** — reply to the first message using the same `sessionKey:
   "int-1"`. Inspect the second send in greenmail: `In-Reply-To` must
   reference the first outbound Message-ID and `References` must carry
   the chain.
5. **Bounce** — send a message from `mailer-daemon@relay.example.com` with
   an NDR body. Assert the dispatch callback is NEVER called and the
   `OperatorAlertEmitter` receives one `kind: "bounce"` alert.

## Automating

When this harness is promoted to step 7 proper:
- Colocate a `test/integration/` directory under the extension (`easyclaw/extensions/email`).
- Gate with `describe.skipIf(!process.env.EMAIL_INTEGRATION)`.
- Keep the docker-compose snippet in this doc as canonical; don't fork
  container config into each test file.
- Drive assertions via the same `EmailChannelRuntime` surface used in
  `test/host-wiring.test.ts` — same dispatch callback, same alert
  emitter, same outbound API. No new seams should be needed.
