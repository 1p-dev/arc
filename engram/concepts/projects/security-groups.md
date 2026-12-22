---
created: 2026-03-06
updated: 2026-07-17
---

# Security Groups (retired)

The former security-group feature shared an agent-readable credential document
through workspace symlinks. It was removed on 2026-07-17 when the encrypted vault
became authoritative.

Vault access now uses project scope, metadata discovery grants, explicit use
grants and exact broker bindings. Sandboxed and passthrough agents receive no
vault surface. Agent tags remain the organisational grouping mechanism.

At boot, a one-time migration imports any surviving shared document as an
encrypted `secure-note`, verifies its bytes, grants trusted agents metadata-only
discovery and removes every source file and symlink. The note is marked for
operator review so its entries can be split into named vault items. The old RPC,
UI, provisioning, database bootstrap and workspace-protection paths are gone.

History:

- 2026-03-06: security groups implemented.
- 2026-03-11: symlink reconciliation made self-healing.
- 2026-07-17: feature retired in favour of project-scoped vault grants and bindings.
