# Google Workspace setup: reusing a Web client, the static gws install, and a wrong lesson (2026-11-18)

From a Google Workspace connection on the second test instance (dev.example.com, image 4.0.24), read by targeted lookup of its `connections` and `exec` calls only.

## Reusing an existing Web client needs a new secret

The operator reused an existing Web OAuth client and added `https://dev.example.com/oauth/google-workspace/callback` under Authorized redirect URIs, but the agent did not know that Google shows a client secret in full only when it is created: the old secrets are masked and the client JSON cannot be downloaded again. The way through is **Add secret**, then the download button beside the new secret. The JSON must be downloaded after the callback is saved, because `parseGoogleOAuthWebClient` in `runtime/src/connections/google-workspace-config.ts` refuses a JSON whose `web.redirect_uris` lacks this instance's callback (`GoogleOAuthRedirectUriError`, #65). Older secrets stay enabled, so other instances on the same client keep working. Google can take minutes to apply a new redirect URI (`redirect_uri_mismatch` meanwhile).

Fixed in the `google-workspace` skill (step 6 of the walkthrough, and the ownership paragraph now names a secret per instance on a shared client as the reuse path). The Connections page's own guide (`googleWorkspaceSetupGuide` in `runtime/src/connections/google-workspace-guide.ts`, step "Create the key") gives the same reuse path in its tip (`b76c10ceea`), pinned by a test in `google-workspace-guide.test.ts`; the tip gives way to the refusal warning when Google would refuse the instance's address.

## The npm gws does not run on our image

`npm install -g @googleworkspace/cli` installs a binary built against glibc 2.39; the image is Debian bookworm (glibc 2.36), so `gws --version` fails with ``GLIBC_2.39' not found``. Every instance built from this image is affected, and both skills told agents to use npm. The static musl release from GitHub (`google-workspace-cli-<uname -m>-unknown-linux-musl.tar.gz` plus its `.sha256`, x86_64 and aarch64, v0.22.5 at the time) runs. `gws-shared` (now 1.2.13) gives a tested install block into `$PLAYER_ONE_TOOLS/bin`, which is first on `PATH` so it wins over a stale npm copy; its monthly update uses the same block with `v` pinned. The block leaves its `/tmp` folder, because the agent's `rm -rf /tmp/gwsdl` stopped at the recursive-force-delete confirmation gate. The `google-workspace` router now points to `gws-shared` for the install instead of repeating it.

## A wrong lesson saved on that instance

The agent saved a skill note claiming that Google setup calls need `services` and `access` at the top level and that putting them only in `options` fails. The transcript shows its failing call passed neither (`{"action":"requirements","adapter":"google-workspace"}`, refused with "select between one and 8 supported Google Workspace services"). `connections-tool.ts` merges `options` with the top-level `services`, `access` and `gmailSettings`, so both forms work, and the skill's `options:{...}` is right. The note on dev.example.com is misleading and should be removed there; it was left for Frank to decide.

## Curation follow-up

- Quick corrections made: `runtime/assets/skills/google-workspace/SKILL.md` and `runtime/assets/skill-data/gws-shared/SKILL.md`.
- Obvious related nodes: an internal note (setup walkthrough and gws runtime state).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
