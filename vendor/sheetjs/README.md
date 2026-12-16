# Vendored SheetJS (`xlsx`)

This directory holds the vendored SheetJS Community Edition tarball used by the web UI (`ui/`) for spreadsheet viewing, installed via a local `file:` dependency so installs depend only on the npm registry and this repository (never on `cdn.sheetjs.com`).

- **Package:** `xlsx` (SheetJS Community Edition)
- **Version:** `0.20.3`
- **File:** `vendor/sheetjs/xlsx-0.20.3.tgz`
- **Source URL:** `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`
- **Integrity (SRI SHA-512):** `sha512-oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA==`
- **SHA-512 (hex):** `a0b0eade3c3b01c2ea2961f60210a9553665f267fa5f661178ff8d7a1d12254cd5fc1759623b61f78b46e6da22301d4f3eb62dc4e09f6a850292fb6e1fedc024`
- **Licence:** Apache License, Version 2.0 (`package/LICENSE` inside the tarball; Copyright (C) 2012-present SheetJS LLC)

## Updating

1. Download the release tarball from `https://cdn.sheetjs.com/xlsx-<version>/xlsx-<version>.tgz` into `vendor/sheetjs/` and remove the old `.tgz`.
2. Compute the SRI hash (`printf 'sha512-%s\n' "$(openssl dgst -sha512 -binary vendor/sheetjs/xlsx-<version>.tgz | openssl base64 -A)"`) and hex digest (`sha512sum vendor/sheetjs/xlsx-<version>.tgz`), and confirm `package/LICENSE` inside the tarball is still Apache-2.0.
3. Update the `file:` path in `ui/package.json`, then regenerate `ui/package-lock.json` with `npm install --package-lock-only --legacy-peer-deps` inside `ui/` and verify `resolved` points to the local file with the matching `integrity`.
4. Update the `COPY` line in `Dockerfile.ui`, the SheetJS entry in `NOTICE`, the vendored table in `docs/technical/licensing.md`, and this README.
5. Run `npm ci --legacy-peer-deps` and the UI spreadsheet tests (`xlsx-viewer.test.tsx`, `file-viewer-preview-sanitize.test.tsx`), plus a UI Docker build check.
