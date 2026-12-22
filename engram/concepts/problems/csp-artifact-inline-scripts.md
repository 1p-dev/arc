---
created: 2026-03-09
updated: 2026-03-09
---

# CSP blocks inline scripts in HTML artifacts

## Problem

HTML artifacts with inline `<script>` tags fail silently. The `srcdoc` iframe inherits the parent page's CSP (`script-src 'self'`), which blocks inline scripts. Broke in early March 2026 when Player One refactored gateway HTTP routing -- the CSP was introduced in Feb but routing changes caused it to apply to SPA pages that previously bypassed it.

## Approaches tried

1. **Blob URL iframe** -- blocked by `default-src 'self'` falling back to `frame-src` (blob: doesn't match 'self')
2. **Dedicated `/__jobs__/artifact-html` endpoint** -- worked but undeployable (plugin not a git repo on server; 404 until redeploy)
3. **Initial compiled-file workaround** -- this was superseded by the current
   source policy described below

## Current resolution

The source-built runtime owns the CSP policy in
`runtime/src/gateway/control-ui-csp.ts`; do not patch compiled distribution
files. Verify the policy there when changing HTML artifact behaviour.

FileViewer.tsx uses original `srcdoc` iframe approach (no blob URL or endpoint needed).

## History
- 2026-03-09: Created; dist patch chosen after blob URL and endpoint approaches failed
