import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const locationCandidates = [
  process.env.PLAYER_ONE_REPO_ROOT,
  process.env.npm_config_local_prefix,
  process.env.npm_package_json ? dirname(process.env.npm_package_json) : undefined,
  process.env.INIT_CWD,
  process.cwd(),
  dirname(fileURLToPath(import.meta.url)),
].filter((value): value is string => Boolean(value));
const repoRoot = locationCandidates
  .flatMap((location) => [location, resolve(location, ".."), resolve(location, "../..")])
  .find((location) => existsSync(resolve(location, "Dockerfile")));
if (!repoRoot) {
  throw new Error("could not resolve the repository root for packaging tests");
}
const read = (path: string): string => readFileSync(resolve(repoRoot, path), "utf8");

describe("player-one-vault packaging contract", () => {
  it("builds and attests a static artefact outside the gateway image", () => {
    const vaultWorkflow = read(".github/workflows/player-one-vault-build.yml");
    const gatewayWorkflow = read(".github/workflows/gateway-build.yml");
    const dockerfile = read("Dockerfile");

    // Pin the toolchain against the module's own requirement rather than a
    // literal, so a deliberate Go bump updates one file instead of two.
    const workflowGo = /go-version: '([\d.]+)'/u.exec(vaultWorkflow)?.[1];
    const moduleGo = /^go (\S+)$/mu.exec(read("services/vault/go.mod"))?.[1];
    expect(moduleGo).toBeDefined();
    expect(workflowGo).toBe(moduleGo);
    expect(vaultWorkflow).toContain("CGO_ENABLED: '0'");
    expect(vaultWorkflow).toContain("-trimpath");
    expect(vaultWorkflow).toContain("go test -mod=readonly ./...");
    expect(vaultWorkflow).toContain("govulncheck ./...");
    expect(vaultWorkflow).toContain("player-one-vault.spdx.json");
    expect(vaultWorkflow).toContain("actions/attest-build-provenance@v2");
    expect(vaultWorkflow).toContain("git log -1 --format=%H -- services/vault");
    expect(vaultWorkflow).toContain("FROM scratch");

    expect(gatewayWorkflow).toContain("uses: ./.github/workflows/player-one-vault-build.yml");
    expect(gatewayWorkflow).toContain("PLAYER_ONE_VAULT_SHA=${{ needs.player_one_vault.outputs.image_tag }}");
    expect(dockerfile).toContain(
      "FROM ghcr.io/1p-dev/1p/vault-bin:${PLAYER_ONE_VAULT_SHA} AS player-one-vault-bin",
    );
    expect(dockerfile).toContain(
      "COPY --from=player-one-vault-bin /player-one-vault /usr/local/bin/player-one-vault",
    );
    // R6 (2026-08-31): the runtime CLI owns the bare name `easy`, so the broker
    // ships under its full name only. Pinned as an absence here and as the CLI
    // owning that name in platform-tests/unit/player-one-cli-naming.test.ts.
    expect(dockerfile).not.toMatch(/ln -s\S* player-one-vault \/usr\/local\/bin\/player-one\b/u);
    expect(dockerfile).not.toMatch(/FROM\s+golang:/);
    expect(dockerfile).not.toMatch(/RUN\s+go\s+build/);
    expect(dockerfile).not.toMatch(/COPY\s+native\/player-one-vault/);
  });

  it("keeps broker and gateway identities and lifecycles separate", () => {
    const dockerfile = read("Dockerfile");
    const start = read("ops/deploy/start.sh");
    const nativeApp = read("services/vault/internal/app/run.go");

    expect(dockerfile).toContain("groupadd --system player-one-vault-control");
    expect(dockerfile).toContain("useradd --system --gid player-one-vault");
    expect(dockerfile).toContain("usermod --append --groups player-one-vault-control node");
    expect(start).toContain("PLAYER_ONE_VAULT_RUNTIME_DIR=/run/player-one-vault");
    expect(start).toContain("setpriv --reuid=player-one-vault --regid=player-one-vault");
    expect(start).toContain('--gateway-uid "$PLAYER_ONE_VAULT_GATEWAY_UID"');
    expect(start).toContain("supervise_player_one_vault &");
    expect(start).toContain("credential operations remain unavailable; restarting the broker");
    expect(start.indexOf("supervise_player_one_vault &")).toBeLessThan(
      start.indexOf('log "Starting Player One runtime..."'),
    );
    expect(start).toContain("normal gateway traffic continues");
    expect(start).not.toMatch(/su\s+[^\n]*node[^\n]*player-one-vault/);
    expect(nativeApp).toContain('flags.String("control-socket"');
    expect(nativeApp).toContain('flags.String("data-socket"');
    expect(nativeApp).toContain('flags.Uint("gateway-uid"');
  });

  // The helper, its sudoers stanza and the local sshd stay in the image until
  // the sweep release removes the per-agent users and homes they provisioned
  // (single-user model, 2026-09-07); the runtime no longer calls `ensure`.
  it("installs the runtime principal helper and supervises local SSH", () => {
    const dockerfile = read("Dockerfile");
    const start = read("ops/deploy/start.sh");
    const helper = read("runtime/scripts/runtime-principal.sh");
    const registryValidator = helper.slice(
      helper.indexOf("validate_registry()"),
      helper.indexOf("allocate_uid()"),
    );

    expect(dockerfile).toContain(
      "COPY runtime/scripts/runtime-principal.sh /usr/local/bin/runtime-principal",
    );
    expect(dockerfile).toContain("node ALL=(root) NOPASSWD: /usr/local/bin/runtime-principal");
    for (const runtimePackage of [
      "acl",
      "libc-bin",
      "openssh-client",
      "openssh-server",
      "passwd",
      "procps",
      "sudo",
      "util-linux",
    ]) {
      expect(dockerfile).toContain(runtimePackage);
    }
    expect(dockerfile).toContain("test -x /usr/local/bin/runtime-principal");
    expect(dockerfile).toContain("/usr/sbin/sshd -t");
    expect(dockerfile).not.toContain("ENV PLAYER_ONE_AGENT_CACHE_ROOT=");

    expect(start).toContain("RUNTIME_PRINCIPAL_HELPER=/usr/local/bin/runtime-principal");
    expect(start).toContain("supervise_local_ssh &");
    expect(start).toContain("/usr/sbin/sshd -D -e &");
    expect(start).toContain("ssh-keyscan -T 1 -t ed25519 127.0.0.1");
    expect(start).not.toMatch(/sshd[^\n]*\|\s*sed/);
    expect(helper).toContain("sshd -t");
    expect(helper).toContain("pkill -HUP sshd");
    expect(helper).toContain('read -r derived_type derived_key _ <<<"$derived_public"');
    expect(helper).toContain('[ "$derived_type $derived_key" = "$public_type $public_key" ]');
    expect(registryValidator).toContain("length($1) != 64");
    expect(registryValidator).toContain("length($3) != 28");
    expect(registryValidator).not.toMatch(/\[a-f0-9\]\{(?:24|64)\}/u);
    expect(helper).toContain('"helper request"|"helper release"');
    expect(helper).toContain("--no-new-privs");
    expect(helper).toContain('/usr/local/bin/player-one-vault "$@"');
  });

  it("does not reclaim broker or runtime-principal files", () => {
    const start = read("ops/deploy/start.sh");

    expect(start).toContain('PLAYER_ONE_VAULT_UID="$(id -u player-one-vault');
    // Player One-first, legacy accepted, then the image default. The dual read is
    // deliberate (00620e242, "feat(env): the mapping direction flips -- legacy
    // is mapped onto Player One": a deploy interim can pair this script with a
    // pre-flip build, so the old spelling still has to be readable here), and
    // pinning the single-spelling form would forbid exactly that.
    expect(start).toContain(
      'RUNTIME_PRINCIPAL_STATE="${PLAYER_ONE_STATE_DIR:-${PLAYER_ONE_STATE_DIR:-/data/state}}/runtime-principals"',
    );
    expect(start).toContain('-path "$RUNTIME_PRINCIPAL_STATE/*"');
    expect(start).toContain('WRONG_OWNED_UIDS="! -uid 1000 ! -uid +19999"');
    expect(start).toContain('WRONG_OWNED_UIDS="$WRONG_OWNED_UIDS ! -uid $PLAYER_ONE_VAULT_UID"');
    expect(start).toContain("$WRONG_OWNED_UIDS -exec chown -h node:node {} +");
    expect(start).toContain("reclaim_all_persistent_gateway_files");
    expect(start).toContain('/data|/data/*) reclaim_gateway_files /home/node/.1p /data');
    expect(start).toContain(
      '*) reclaim_gateway_files /home/node/.1p /data "$VAULT_STATE_DIR"',
    );
    expect(start).toContain('reclaim_gateway_files /home/node/.1p "$VAULT_STATE_DIR"');
    expect(start).toContain(
      'HOME_OWNERSHIP_MARKER=/home/node/.1p/.player-one-volume-ownership-v4',
    );
    expect(start).toContain(
      'STATE_OWNERSHIP_MARKER="$VAULT_STATE_DIR/.player-one-volume-ownership-v4"',
    );
  });

  it("limits historical path recovery to proven durable-path changes", () => {
    const setup = read("ops/deploy/docker-setup.mjs");
    const recovery = setup.slice(
      setup.indexOf("const HISTORICAL_PATH_RECOVERY_MARKER"),
      setup.indexOf("// One-time recovery of the plugin's orchestration.db"),
    );

    expect(recovery).toContain('source: path.join(CONFIG_DIR, "operator.json")');
    expect(recovery).toContain('label: "legacy job records"');
    expect(recovery).toContain('"/data/oauth-debug.log"');
    for (const staleOrIntentionalPath of [
      "active-runs.json",
      "plugin-state.json",
      "routing.db",
      "providers.db",
      "sessions.db",
      "flowdown-app-data",
    ]) {
      expect(recovery).not.toContain(staleOrIntentionalPath);
    }
  });

  it("forwards container shutdown signals directly to the gateway", () => {
    const start = read("ops/deploy/start.sh");

    // The contract is that `su` runs the runtime via `exec`, so util-linux su
    // forwards TERM to the runtime itself instead of an intermediary shell that
    // would swallow it. Match the env assignments as a group rather than a fixed
    // literal: pinning the exact list meant adding one variable (PLAYER_ONE_SUPERVISED,
    // #416) failed this test while the contract it guards was untouched.
    const ENV_ASSIGNMENTS = String.raw`(?:[A-Z_][A-Z0-9_]*=\S+ )*`;
    const GATEWAY_CMD = String.raw`node /app/player-one\.mjs gateway --bind lan --port 18789`;
    expect(start).toMatch(
      new RegExp(String.raw`su -s /bin/sh node -c "exec env ${ENV_ASSIGNMENTS}${GATEWAY_CMD}" &`, "u"),
    );
    // ...and never the bare form, which leaves the shell in the signal path.
    expect(start).not.toMatch(
      new RegExp(String.raw`su -s /bin/sh node -c "${ENV_ASSIGNMENTS}${GATEWAY_CMD}" &`, "u"),
    );
    expect(start).toMatch(
      /kill "\$PLAYER_ONE_PID"[^\n]*\n[\s\S]*?wait "\$PLAYER_ONE_PID"/,
    );
  });

  it("installs a root-owned system service without coupling gateway availability", () => {
    const unit = read("ops/deploy/systemd/player-one-vault.service");
    const installer = read("scripts/install-player-one-vault.sh");

    expect(unit).toContain("User=player-one-vault");
    expect(unit).toContain("Group=player-one-vault");
    expect(unit).toContain("SupplementaryGroups=player-one-vault-control");
    expect(unit).toContain("RuntimeDirectory=player-one-vault");
    expect(unit).toContain("EnvironmentFile=/etc/player-one-vault/player-one-vault.env");
    expect(unit).toContain("--control-socket /run/player-one-vault/control.sock");
    expect(unit).toContain("--gateway-uid ${PLAYER_ONE_VAULT_GATEWAY_UID}");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("NoNewPrivileges=true");
    expect(unit).not.toMatch(/^(Requires|BindsTo|PartOf)=.*gateway/m);

    expect(installer).toContain('[[ "${EUID}" -eq 0 ]]');
    expect(installer).toContain("latest is not accepted");
    expect(installer).toContain("sha256sum --check player-one-vault.sha256");
    expect(installer).toContain("groupadd --system player-one-vault-control");
    expect(installer).toContain("validate_control_group");
    expect(installer).toContain('[[ "$GATEWAY_USER" != player-one-vault ]]');
    expect(installer).toContain(
      'RUNTIME_HELPER_SOURCE="${SCRIPT_DIR}/../runtime/scripts/runtime-principal.sh"',
    );
    expect(installer).toContain("/usr/local/bin/.runtime-principal.new");
    expect(installer).not.toMatch(/ln -s\S* player-one-vault \/usr\/local\/bin\/player-one\b/u);
    expect(installer).toContain("ALL=(root) NOPASSWD: /usr/local/bin/runtime-principal");
    expect(installer).toContain("openssh-client openssh-server passwd procps sudo util-linux");
    expect(installer).toContain('systemctl enable --now "$SSH_SERVICE"');
    expect(installer).toContain('systemctl reload "$SSH_SERVICE"');
    expect(installer).toContain("ssh-keyscan -T 5 -t ed25519 127.0.0.1");
    expect(installer).toContain("PLAYER_ONE_VAULT_GATEWAY_UID=%s");
    expect(installer).toContain("systemctl restart player-one-vault.service");
  });

  it("writes one runtime-principal sudoers stanza that both sudo and sudo-rs parse (#622)", () => {
    const installer = read("scripts/install-player-one-vault.sh");
    const dockerfile = read("Dockerfile");

    // sudo-rs (Ubuntu 26.04+) rejects closefrom_override and one invalid file invalidates
    // the whole sudoers set. The setting only permitted `sudo -C`, which nothing
    // passes, so the stanza carries no Defaults line at all.
    // On any line that is not a comment: the explanation may name the setting, the stanza may not.
    const setting = /^\s*[^#\s][^\n]*closefrom_override/mu;
    expect(installer).not.toMatch(setting);
    expect(dockerfile).not.toMatch(setting);

    const stanza =
      /printf '([^']*)' "\$GATEWAY_USER" \\\n\s+>"\$\{TMP_DIR\}\/runtime-principal\.sudoers"/u.exec(
        installer,
      )?.[1];
    expect(stanza).toBe("%s ALL=(root) NOPASSWD: /usr/local/bin/runtime-principal\\n");
    expect(stanza).not.toMatch(/Defaults/u);
    const rendered = execFileSync("bash", ["-c", `printf '${stanza}' node`], { encoding: "utf8" });
    expect(rendered).toBe("node ALL=(root) NOPASSWD: /usr/local/bin/runtime-principal\n");
    expect(dockerfile).toContain(
      "RUN printf 'node ALL=(root) NOPASSWD: /usr/local/bin/runtime-principal\\n' \\",
    );

    // Classic sudo's parser, where this box has one; sudo-rs's parser accepted the same
    // stanza on the 26.04 host that raised #622.
    const visudo = ["/usr/sbin/visudo", "/usr/bin/visudo"].find((candidate) => existsSync(candidate));
    if (visudo) {
      const file = join(mkdtempSync(join(tmpdir(), "sudoers-622-")), "52-runtime-principal-gateway");
      writeFileSync(file, rendered, { mode: 0o440 });
      expect(() => execFileSync(visudo, ["-cf", file], { stdio: "pipe" })).not.toThrow();
    }
  });

  it("keeps compatibility ports while allowing a pinned local artefact", () => {
    const start = read("ops/deploy/start.sh");
    const compose = read("ops/deploy/docker-compose.yml");

    expect(start).toContain("SIDECAR_PUBLIC_PORT:-8080");
    expect(start).toContain("SIDECAR_INTERNAL_PORT:-8081");
    expect(compose).toContain("PLAYER_ONE_VAULT_SHA: ${PLAYER_ONE_VAULT_SHA:-latest}");
    expect(compose).toContain("traefik.http.services.gateway.loadbalancer.server.port=18789");
  });
});
