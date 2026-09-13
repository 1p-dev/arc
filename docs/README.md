# Documentation

This directory holds the internal technical documentation only.

## Customer documentation has moved

The customer-facing documentation now lives in the `easy-one-website` repository under `docs/`, and publishes to https://docs.host.example.com. It is no longer kept here.

If you are documenting a feature for customers, edit it in `easy-one-website`. Changes made in this repository will not be published.

## What is still here

- [Technical documentation](technical/README.md): the components, the runtime, the flow language, the memory stack, the services, reference material, and how to develop, operate and self-host Easy.

Two supporting files are also kept: `images/`, because the repository README uses the logo files in it, and `_check.mjs`, which is the link and style checker for the technical pages. Run it with `node docs/_check.mjs`.
