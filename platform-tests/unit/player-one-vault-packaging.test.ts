import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
  it("builds a static broker from services/vault/ per target arch without leaking Go into final-runtime", () => {
    const vaultWorkflow = read(".github/workflows/player-one-vault-build.yml");
    const gatewayWorkflow = read(".github/workflows/gateway-build.yml");
    const dockerfile = read("Dockerfile");
    const finalStageIndex = dockerfile.lastIndexOf("\nFROM ");
    const finalStage = finalStageIndex >= 0 ? dockerfile.slice(finalStageIndex) : dockerfile;

    // Pin the toolchain against the module's own requirement rather than a
    // literal, so a deliberate Go bump updates one file instead of two.
    const workflowGo = /go-version: '([\d.]+)'/u.exec(vaultWorkflow)?.[1];
    const dockerfileGo = /^ARG GO_IMAGE="golang:([\d.]+)-bookworm@sha256:[a-f0-9]{64}"$/mu.exec(dockerfile)?.[1];
    const moduleGo = /^go (\S+)$/mu.exec(read("services/vault/go.mod"))?.[1];
    expect(moduleGo).toBeDefined();
    expect(workflowGo).toBe(moduleGo);
    expect(dockerfileGo).toBe(moduleGo);
    expect(vaultWorkflow).toContain("CGO_ENABLED: '0'");
    expect(vaultWorkflow).toContain("-trimpath");
    expect(vaultWorkflow).toContain("go test -mod=readonly ./...");
    expect(vaultWorkflow).toContain("govulncheck ./...");
    expect(vaultWorkflow).toContain("player-one-vault.spdx.json");
    expect(vaultWorkflow).toContain("actions/attest-build-provenance@v2");
    expect(vaultWorkflow).toContain("git log -1 --format=%H -- services/vault");
    expect(vaultWorkflow).toContain("FROM scratch");

    expect(gatewayWorkflow).toContain("uses: ./.github/workflows/player-one-vault-build.yml");
    // The gateway takes the tag the vault build published, or, for a verify
    // build that skips it, the same immutable tag worked out the same way.
    expect(gatewayWorkflow).toContain("PUBLISHED: ${{ needs.player_one_vault.outputs.image_tag }}");
    expect(gatewayWorkflow).toContain('SOURCE_SHA="$(git log -1 --format=%H HEAD -- services/vault)"');
    expect(vaultWorkflow).toContain('echo "image_tag=${SOURCE_SHA::12}"');
    expect(gatewayWorkflow).toContain('TAG="${SOURCE_SHA::12}"');
    expect(gatewayWorkflow).toContain("PLAYER_ONE_VAULT_SHA=${{ steps.vault.outputs.image_tag }}");

    // Gateway Dockerfile builds the static broker in its own builder stage so
    // multi-arch public builds require no private vault-bin image.
    expect(dockerfile).toContain("FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS player-one-vault-bin");
    expect(dockerfile).toContain("COPY services/vault/go.mod services/vault/go.sum ./");
    expect(dockerfile).toContain("RUN go mod download && go mod verify");
    expect(dockerfile).toContain("go vet ./...");
    expect(dockerfile).toContain('CGO_ENABLED=0 GOOS="${TARGETOS}" GOARCH="${TARGETARCH:-amd64}"');
    expect(dockerfile).toContain("go build -mod=readonly -trimpath -buildvcs=false");
    expect(dockerfile).toContain("readelf -l /player-one-vault > /tmp/player-one-vault.ph");
    expect(dockerfile).toContain("! grep -q 'INTERP' /tmp/player-one-vault.ph");
    expect(dockerfile).not.toMatch(/readelf -l \/player-one-vault\s*\|/u);
    expect(dockerfile).toContain("sha256sum player-one-vault > /player-one-vault.sha256");
    expect(dockerfile).not.toContain("FROM ghcr.io/1p-dev/1p/vault-bin:");
    expect(finalStage).toContain(
      "COPY --from=player-one-vault-bin /player-one-vault /usr/local/bin/player-one-vault",
    );
    expect(finalStage).toContain(
      "COPY --from=player-one-vault-bin /player-one-vault.sha256 /usr/local/share/player-one-vault/player-one-vault.sha256",
    );
    // The runtime CLI owns the bare name `1p`, so the broker ships under its
    // full name only. Pinned as an absence here and as the CLI owning that
    // name in platform-tests/unit/player-one-cli-naming.test.ts.
    expect(dockerfile).not.toMatch(/ln -s\S* player-one-vault \/usr\/local\/bin\/1p\b/u);
    expect(finalStage).not.toMatch(/FROM\s+golang:/);
    expect(finalStage).not.toMatch(/go\s+build/);
    expect(finalStage).not.toMatch(/COPY\s+services\/vault/);
    expect(dockerfile).not.toMatch(/COPY\s+native\/player-one-vault/);
    expect(finalStage).not.toContain("services/vault");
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

  // The runtime principals were retired by the single-user model (2026-09-07)
  // and their helper removed after the fleet read (2026-11-20). The local sshd
  // stays: sandboxed oc-* agents are reached over it.
  it("ships no runtime principal helper, and still supervises local SSH", () => {
    const dockerfile = read("Dockerfile");
    const start = read("ops/deploy/start.sh");

    expect(existsSync(resolve(repoRoot, "runtime/scripts/runtime-principal.sh"))).toBe(false);
    for (const text of [dockerfile, start]) {
      expect(text).not.toContain("/usr/local/bin/runtime-principal");
      expect(text).not.toContain("52-runtime-principal-gateway");
    }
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
    expect(dockerfile).toContain("test -x /usr/local/bin/sandbox-agent");
    expect(dockerfile).toContain("/usr/sbin/sshd -t");
    expect(dockerfile).not.toContain("ENV PLAYER_ONE_AGENT_CACHE_ROOT=");

    expect(start).toContain("supervise_local_ssh &");
    expect(start).toContain("/usr/sbin/sshd -D -e &");
    expect(start).toContain("ssh-keyscan -T 1 -t ed25519 127.0.0.1");
    expect(start).not.toMatch(/sshd[^\n]*\|\s*sed/);
  });

  it("does not reclaim broker or sandbox files", () => {
    const start = read("ops/deploy/start.sh");

    expect(start).toContain('PLAYER_ONE_VAULT_UID="$(id -u player-one-vault');
    // uid >= 20000 is excluded, which covers the sandbox users and the files
    // the retired runtime principals (22000-29999) still own on older volumes.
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
    const setup = read("deploy/docker-setup.mjs");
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
    const GATEWAY_CMD = String.raw`node /app/1p\.mjs gateway --bind lan --port 18789`;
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
    const unit = read("deploy/systemd/player-one-vault.service");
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
    expect(installer).not.toMatch(/ln -s\S* player-one-vault \/usr\/local\/bin\/player-one\b/u);
    // The installer no longer installs the retired runtime-principal helper,
    // its sudoers rule or the loopback SSH it needed.
    expect(installer).not.toContain("runtime-principal");
    expect(installer).not.toContain("/etc/sudoers.d");
    expect(installer).not.toContain("ssh-keyscan");
    expect(installer).toContain("PLAYER_ONE_VAULT_GATEWAY_UID=%s");
    expect(installer).toContain("systemctl restart player-one-vault.service");
  });

  it("keeps compatibility ports while allowing a pinned local artefact", () => {
    const start = read("ops/deploy/start.sh");
    const compose = read("deploy/docker-compose.yml");

    expect(start).toContain("SIDECAR_PUBLIC_PORT:-8080");
    expect(start).toContain("SIDECAR_INTERNAL_PORT:-8081");
    expect(compose).toContain("PLAYER_ONE_VAULT_SHA: ${PLAYER_ONE_VAULT_SHA:-}");
    expect(compose).toContain("traefik.http.services.gateway.loadbalancer.server.port=18789");
  });
});
