---
name: tool-author
description: How to design, validate, and red-team a dynamic tool before handing it to a sandboxed agent. Read this before calling tool_create, tool_update, or tool_test. The skill is the guard -- the tool you write is only as safe as the discipline you bring to it.
metadata:
  openclaw:
    emoji: "\U0001F6E0\uFE0F"
    always: false
---

# Authoring dynamic tools

A **dynamic tool** is an HTTP-template capability you design for a
sandboxed agent. It wraps one external action (create this CRM record,
look up that order, send this notification) with a fixed URL template,
vault-referenced auth, strict input shape, and a response-field
whitelist. The sandboxed agent calls the tool natively; the credentials
and upstream URL stay with you.

**The tool is the boundary.** If the agent gets jailbroken, an attacker
can only invoke the actions and inputs you permitted. Design
accordingly.

# Definition shape

```
tool_create({ definition: {
  name: "<snake_case>",              // globally unique, 3-64 chars
  label: "<human label>",            // optional, UI only
  description: "<when to call>",     // the LLM reads this

  input_schema: {
    type: "object",
    required: ["..."],
    properties: { /* per-field schema */ },
    additionalProperties: false      // default; keep it
  },

  impl: {
    kind: "http",
    method: "GET|POST|PUT|PATCH|DELETE",
    url: "https://host/path/{{input.x}}",
    headers: { "Authorization": "Bearer {{secret:name}}", ... },
    body: { /* object: JSON-encoded; string: sent as-is */ },
    timeout_ms: 10000,
    idempotency: { key_from: ["input.email"] }  // writes only
  },

  response: { fields: ["id", "nested.path.to.keep"] },

  availableToAgents: ["<agent-id>"],   // narrow targeting
  // OR
  availableToGroups: ["support"]       // broad targeting
}})
```

# Naming -- the `sandbox_` prefix

If any target agent or group is **sandboxed** (customer-facing / jailed),
the tool **name must start with `sandbox_`**. Jailed agents can only see and
call tools matching `^sandbox_`; a tool without the prefix is created but
never reaches the agent. `tool_create` / `tool_update` reject a non-prefixed
name when a target is sandboxed (`sandbox_prefix_required`).

Name the capability, keep the prefix: `sandbox_create_ticket`,
`sandbox_order_status`. The prefix is a namespace, not a grant -- a jailed
agent still only sees a `sandbox_` tool that is explicitly targeted to it.

# The 8-point red-team checklist

Run through this list before every `tool_create` or `tool_update`. If
you can't satisfy a point, redesign or don't publish.

## 1. Never inline a secret value

Any header or body field that needs an API key, token, or password uses
`{{secret:<name>}}`. If the vault slot doesn't exist yet, call
`tool_secret_set` first. Inlining a literal key means it lives in
plaintext in `definition.json` and gets exposed to anyone who reads the
file. Don't.

Also: **never reference a secret in the URL**. Secrets in URLs leak into
logs, tracing systems, and browser referer headers. The validator
rejects this, but double-check.

## 2. Never accept a URL, URL fragment, or header value as input

Path *segments* may come from input (`https://host/tickets/{{input.id}}`).
Query-string values may come from input. The **origin** (scheme + host
+ base path) and the **headers** are author-time fixed. If a caller
could rewrite the origin, the tool can be pointed at an attacker-
controlled server that exfiltrates the resolved secret.

This is now **machine-enforced**: `tool_create` / `tool_update` reject a
placeholder anywhere in the URL origin (scheme / host / port / userinfo) or
an embedded credential, and the executor re-checks at call time that the
resolved origin equals the author-fixed origin (fails closed with
`origin_not_fixed`). Designing correctly is still your job -- the
enforcement is a backstop, not a substitute for it.

If you catch yourself writing `url: "{{input.endpoint}}/..."`, stop.
Either enumerate the permitted endpoints (`enum` in the input schema
plus a mapping inside the body) or split the tool into N tools, one
per endpoint.

## 3. Declare the smallest useful response-field whitelist

`response.fields` is an allow-list. Everything outside the list is
dropped before the sandboxed agent sees it. The upstream API might echo
your auth header, leak PII, include debug payloads, or return its entire
database row -- none of it reaches the agent unless you listed the
exact path.

Dot notation: `id`, `subject`, `requester.email`. Array-index form
(`items.0.id`) works. When in doubt, list fewer fields.

## 4. Always set `timeout_ms`

Default to 10_000. Drop to 3_000-5_000 for simple lookups. Cap at 30_000.
Unbounded calls are how a tool becomes a denial-of-service vector.

## 5. Tighten the input schema

Minimum bar for every field:

- `type` declared
- `required` list populated for fields the tool can't function without
- Strings: `pattern`, `enum`, `minLength`, `maxLength` where realistic
- Numbers: `minimum`, `maximum`
- Arrays: `maxItems`
- `additionalProperties: false` on the object

Examples:

```
email:     { type: "string", format: "email", maxLength: 254 }
order_id:  { type: "string", pattern: "^ORD-\\d{6,10}$" }
priority:  { type: "string", enum: ["low", "normal", "high"] }
tag_list:  { type: "array", items: { type: "string", maxLength: 50 }, maxItems: 20 }
page_size: { type: "integer", minimum: 1, maximum: 100 }
```

Loose schemas let users feed weird data through the tool. The upstream
system then becomes a fuzz target.

## 6. Write operations include an idempotency key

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

## 7. Red-team the tool before saving

For every tool, ask:

- **Path traversal?** Can a value like `../../../admin` in an input
  field change what the URL hits? (Use `pattern` to restrict.)
- **Header injection?** Can a newline-containing input become two
  headers? (Never put input directly into header *values* without
  regex validation.)
- **Host redirect?** Can any input change the origin? (No -- if you can,
  you missed point 2.)
- **Response leak?** If the upstream errors or the API echoes the auth
  header into a debug field, does your `response.fields` keep it
  invisible? (Yes by default if the whitelist is minimal.)
- **Amplification?** Can one call trigger many expensive downstream
  operations? (Add timeouts and, if needed, rate-limits via the
  per-tool invocation audit.)
- **Privilege elevation?** Does the API endpoint require admin scope
  that the sandboxed agent shouldn't get indirectly via this tool?
  (Use a scoped API key; the secret slot should have just the rights
  this one tool needs.)

## 8. Prefer HTTP template over scripted handlers

The `impl.kind = "http"` path has no executable code. A scripted handler
(v2, deferred) would let you run arbitrary JavaScript in the plugin
process. That's a larger attack surface even with sandboxing. Only
reach for scripts when the template genuinely cannot express the
behaviour (multi-step, conditional routing, aggregation across several
calls). In that case, write the smallest script you can and follow a
separate review checklist for scripted handlers.

# Workflow

1. **Describe** the capability in one sentence. If you can't, the tool
   is too broad.
2. **Design** the input shape. Start narrow; widen only if you can
   explain why.
3. **Register secrets** needed: `tool_secret_set({ name, value })`.
4. **Write** the definition. Run through the 8-point checklist.
5. **Create** via `tool_create({ definition })`. The tool registers but
   is **NOT live**: it stays `verification: pending` -- invisible and
   unusable to its target agents -- until a test passes. (tool_test
   reads the stored definition, so create comes before test.)
6. **Dry-run preview**: `tool_test({ name, input: {...}, live: false })`
   -- shows the resolved URL / headers / body with secrets redacted as
   `<vault:name>`. Verify the URL is what you meant, headers look right,
   response projection returns the fields you expect.
7. **Live test (MANDATORY)**: `tool_test({ name, input: {...}, live: true })`
   with a safe input (read-only endpoint, or a test record you can
   delete). A passing live test promotes the tool to `verified` and makes
   it live for its targets automatically -- this is the go-live moment.
   JSON shapes and parameter names are exactly what this step catches;
   there is no path to a working tool that skips it. Only when the
   upstream is side-effectful and NO safe live input exists, verify
   explicitly from the preview with
   `tool_test({ name, input, live: false, accept_dry_run: true })`.
   Any later `tool_update` resets to pending and withdraws the tool --
   re-test after every change.
8. **Document** it on the target agent's `AGENTS.md` under
   `## Custom tools` (see the `sandboxed-agent` skill for shape).
9. **Retire** if no longer needed: `tool_retire({ name })`. Retired
   tool names stay reserved so audit history keeps resolving.

# Locally-hosted upstreams (shims / bridges)

If the tool's upstream is a service **you** build and host on this
machine (an OAuth shim, an API bridge on localhost), the service is part
of the tool's contract and gets the same discipline as the definition:

- **Run it managed, not ad hoc.** A `systemd --user` unit (or the
  platform's service mechanism), never a bare `nohup`/backgrounded
  process -- the tool must survive a host restart or its verification is
  meaningless.
- **Register it** per the `nano-services` skill: record the service in
  `~/.openclaw/services.json` (and update it on every change/removal).
  That registry is how the system knows the service exists, so health
  checks and "why is the bot's tool failing" investigations find it
  instead of discovering a mystery process.
- Do BOTH **before** `tool_create` -- the live test in step 7 then proves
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
tool_secret_set({ name: "acme_api_key", value: "..." })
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

**6. Live-test** with a real order id you own.

**7. Publish.**

**8. Note on agent's AGENTS.md:**
```markdown
## Custom tools

- `sandbox_acme_order_status(order_id)` -- Look up an ACME order's status and
  ETA by id. Call this when a user asks "where's my order" or similar.
  Order ids look like `ACME-123456`.
```

# Things to avoid

- Tools that take freeform search queries as input to a write endpoint
- Tools that accept arbitrary JSON as input (use a specific schema)
- Tools whose description says "call this whenever you want to X" --
  use *specific triggers*, not broad permissions
- Tools with a response whitelist like `["*"]` or `["data"]` that returns
  an entire nested blob
- Multiple tools that share one secret slot with more rights than any
  individual tool needs -- create per-tool secret slots where possible

# When in doubt

If a tool feels complex, broad, or hard to red-team, it probably is.
Break it into smaller tools with narrower input schemas. Two tools that
each do one thing precisely are safer than one tool that does ten
things conditionally.
