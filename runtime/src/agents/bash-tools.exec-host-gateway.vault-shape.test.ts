import { describe, expect, it } from "vitest";
import { analyzeShellCommand } from "../infra/exec-approvals.js";
import { describeVaultShapeRefusal } from "./bash-tools.exec-host-gateway.js";

/**
 * The nine shapes the Vault reference parser refused on 2026-09-07, from
 * `engram/inbox/2026-09-07-vault-approvals-incident-27d393f1.md` section 2.A.
 * One chat re-derived the same workaround eight times because the refusal named
 * no construct and printed no split. Each case pins the construct and the exact
 * two commands the agent should have run.
 */

const SRV = "3f1a2b8c-1111-4a2b-9c3d-5e6f7a8b9c0d";
const GH = "7c9e4d21-2222-4b3c-8d4e-6f7a8b9c0d1e";

function refuse(command: string) {
  const analysis = analyzeShellCommand({ command, cwd: "/tmp", env: {}, platform: "linux" });
  return describeVaultShapeRefusal({
    command,
    analysis,
    segments: analysis.ok ? analysis.segments : [],
  });
}

function heredocWriteThenVaultCall(file: string, body: string, vaultCall: string): string {
  return [`cat > ${file} <<'PYEOF'`, body, "PYEOF", vaultCall].join("\n");
}

describe("describeVaultShapeRefusal", () => {
  it("names the redirect and drops it from the segment it prints (shape 1)", () => {
    const refusal = refuse(
      `easy-vault env SRV_PASS=vault:{${SRV}} PYTHONPATH=/tmp -- python3 /tmp/rider_deploy.py 2>&1 | tail -60`,
    );

    expect(refusal.construct).toBe("redirect");
    expect(refusal.unmediated).toBeUndefined();
    expect(refusal.mediated).toBe(
      `easy-vault env SRV_PASS=vault:{${SRV}} PYTHONPATH=/tmp -- python3 /tmp/rider_deploy.py`,
    );
    expect(refusal.message).toBe(
      "exec denied: the Vault reference shares this command with a redirect. " +
        "Run the easy-vault segment on its own: " +
        `\`easy-vault env SRV_PASS=vault:{${SRV}} PYTHONPATH=/tmp -- python3 /tmp/rider_deploy.py\`.`,
    );
  });

  it("splits the heredoc off the vault call (shape 2)", () => {
    const refusal = refuse(
      heredocWriteThenVaultCall(
        "/tmp/rider_inspect2.py",
        "print('inspect')",
        `easy-vault env SRV_PASS=vault:{${SRV}} -- python3 /tmp/rider_inspect2.py`,
      ),
    );

    expect(refusal.construct).toBe("heredoc");
    expect(refusal.unmediated).toBe("cat > /tmp/rider_inspect2.py <<'PYEOF'\nprint('inspect')\nPYEOF");
    expect(refusal.mediated).toBe(`easy-vault env SRV_PASS=vault:{${SRV}} -- python3 /tmp/rider_inspect2.py`);
    expect(refusal.message).toBe(
      "exec denied: the Vault reference shares this command with a heredoc. " +
        "Run the heredoc first: `cat > /tmp/rider_inspect2.py <<'PYEOF'\nprint('inspect')\nPYEOF`, " +
        "then run the easy-vault segment on its own: " +
        `\`easy-vault env SRV_PASS=vault:{${SRV}} -- python3 /tmp/rider_inspect2.py\`.`,
    );
  });

  it("splits the heredoc off the vault call (shape 3)", () => {
    const refusal = refuse(
      heredocWriteThenVaultCall(
        "/tmp/gh_ci2.py",
        "print('ci')",
        `easy-vault env GH_PAT=vault:{${GH}} -- python3 /tmp/gh_ci2.py`,
      ),
    );

    expect(refusal.construct).toBe("heredoc");
    expect(refusal.unmediated).toBe("cat > /tmp/gh_ci2.py <<'PYEOF'\nprint('ci')\nPYEOF");
    expect(refusal.mediated).toBe(`easy-vault env GH_PAT=vault:{${GH}} -- python3 /tmp/gh_ci2.py`);
    expect(refusal.message).toBe(
      "exec denied: the Vault reference shares this command with a heredoc. " +
        "Run the heredoc first: `cat > /tmp/gh_ci2.py <<'PYEOF'\nprint('ci')\nPYEOF`, " +
        "then run the easy-vault segment on its own: " +
        `\`easy-vault env GH_PAT=vault:{${GH}} -- python3 /tmp/gh_ci2.py\`.`,
    );
  });

  it("splits the heredoc off the vault call (shape 4)", () => {
    const refusal = refuse(
      heredocWriteThenVaultCall(
        "/tmp/gh_ci3.py",
        "print('ci3')",
        `easy-vault env GH_PAT=vault:{${GH}} -- python3 /tmp/gh_ci3.py`,
      ),
    );

    expect(refusal.construct).toBe("heredoc");
    expect(refusal.unmediated).toBe("cat > /tmp/gh_ci3.py <<'PYEOF'\nprint('ci3')\nPYEOF");
    expect(refusal.mediated).toBe(`easy-vault env GH_PAT=vault:{${GH}} -- python3 /tmp/gh_ci3.py`);
    expect(refusal.message).toBe(
      "exec denied: the Vault reference shares this command with a heredoc. " +
        "Run the heredoc first: `cat > /tmp/gh_ci3.py <<'PYEOF'\nprint('ci3')\nPYEOF`, " +
        "then run the easy-vault segment on its own: " +
        `\`easy-vault env GH_PAT=vault:{${GH}} -- python3 /tmp/gh_ci3.py\`.`,
    );
  });

  it("says there is no split when the reference is documentation in a heredoc body (shape 5)", () => {
    const refusal = refuse(
      ["cat >> context.md <<'EOF'", `Deploy with easy-vault env SRV_PASS=vault:{${SRV}} -- ./deploy.sh`, "EOF"].join(
        "\n",
      ),
    );

    expect(refusal.construct).toBe("heredoc");
    expect(refusal.unmediated).toBeUndefined();
    expect(refusal.mediated).toBeUndefined();
    expect(refusal.message).toBe(
      "exec denied: the Vault reference is inside a heredoc body, which is never an easy-vault segment, " +
        "so this command cannot be split. Write the file with workspace_edit_file, " +
        "then run the command through easy-vault.",
    );
  });

  it("splits the heredoc off the vault call (shape 6)", () => {
    const refusal = refuse(
      heredocWriteThenVaultCall(
        "/tmp/deploy_v9.py",
        "print('deploy')",
        `easy-vault env SRV_PASS=vault:{${SRV}} -- python3 /tmp/deploy_v9.py`,
      ),
    );

    expect(refusal.construct).toBe("heredoc");
    expect(refusal.unmediated).toBe("cat > /tmp/deploy_v9.py <<'PYEOF'\nprint('deploy')\nPYEOF");
    expect(refusal.mediated).toBe(`easy-vault env SRV_PASS=vault:{${SRV}} -- python3 /tmp/deploy_v9.py`);
    expect(refusal.message).toBe(
      "exec denied: the Vault reference shares this command with a heredoc. " +
        "Run the heredoc first: `cat > /tmp/deploy_v9.py <<'PYEOF'\nprint('deploy')\nPYEOF`, " +
        "then run the easy-vault segment on its own: " +
        `\`easy-vault env SRV_PASS=vault:{${SRV}} -- python3 /tmp/deploy_v9.py\`.`,
    );
  });

  it("splits the redirected chain off the vault push (shape 7)", () => {
    const refusal = refuse(
      "curl -sS -D /tmp/h.txt -o /tmp/md.txt https://api.github.com/markdown >/dev/null && " +
        `easy-vault env GH_PAT=vault:{${GH}} -- sh -c 'git push origin main'`,
    );

    expect(refusal.construct).toBe("redirect");
    expect(refusal.unmediated).toBe("curl -sS -D /tmp/h.txt -o /tmp/md.txt https://api.github.com/markdown >/dev/null");
    expect(refusal.mediated).toBe(`easy-vault env GH_PAT=vault:{${GH}} -- sh -c 'git push origin main'`);
    expect(refusal.message).toBe(
      "exec denied: the Vault reference shares this command with a redirect. " +
        "Run the unmediated part first: " +
        "`curl -sS -D /tmp/h.txt -o /tmp/md.txt https://api.github.com/markdown >/dev/null`, " +
        "then run the easy-vault segment on its own: " +
        `\`easy-vault env GH_PAT=vault:{${GH}} -- sh -c 'git push origin main'\`.`,
    );
  });

  it("splits the heredoc off the vault call so the script exists first (shape 8)", () => {
    const refusal = refuse(
      [
        "cat > /tmp/probe-easy-one.sh <<'SH'",
        "curl -sS https://host.example.com/",
        "SH",
        `easy-vault env SRV_PASS='vault:{${SRV}}' /tmp/probe-easy-one.sh`,
      ].join("\n"),
    );

    expect(refusal.construct).toBe("heredoc");
    expect(refusal.unmediated).toBe("cat > /tmp/probe-easy-one.sh <<'SH'\ncurl -sS https://host.example.com/\nSH");
    expect(refusal.mediated).toBe(`easy-vault env SRV_PASS='vault:{${SRV}}' /tmp/probe-easy-one.sh`);
    expect(refusal.message).toBe(
      "exec denied: the Vault reference shares this command with a heredoc. " +
        "Run the heredoc first: `cat > /tmp/probe-easy-one.sh <<'SH'\ncurl -sS https://host.example.com/\nSH`, " +
        "then run the easy-vault segment on its own: " +
        `\`easy-vault env SRV_PASS='vault:{${SRV}}' /tmp/probe-easy-one.sh\`.`,
    );
  });

  it("splits the command substitution off the vault push (shape 9)", () => {
    const refusal = refuse(
      "h=$(curl -s https://api.github.com/user) && printf '%s' \"$h\" && " +
        `easy-vault env GITHUB_PAT='vault:{${GH}}' sh -c 'git push origin main'`,
    );

    expect(refusal.construct).toBe("command-substitution");
    expect(refusal.unmediated).toBe("h=$(curl -s https://api.github.com/user) && printf '%s' \"$h\"");
    expect(refusal.mediated).toBe(`easy-vault env GITHUB_PAT='vault:{${GH}}' sh -c 'git push origin main'`);
    expect(refusal.message).toBe(
      "exec denied: the Vault reference shares this command with a command substitution. " +
        "Run the unmediated part first: `h=$(curl -s https://api.github.com/user) && printf '%s' \"$h\"`, " +
        "then run the easy-vault segment on its own: " +
        `\`easy-vault env GITHUB_PAT='vault:{${GH}}' sh -c 'git push origin main'\`.`,
    );
  });

  it("names the sibling segment when a reference sits outside easy-vault", () => {
    const refusal = refuse(`easy-vault tool vault:{${SRV}}; printf '%s' vault:{${SRV}}`);

    expect(refusal.construct).toBe("reference-outside-easy-vault");
    expect(refusal.mediated).toBe(`easy-vault tool vault:{${SRV}}`);
    expect(refusal.message).toBe(
      `exec denied: the Vault reference in \`printf '%s' vault:{${SRV}}\` sits outside an easy-vault segment. ` +
        `Run the easy-vault segment on its own: \`easy-vault tool vault:{${SRV}}\`.`,
    );
  });

  it("still prints the split when the shape itself will not parse", () => {
    const refusal = refuse(`easy-vault env A=vault:{${SRV}} -- ./run.sh\necho done`);

    expect(refusal.construct).toBe("parse-failure");
    expect(refusal.unmediated).toBeUndefined();
    expect(refusal.mediated).toBe(`easy-vault env A=vault:{${SRV}} -- ./run.sh`);
    expect(refusal.message).toBe(
      "exec denied: this command's shell shape could not be parsed (unsupported shell token: \\n). " +
        `Run the easy-vault segment on its own: \`easy-vault env A=vault:{${SRV}} -- ./run.sh\`.`,
    );
  });

  it("leaves the accepted chain and pipeline forms analysable", () => {
    const chain = analyzeShellCommand({
      command: `cd /tmp && easy-vault env A=vault:{${SRV}} -- python3 deploy.py`,
      cwd: "/tmp",
      env: {},
      platform: "linux",
    });
    const pipeline = analyzeShellCommand({
      command: `easy-vault env A=vault:{${SRV}} -- python3 deploy.py | head -5`,
      cwd: "/tmp",
      env: {},
      platform: "linux",
    });

    for (const analysis of [chain, pipeline]) {
      expect(analysis.ok).toBe(true);
      const mediated = analysis.segments.reduce(
        (count, segment) => (segment.argv[0] === "easy-vault" ? count + 1 : count),
        0,
      );
      expect(mediated).toBe(1);
    }
  });
});
