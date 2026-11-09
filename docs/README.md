# Documentation

This directory holds the internal technical documentation only.

## Customer documentation has moved

The customer-facing documentation lives in the `1p-dev/1p.dev` repository, under `docs/` on `main` (for example `docs/parts/models.md` for models). A version tag (`vX.Y.Z`) publishes the site with the docs at https://1p.dev/docs/; a push to `main` publishes nothing (that repository's `.github/workflows/release.yml`). It is no longer kept here.

If you are documenting a feature for customers, edit it on `main` of `1p-dev/1p.dev`. Changes made in this repository will not be published.

## What is still here

- [Technical documentation](technical/README.md): the components, the runtime, the flow language, the memory stack, the services, reference material, and how to develop, operate and self-host Player One.

Two supporting files are also kept: `images/`, because the repository README uses the logo files in it, and `_check.mjs`, which is the link and style checker for the technical pages. Run it with `node docs/_check.mjs`.
