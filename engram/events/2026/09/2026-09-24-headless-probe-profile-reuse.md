> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Headless UI probes reuse one paired profile

Probes that open the control UI in headless Chromium must reuse one paired profile stored under `.local` rather than pairing a new one each run: on 2026-09-24 dev-host had 58 "Player One Headless Chrome (on Linux)" operator rows from that day's probes alone, all removed afterwards.

## Current retrieval

- an internal note
