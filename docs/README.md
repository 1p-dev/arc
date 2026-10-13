# Documentation

This directory holds the internal technical documentation only.

## Customer documentation has moved

The customer-facing documentation lives in the `agency-agent/host.example.com` repository, under `docs/` on the `ops/site-restructure` branch. A release tag named `site-YYYY-MM-DD.N` publishes it to https://docs.host.example.com. It is no longer kept here.

If you are documenting a feature for customers, edit it on that branch of `agency-agent/host.example.com`. Changes made in this repository will not be published.

## What is still here

- [Technical documentation](technical/README.md): the components, the runtime, the flow language, the memory stack, the services, reference material, and how to develop, operate and self-host Player One.

Two supporting files are also kept: `images/`, because the repository README uses the logo files in it, and `_check.mjs`, which is the link and style checker for the technical pages. Run it with `node docs/_check.mjs`.
