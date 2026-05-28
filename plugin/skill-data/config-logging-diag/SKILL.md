---
name: config-logging-diag
description: "Writing to `logging.*` and `diagnostics.*` -- log level, console style, redaction patterns, OpenTelemetry export, cache-trace JSONL, diagnostic flag enable, stuck-session warnings. Read before changing log verbosity, enabling OTel, or adding debug flags."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F4DD"
disable-model-invocation: true
---

# `logging.*`, `diagnostics.*`

## `logging.*`

```
logging.level                            -- "silent" | "fatal" | "error" | "warn" | "info" | "debug" | "trace"
logging.file                             -- optional file path
logging.consoleLevel                     -- same enum, terminal-specific
logging.consoleStyle                     -- "pretty" | "compact" | "json"
logging.redactSensitive                  -- "off" | "tools"
logging.redactPatterns[]                 -- additional regex strings to redact
```

Levels are ordered: `silent < fatal < error < warn < info < debug < trace`. Production should sit at `info` or `warn`. `debug` and `trace` are noisy and may include sensitive payloads (mitigated by `redactSensitive: "tools"`).

`consoleStyle: "json"` is for machine-parsed pipelines. `"pretty"` for humans, `"compact"` for ssh sessions.

`redactPatterns[]` are JS-compatible regex strings. Use to mask org-specific tokens/IDs not covered by built-in redaction.

## `diagnostics.*`

```
diagnostics.enabled                       -- master toggle
diagnostics.flags[]                       -- enable targeted diagnostics (e.g. ["telegram.http"]); supports wildcards "telegram.*", "*"
diagnostics.stuckSessionWarnMs            -- ms threshold for stuck-session warnings
diagnostics.otel.enabled
diagnostics.otel.endpoint                 -- collector URL
diagnostics.otel.protocol                 -- "http/protobuf" | "grpc"
diagnostics.otel.headers                  -- HTTP/gRPC metadata
diagnostics.otel.serviceName              -- resource attribute (stable id for backends)
diagnostics.otel.traces                   -- bool
diagnostics.otel.metrics                  -- bool
diagnostics.otel.logs                     -- bool
diagnostics.otel.sampleRate               -- 0..1 trace sampling
diagnostics.otel.flushIntervalMs
diagnostics.cacheTrace.enabled            -- default false
diagnostics.cacheTrace.filePath           -- default $OPENCLAW_STATE_DIR/logs/cache-trace.jsonl
diagnostics.cacheTrace.includeMessages    -- default true
diagnostics.cacheTrace.includePrompt      -- default true
diagnostics.cacheTrace.includeSystem      -- default true
```

### Diagnostic flag patterns

```
[]                       -- no flags
["telegram.http"]        -- only telegram HTTP
["telegram.*"]           -- all telegram diagnostics
["*"]                    -- everything (very noisy)
```

Use the narrowest pattern that captures the signal you need.

### OTel

If you enable `otel.enabled: true`, the endpoint/auth must be ready. Bad endpoint causes export failures (logged) but doesn't brick the gateway. Mismatched protocol vs collector capability causes silent telemetry drops.

`sampleRate` of 0 = no traces sampled; 1 = all. Production typically sits between 0.05 and 0.2.

### `diagnostics.cacheTrace`

Captures cache-decision snapshots into a JSONL file. Useful for debugging cache misses. **Includes message payloads by default** -- if logs are not isolated, set `includeMessages: false`, `includePrompt: false`, `includeSystem: false` before enabling.

## `cli.*` (related, smaller)

```
cli.banner.taglineMode                   -- "random" (default) | "default" | "off"
```

`update.*` is also small (see `config-misc`).

## Common writes

### Enable OTel traces to a local collector

```bash
openclaw config set --batch-json '[
  {"path":"diagnostics.otel.enabled","value":true},
  {"path":"diagnostics.otel.endpoint","value":"http://otel-collector:4318"},
  {"path":"diagnostics.otel.protocol","value":"http/protobuf"},
  {"path":"diagnostics.otel.traces","value":true},
  {"path":"diagnostics.otel.metrics","value":false},
  {"path":"diagnostics.otel.serviceName","value":"openclaw-prod"},
  {"path":"diagnostics.otel.sampleRate","value":0.1}
]' --strict-json --dry-run
```

### Quiet noisy console logs for one operator

```bash
openclaw config set --batch-json '[
  {"path":"logging.consoleLevel","value":"warn"},
  {"path":"logging.consoleStyle","value":"compact"}
]' --strict-json --dry-run
```

### Turn on Telegram HTTP diagnostics for one debug session

```bash
openclaw config set diagnostics.flags '["telegram.http"]' --strict-json --dry-run
```

## Restart impact

Logging level/style hot-apply. OTel exporter restart on enable/disable. CacheTrace toggles hot.

## Failure modes

- **`logging.level: "verbose"`.** Not in the enum. Use `debug` or `trace`.
- **`otel.endpoint` with wrong scheme.** Some backends only accept http; some only grpc. Pair endpoint and protocol carefully.
- **`cacheTrace` with default include flags in a shared log store.** PII / prompt leakage. Strip the includes before enabling.
- **`redactPatterns[]` regex that matches too much.** Causes log unreadability. Test in dev first.
