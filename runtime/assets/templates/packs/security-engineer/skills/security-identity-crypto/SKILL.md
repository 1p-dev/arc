---
name: security-identity-crypto
parent: security-core
description: "Hard-won identity & crypto traps: JWT/OAuth/OIDC validation, session/token rotation, password & MFA storage, secrets/key lifecycle, and the crypto-misuse one-liners that cause silent total breaks."
metadata: {"player-one": {"emoji": "🔑", "always": false}}
disable-model-invocation: true
---

# Identity & cryptography traps

security-core owns the trust boundary and per-request authz gate. This is the layer below: where a single wrong default silently voids the whole control.

## Tokens — JWT/OAuth/OIDC
- **Algorithm confusion is the headline JWT break, not `alg:none`.** Never call an algorithm-agnostic `verify(token, key)` — pin the expected alg(s) explicitly. If a server holds an RS256 *public* key and the verifier honors the header `alg`, an attacker flips it to HS256 and signs with that public key as the HMAC secret. Public keys are not secret, so the forgery is trivial; the public key can even be reconstructed from two captured tokens. Also reject `alg:none` and require key/format byte-equality (PEM newlines matter).
- **Validate every claim — each gap is a vector:** `iss`, `aud` (must match *your* resource, not just "present"), `exp`, `nbf`. Audience-restrict access tokens to one resource server; an unrestricted token replays anywhere it's accepted.
- **OAuth 2.1 / RFC 9700 reality:** PKCE `S256` is now required for *all* clients incl. confidential (not just SPAs/mobile). Redirect URIs need **exact string match** — no wildcards/prefix (`attacker.example/.you.example` walks past naive matchers). Implicit grant and ROPC are dead. Never put tokens in query strings.
- **Multi-IdP → mix-up attack:** validate the `iss` returned in the authorization response (RFC 9207) before redeeming the code. Distinct redirect URIs alone do *not* fix it.

## Sessions & refresh tokens
- **Rotate the session ID on every privilege change** (login, role elevation, MFA step-up) — a fixed ID across a login boundary = session fixation.
- **Refresh tokens: single-use rotation + reuse detection.** Tag tokens with a family ID; a replay of an already-rotated token means theft → revoke the whole family, not just that token. Public-client refresh tokens MUST be rotated or sender-constrained (DPoP/mTLS). A short access-token TTL (~15 min) is worthless if the refresh path has no reuse detection.

## Passwords & MFA storage
- **Argon2id default:** ≥19 MiB memory, t=2, p=1 (OWASP floor); aim ~64 MiB if the box absorbs it. bcrypt only for legacy — cost ≥12, and it **silently truncates at 72 bytes**: pre-hash with SHA-256 (then base64) before bcrypt, or long passwords collide.
- **"Phishing-resistant MFA" is a property of the whole chain, not the strongest factor.** TOTP/push/SMS have no domain binding; if a passkey login still has an SMS or security-question recovery path, the account is still phishable — attackers just walk to the fallback. MFA-fatigue/push-bombing and AiTM kits (Tycoon 2FA et al.) defeat push and TOTP at scale; only FIDO2/WebAuthn or PKI is actually phishing-resistant. NIST 800-63-4 drops mandatory periodic human-password rotation — rotate on compromise, not schedule.

## Authorization model
- **The dominant real-world hole is object-level (BOLA/IDOR), not role checks.** RBAC answers "can this role edit documents," never "*this* document" — you must check the user↔object relationship on every fetch. Enumerable IDs turn one miss into full-table exfiltration; the role check passing is not authorization. For per-object sharing/hierarchy, ReBAC (Zanzibar/OpenFGA-style relation tuples) fits where RBAC can't express "can view if parent folder grants it."

## Crypto misuse — the silent total breaks
- **AES-GCM nonce reuse is catastrophic:** the same key+nonce twice leaks the XOR of plaintexts *and* the GCM auth key (forgery for the whole key). Random 96-bit nonces risk birthday collision at high volume — use a counter or **AES-GCM-SIV** (nonce-misuse-resistant). Never CTR/GCM with a static IV.
- Prefer a vetted AEAD (libsodium `crypto_secretbox`, AES-GCM); never ECB; if you ever do encrypt-then-MAC by hand, separate keys for cipher and MAC and compare MACs in constant time. Roll-your-own protocol/primitive = assume broken.

## Secrets & key lifecycle
- **Envelope encryption:** per-object DEK (AES-256-GCM) wrapped by a KMS-held KEK; rotate the KEK (~90 days) without re-encrypting data. Never ship a DEK to the client or store it beside its ciphertext.
- A leaked secret is compromised the instant it hit a log/repo/CI — incident order is **revoke → rotate → purge from history → review prior access**, not "remove the commit." Scrubbing git history without rotating is theater. Machine creds rotate automatically; assume every committed secret was scraped within minutes (~29M hardcoded secrets hit public GitHub in 2025).

Go deeper: [RFC 9700 — OAuth 2.0 Security BCP](https://datatracker.ietf.org/doc/html/rfc9700) and the [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html).
