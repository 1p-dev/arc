# Signed requests

This page explains how Player One signs outbound HTTP requests with its own instance identity, for services the operator has approved. On screen it is the Signed connections section at the bottom of Admin > Communications > MCP (`/admin/mcp`). The first service is Meme's creator API.

A service that accepts a signature needs no shared secret: the operator links the instance's public key to an account on the service once, and every request the instance signs afterwards proves it comes from that instance. The key is the instance's Ed25519 identity, the same one A2A uses (`runtime/src/a2a/identity.ts`). The private key never leaves the runtime: agents, tools, logs and the UI never see it.

## Destinations

A destination is a service the operator approved. It lives in the config under `signedRequests.destinations.<id>`:

| Field | Meaning |
| --- | --- |
| `origin` | `https://host[:port]`, lowercase, with no path. Every request must be at exactly this origin, scheme and port included. |
| `pathPrefixes` | The paths a request may reach, each `/` or plain segments closed by `/`, such as `/owner/` and `/v1/`. |
| `profile` | The signature profile, a wire contract with the service. Today only `meme-owner-v1`. |
| `label` | The operator's name for it. |
| `enabled` | Nothing is signed for a destination that is not enabled. |

An agent can only cause a signed request to an enabled destination, at its origin, under one of its prefixes. Everything else is refused with a reason (`unknown_destination`, `destination_disabled`, `wrong_origin`, `path_not_allowed`, `invalid_request`, `identity_unavailable`, `destination_not_reachable`) and nothing is signed. A request path is judged after the URL parser has normalised it, and it must then be plain: letters, digits and `-._~!$&'()*+,=:@/`, with no empty segment. Any `%` escape is refused (escaped slashes and dots, double encodings, `%u` escapes, and non-ASCII characters such as fullwidth dots, which arrive percent-encoded), and so is `;`, which some servers read as a path parameter (`..;/`). Those are the spellings a server, or a proxy in front of it, could decode into a path outside the prefix. The rules are `runtime/src/signed-requests/destination-rules.ts` and `destinations.ts`.

Destinations are re-read from the live config on every request, so disabling one stops the next request of a running MCP session, not only the next session. Saving a destination, or an MCP server, needs no gateway restart.

### Adding a destination

The operator adds one in Admin > Communications > MCP > Signed connections: Add, then fill in the form, or press Meme to fill it for Meme's creator API. The same section shows the instance's key id and public key, with copy buttons, and lets the operator switch a destination off, edit it, or remove it. Behind it are three gateway methods: `signedRequests.status` (read scope), and `signedRequests.destination.set` and `signedRequests.destination.remove` (admin scope, and answered only from a person's own page). Each write takes the config lock, is validated against the config schema, and is logged with the caller, as `config.patch` writes are.

An operator with access to the config file can write the same thing by hand:

```json
{
  "signedRequests": {
    "destinations": {
      "meme": {
        "origin": "https://us.meme.1p.dev",
        "pathPrefixes": ["/owner/", "/v1/"],
        "profile": "meme-owner-v1",
        "label": "Meme",
        "enabled": true
      }
    }
  }
}
```

Agents cannot. An agent's config write through `site_admin` or the config RPCs that adds, changes or removes a destination, or an MCP server bound to one, is refused and writes nothing (`runtime/src/signed-requests/agent-write-guard.ts`). The section is the operator's in the same way a channel's exec-approval settings are.

## Connecting Meme's creator MCP

A remote MCP server with `auth: "instance-signature"` is bound to a destination, and every request to it is signed for that destination: the handshake, the tool list and every tool call. The agent sees only the server's tools; there is no key, no header and nothing to configure on its side.

In the Signed connections form this is the MCP server path field, `/owner/mcp` for Meme. It writes:

```json
{
  "mcp": {
    "servers": {
      "meme": {
        "url": "https://us.meme.1p.dev/owner/mcp",
        "auth": "instance-signature",
        "destination": "meme"
      }
    }
  }
}
```

The server's URL must be under one of the destination's prefixes, or every request to it is refused. Remote MCP servers are reached over Streamable HTTP (`runtime/src/agents/mcp-remote.ts`, `pi-bundle-mcp-tools.ts`); a remote server without `auth` is called unsigned. Signed or not, every remote server goes through the outbound guard (`runtime/src/agents/mcp-remote-fetch.ts`): its own origin pinned, public addresses only, no redirects, a minute and four megabytes per exchange. A server on this machine or its local network is therefore not reachable as a remote MCP server. A server entry holds no credentials: `headers`, and a URL with a user name or password, are refused, as a stdio server's credential environment variables are.

Only the operator's own `mcp.servers` may sign: a bundle plugin's server that asks for `instance-signature` is dropped with a warning. A signed server's tools are loaded only for a turn whose sender is the owner, as `signed_request` is owner-only; a channel contact, a peer or a harness without Owner gets none. Otherwise a bound server is loaded like every MCP server: for each agent run that is not sandboxed. Its tools are found by search and attached when the agent loads them, like any other tool, and a non-owner's load of one is refused as owner-only; with `resident: true` they ride every turn instead, added after the per-turn tool policy. Only the server's own fields are read, never inherited ones.

A remote server's session is kept across runs, of any agent, so only the first run pays the handshake (`runtime/src/agents/mcp-remote-sessions.ts`). It is keyed on the server's config entry and, for a signed server, its destination's entry, so changing either connects afresh, and a server whose destination was disabled is refused at that fresh connect and offers no tools. A kept session closes ten minutes after the last run using it ended, is replaced at the first run after it turns an hour old, and is dropped after a tool call on it fails; one a run still holds is never closed under it. A server that failed to connect is not tried again for a minute. Keeping the session changes nothing about the checks: every request on it is still signed and checked against the live config one by one, so disabling a destination stops the next call of a run already holding it. A stdio server is still started and stopped with each run.

Meme's creator MCP is stateless: every request is a POST, the SDK's one GET to open an event stream is answered 405, and there is no session to close.

A server's prompts (MCP `prompts/list`), its written guidance for a task with its tools, reach the agent too (`runtime/src/agents/mcp-prompts.ts`). They are listed when the server connects and kept with its session, and one `server_prompt` tool names every prompt of every server loaded for the run; the agent reads one with it, and the text is fetched from the server on each read (`prompts/get`, signed like everything else). Meme offers `create_meme`, `improve_meme` and `publish_meme`. The tool reaches exactly the runs its server's tools reach, so a signed server's prompts are the owner's too. This applies to every MCP server, stdio included, not only signed ones. The passthrough agent gets no MCP server at all: it hands the raw model to a caller that brings its own tools.

## The `signed_request` tool

For routes an MCP server does not cover, such as Meme's owner API under `/v1/` (versions, commit, activate), the main agent has `signed_request` (`runtime/src/agents/tools/signed-request.ts`). It is owner-only. `list` shows the destinations and the instance's key id; `send` takes a destination id, a method, a path (never a URL), optional headers and an optional body, and returns the status, the content type and the body as text, cut at 100,000 characters. Signing happens inside the runtime; any `Signature`, `Signature-Input`, `Content-Digest`, `Authorization` or `Cookie` header the agent passes is dropped. Meme's presigned upload URL is not on Meme's origin and is not signed: an agent uploads the package there with an ordinary request.

## The Meme profile

`meme-owner-v1` (`runtime/src/signed-requests/profiles.ts`) is Player One's A2A profile with its own label and tag, so a signature can never cross between the two protocols.

| Part | Value |
| --- | --- |
| Standard | RFC 9421 HTTP Message Signatures, with an RFC 9530 `Content-Digest`, via `http-message-signatures@1.0.6` |
| Signature label | `meme` (A2A uses `a2a`) |
| `tag` | `meme-owner-v1` (A2A uses `easy-a2a-v1`) |
| `alg` | `ed25519` |
| Covered components, in order | `@method`, `@scheme`, `@authority`, `@path`, `@query`, `content-type`, `content-digest` |
| Parameters, in order | `created`, `expires`, `keyid`, `alg`, `nonce`, `tag` |
| `expires` | `created` + 600 seconds. Meme allows 300 seconds of clock skew, applied the way the library applies it (see `A2A_SIGNATURE_TTL_SECONDS` in `runtime/src/a2a/request-auth.ts`). |
| `nonce` | 16 random bytes, base64url, new on every request |
| `keyid` | Lowercase hex SHA-256 of the raw 32-byte Ed25519 public key |
| `Content-Digest` | `sha-256=:<base64>:` of the exact body bytes, on every request |
| `Content-Type` | Sent on every request, GETs included (`application/json` unless the caller set one), so the covered components never change |

Both profiles run through one signing engine, `runtime/src/infra/http-message-signatures.ts`. A destination can only name a profile in `SIGNED_REQUEST_PROFILES`, and the A2A profile is not in it, so an agent-caused request never carries the A2A tag.

The interop vectors are `runtime/src/signed-requests/meme-owner-v1.vectors.json`: a key pair from the RFC 8032 test 1 seed, three fixed requests (a GET without a query, a POST with one, an MCP initialize POST), a fixed `created` and nonce, and the expected `Content-Digest`, `Signature-Input` and `Signature`. `meme-owner-v1.vectors.test.ts` reproduces them byte for byte and also verifies each signature over a signature base written out by hand, without the library. Any `meme-owner-v1*.vectors.json` file Meme publishes in the same shape, dropped beside it, is checked the same way.

## What Meme needs from the operator

Two values, both public, both shown in the Signed connections section with copy buttons:

- the instance's public key: the raw 32-byte Ed25519 key, base64url;
- its key id: the lowercase hex SHA-256 of that raw key, which is the `keyid` every signature carries.

Meme links them to the operator's account (`meme-admin instance link`). Until it has, Meme answers every signed request with one generic 401.

## Rotation

Signed requests load the identity on every request, so after a rotation the next request is signed with the new key. Player One's rotation (`rotateA2aInstanceIdentity`) writes a fresh key pair and produces no statement signed by the old key, so there is nothing to hand Meme: the operator links the new public key and key id on Meme. There is no rotation control in the UI today, and a rotation also ends every A2A pairing, which is bound to the old key.

## Logging

Every signed request logs one line under `[signed-requests]`: `evt=signed-request` with the destination id, what caused it (`via=mcp` or `via=tool`), the method, the path without its query, the status and the milliseconds to the response's headers. A refusal logs `evt=signed-request-refused` with its reason. Neither ever carries the signature, the query, the body or the response.

## Limits

- The key is readable by anything that runs as the runtime's user. Under the single-user model an unsandboxed agent's `exec` runs as that user, so such an agent could read the identity file; the house position is that an agent that can run shell as the operator is the operator. Sandboxed agents load no MCP servers, and `signed_request` is in the main agent's tool group only.
- A bound server's handshake is about four sequential signed requests, about 2 s from mai to Meme. The first run after the gateway starts, after the session went idle or turned an hour old, or after the config entry changed pays it; other runs reuse the kept session.
- Agents may add their own MCP servers (only signed ones are the operator's), by the operator's decision of 2026-11-01. An unsandboxed agent can already read the filesystem and run commands as the runtime user, so a server it adds gives it nothing new. The one difference is that a stdio server's command does not wait for exec approval when the operator has switched approval on.
