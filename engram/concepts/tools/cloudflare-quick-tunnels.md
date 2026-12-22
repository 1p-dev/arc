---
created: 2026-09-30
updated: 2026-09-30
---

# Cloudflare quick tunnels for remote local services

The deferred cloudflare-quick-tunnel platform skill is reached from hosting, Sidekick and model-provider routers. Localhost in an instance is not the person's own computer; reaching a local model or TCP service needs an explicit transport boundary.

The recorded client/origin experiments found immediate DNS lookup can cache NXDOMAIN even after the tunnel URL is printed. Wait for resolution before connecting. Quick-tunnel SSE and NDJSON were buffered in the measured version; stream-enabled origins nevertheless avoided the silent-response timeout in the slow-model experiment. Host-header override is a distinct setting, and TCP forwarding needs cloudflared on both ends. A dead URL returned 530.

These are versioned measurements, not proof of every deployment. Kubernetes egress, a real SSH session and Sidekick shell-lifetime persistence were not exercised; a config.yaml refusal documented externally was not reproduced, so was not added as a blanket rule. The skill detaches long-lived work with a log rather than assuming a chat shell stays alive. Record process ids for cleanup: even a bracketed pkill pattern can match its own launching shell when the literal appears elsewhere in the command line.

[Full measurements and unverified boundaries](../../events/2026/09/2026-09-20-cloudflare-quick-tunnel-skill.md).
