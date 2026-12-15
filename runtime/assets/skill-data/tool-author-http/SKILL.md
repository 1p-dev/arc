---
name: tool-author-http
parent: tool-author
tier: deferred
description: The HTTP kind of dynamic tool -- fixed URL template, vault-referenced auth, origin pinning, idempotency. Load from tool-author when the capability is a genuinely external API. Holds the HTTP definition shape, the HTTP red-team checklist, the localhost-shim discipline, and a worked example.
metadata:
  player-one:
    emoji: "\U0001F310"
    always: false
---

# HTTP dynamic tools

For capabilities that are **genuinely external**: a third-party REST
API the platform has no tool for. If the capability already exists as a
platform tool, stop -- use the `alias` kind (`tool-author-alias`)
instead of building an HTTP wrapper around what you already have.

# Impl shape

```
impl: {
  kind: "http",
  method: "GET|POST|PUT|PATCH|DELETE",
  url: "https://host/path/{{input.x}}",
  headers: { "Authorization": "Bearer {{secret:name}}", ... },
  body: { /* object: JSON-encoded; string: sent as-is */ },
  timeout_ms: 10000,
  idempotency: { key_from: ["input.email"] }  // writes only
}
```

# HTTP red-team checklist

## 1. Never inline a secret value

Any header or body field that needs an API key, token, or password uses `{{secret:<name>}}`. If the vault slot doesn't exist yet, show a `form` card with a `secret` field with `persist`, then pass the answer's native vault reference to `tool_secret_set`. Inlining a literal key means it lives in plaintext in `definition.json` and gets exposed to anyone who reads the file. Don't.

Also: **never reference a secret in the URL**. Secrets in URLs leak into
logs, tracing systems, and browser referer headers. The validator
rejects this, but double-check.

Per-tool slots: multiple tools sharing one secret slot with more rights
than any individual tool needs is a privilege leak -- create per-tool
secret slots where possible.

## 2. Never accept a URL, URL fragment, or header value as input

Path *segments* may come from input (`https://host/tickets/{{input.id}}`).
Query-string values may come from input. The **origin** (scheme + host
+ base path) and the **headers** are author-time fixed. If a caller
could rewrite the origin, the tool can be pointed at an attacker-
controlled server that exfiltrates the resolved secret.

This is **machine-enforced**: `tool_create` / `tool_update` reject a
placeholder anywhere in the URL origin (scheme / host / port / userinfo) or
an embedded credential, and the executor re-checks at call time that the
resolved origin equals the author-fixed origin (fails closed with
`origin_not_fixed`). Designing correctly is still your job -- the
enforcement is a backstop, not a substitute for it.

If you catch yourself writing `url: "{{input.endpoint}}/..."`, stop.
Either enumerate the permitted endpoints (`enum` in the input schema
plus a mapping inside the body) or split the tool into N tools, one
per endpoint.

## 3. Always set `timeout_ms`

Default to 10_000. Drop to 3_000-5_000 for simple lookups. Cap at 30_000.
Unbounded calls are how a tool becomes a denial-of-service vector.

## 4. Write operations include an idempotency key

For POST / PUT / PATCH / DELETE, include:

```
idempotency: { key_from: ["input.email"], header_name: "Idempotency-Key" }
```

If the upstream supports a different header name, specify it. If the
upstream doesn't support idempotency, pick a field combination that
makes the request naturally idempotent (e.g. a user-supplied reference
the user can verify wasn't already used).

Retries happen -- at the HTTP level, at the LLM level, at the channel
level. An idempotent write is safe to retry.

## 5. HTTP-specific attacks

- **Path traversal?** Can a value like `../../../admin` in an input
  field change what the URL hits? (Use `pattern` to restrict.)
- **Header injection?** Can a newline-containing input become two
  headers? (Never put input directly into header *values* without
  regex validation.)
- **Host redirect?** Can any input change the origin? (No -- if you can,
  you missed point 2.)

# Locally-hosted upstreams (shims / bridges)

Dynamic HTTP tools block loopback, link-local and private or LAN hosts
by default, including DNS names that resolve to them. For an intentional
local or private-network upstream, set `impl.allowPrivateNetwork: true`.
Only the owner can set it, and it covers only the authored scheme, host
and port. When the host is a DNS name, its DNS answers are not checked,
by design.

First ask: does this shim exist only to re-expose a platform capability
over localhost? Then it should not exist -- use an alias tool. A real
shim (genuine protocol translation the platform cannot do) is part of
the tool's contract and gets the same discipline as the definition:

- **Run it managed, not ad hoc.** A `systemd --user` unit (or the
  platform's service mechanism), never a bare `nohup`/backgrounded
  process -- the tool must survive a host restart or its verification is
  meaningless.
- **Register it** per the `nano-services` skill: record the service in
  `services.json` at the root of the State directory shown in your
  system prompt (and update it on every change/removal).
  That registry is how the system knows the service exists, so health
  checks and "why is the bot's tool failing" investigations find it
  instead of discovering a mystery process.
- Do BOTH **before** `tool_create` -- the mandatory live test then proves
  the whole chain (service up + request shape + response projection), not
  just a lucky process that happened to be running.

# Example walkthrough

**Requirement:** ACME Support agent needs to look up order status by
order id.

**1. Describe:** *"Return status and ETA for one ACME order, given its
id."*

**2. Input:** `{ order_id: string(pattern: /^ACME-\d{6}$/) }` -- one
required field, strictly formatted.

**3. Secret:**
```
ui_show({ title: "ACME API key", finalActions: ["submit"], components: [
  { id: "root", component: "FormFlow", children: ["key"], action: { event: { name: "submit" } } },
  { id: "key", component: "VaultField", label: "ACME API key", required: true, disablePasswordManager: true,
    persist: { name: "acme-api-key", kind: "api-key", default: true }, value: { path: "/__vault/acme_api_key" } }
] })

tool_secret_set({
  name: "acme_api_key",
  ref: { source: "vault", provider: "player-one", id: "<returned item id>" }
})
```

**4. Definition:**
```
tool_create({ definition: {
  name: "sandbox_acme_order_status",
  description: "Look up an ACME order's status and ETA by order id. Call this whenever the user asks about a specific order.",
  input_schema: {
    type: "object",
    required: ["order_id"],
    additionalProperties: false,
    properties: {
      order_id: { type: "string", pattern: "^ACME-\\d{6}$", maxLength: 12 }
    }
  },
  impl: {
    kind: "http",
    method: "GET",
    url: "https://api.acme.com/v1/orders/{{input.order_id}}",
    headers: { "Authorization": "Bearer {{secret:acme_api_key}}" },
    timeout_ms: 5000
  },
  response: {
    fields: ["id", "status", "eta", "tracking.carrier", "tracking.number"]
  },
  availableToAgents: ["support-acme"]
}})
```

**5. Dry-run:** Confirm the URL resolves correctly and secrets show as
`<vault:acme_api_key>` in the header preview.

**6. Live-test** with a real order id you own -- this promotes the tool
to verified and makes it live.

**7. Document on the agent's AGENTS.md:**
```markdown
## Custom tools

- `sandbox_acme_order_status(order_id)` -- Look up an ACME order's status and
  ETA by id. Call this when a user asks "where's my order" or similar.
  Order ids look like `ACME-123456`.
```

# HTTP things to avoid

- Tools that take freeform search queries as input to a write endpoint
- Tools that accept arbitrary JSON as input (use a specific schema)
- Tools with a response whitelist like `["*"]` or `["data"]` that returns
  an entire nested blob
