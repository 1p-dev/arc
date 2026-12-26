import { describe, expect, it } from "vitest";
import { findVaultReferenceOccurrences } from "../vault/agent-exec-use.js";
import {
  COMMAND_HASH_LENGTH,
  formatRedactedCommand,
  hashCommandText,
  maskSecretShapes,
  redactCommandText,
} from "./redact-command-text.js";

// The shape of command that must be masked (#682), with a token
// that is not a real credential but matches the live `ek_` line-key shape.
const LINE_KEY = "ek_live_9f31c4a7b2e84d5f8c1a6b3d";
const WEBHOOK_SECRET = "wh_s3cr3t_value_that_must_never_appear_at_all";
const SK_TOKEN = "sk-abcdefgh1234ijkl";
const INCIDENT_COMMAND = `printf '%s' '${WEBHOOK_SECRET}' | /usr/local/bin/player-one-vault import --name line-webhook`;

describe("redactCommandText", () => {
  it("removes a quoted secret and keeps the shape of the command", () => {
    const { text } = redactCommandText(INCIDENT_COMMAND);
    expect(text).not.toContain(WEBHOOK_SECRET);
    expect(text).toBe(
      `printf '%s' '<redacted ${WEBHOOK_SECRET.length} chars>' | /usr/local/bin/player-one-vault import --name line-webhook`,
    );
  });

  it("keeps a literal the operator has to read, which is the whole ruling", () => {
    // The card the mai probe read (int-2, abnormality 3) said
    // `stat -c '<redacted 5 chars>'` and asked the operator to approve a
    // command they could not read. `%U %G` is not a secret and never was.
    expect(redactCommandText("stat -c '%U %G' /etc/passwd").text).toBe("stat -c '%U %G' /etc/passwd");
    expect(redactCommandText("jq '.items[] | .name' data.json").text).toBe("jq '.items[] | .name' data.json");
    expect(redactCommandText("mkdir -p 'my dir'").text).toBe("mkdir -p 'my dir'");
    expect(redactCommandText("git commit -m 'fix the card'").text).toBe("git commit -m 'fix the card'");
  });

  it("masks a token shape that is not quoted", () => {
    const { text } = redactCommandText(`player-one-vault import --value ${LINE_KEY}`);
    expect(text).not.toContain(LINE_KEY);
    expect(text).toContain("ek_liv");
    expect(text).toContain("…");
  });

  it("redacts a quoted literal that matches a known token shape", () => {
    // No key-like name in front of it: the shape alone is the reason.
    const { text } = redactCommandText(`deploy --to prod '${SK_TOKEN}'`);
    expect(text).not.toContain(SK_TOKEN);
    expect(text).toBe(`deploy --to prod '<redacted ${SK_TOKEN.length} chars>'`);
  });

  it("redacts a quoted literal that is a long unbroken run of token characters", () => {
    // The shapeless case: no prefix anyone recognises, but 24+ characters with
    // no space, slash or dot is what a credential looks like and what a
    // readable literal is not.
    const opaque = "Zx8QwErTyUiOpAsDfGhJkLmN12345";
    expect(redactCommandText(`login --as bob '${opaque}'`).text).toBe(
      `login --as bob '<redacted ${opaque.length} chars>'`,
    );
    // One dot is enough to make it a filename again.
    expect(redactCommandText("tar -xf 'my_backup_2026_09_08_full.tar'").text).toBe(
      "tar -xf 'my_backup_2026_09_08_full.tar'",
    );
  });

  it("redacts what stands where a credential stands", () => {
    expect(redactCommandText("login --password 'hunter2'").text).toBe("login --password '<redacted 7 chars>'");
    expect(redactCommandText("env PASSWORD='hunter2' ./login.sh").text).toBe(
      "env PASSWORD='<redacted 7 chars>' ./login.sh",
    );
    expect(redactCommandText("api --api-key='k1' call").text).toBe("api --api-key='<redacted 2 chars>' call");
    // mysql takes its password ATTACHED to `-p`; `mkdir -p 'my dir'` above is
    // the same flag meaning something else, and stays readable.
    expect(redactCommandText("mysql -p'hunter2' -e 'select 1'").text).toBe(
      "mysql -p'<redacted 7 chars>' -e 'select 1'",
    );
  });

  it("masks a credential assignment whose value is not quoted at all", () => {
    // The dictionary owns this one: the plain runs between literals go through
    // it, so `PASSWORD=hunter2` never depended on the quoting.
    const { text } = redactCommandText("PASSWORD=hunter2 ./login.sh");
    expect(text).not.toContain("hunter2");
    expect(text).toBe("PASSWORD=*** ./login.sh");
  });

  it("masks additional credential assignment names across unquoted, quoted, and nested shell commands", () => {
    const sample = ["s3cr", "3tVal", "99"].join("");
    const longSample = ["s3cr", "3tVal", "990123456789xyz"].join("");
    const names = [
      "DB_PASS",
      "SMTP_PASS",
      "REDIS_PASS",
      "PGPASS",
      "MYSQL_PWD",
      "DB_PWD",
      "DB_PW",
      "ADMIN_PW",
      "SSH_PASSPHRASE",
      "GPG_PASSPHRASE",
      "AZURE_PAT",
      "GITLAB_PAT",
      "GH_PAT",
      "DB_CRED",
      "AWS_CREDS",
      "DB_PASSWORD_1",
      "API_TOKEN_VALUE",
      "OAUTH_TOKEN_V2",
      "CLIENT_SECRET_VALUE",
      "API_KEY_PROD",
      "API_TOKEN_V2_VALUE",
    ];

    for (const name of names) {
      const unquoted = redactCommandText(`env ${name}=${sample} ./run.sh`).text;
      expect(unquoted, `${name} unquoted`).toBe(`env ${name}=*** ./run.sh`);
      expect(unquoted, `${name} unquoted`).not.toContain(sample);

      const singleQuoted = redactCommandText(`env ${name}='${sample}' ./run.sh`).text;
      expect(singleQuoted, `${name} single-quoted`).toBe(`env ${name}='<redacted ${sample.length} chars>' ./run.sh`);

      const doubleQuoted = redactCommandText(`env ${name}="${longSample}" ./run.sh`).text;
      expect(doubleQuoted, `${name} double-quoted`).toBe(
        `env ${name}="<redacted ${longSample.length} chars>" ./run.sh`,
      );

      const nested = redactCommandText(`sh -lc "env ${name}=${sample} ./run.sh"`).text;
      expect(nested, `${name} nested`).toBe(`sh -lc "env ${name}=*** ./run.sh"`);
    }
  });

  it("keeps ordinary environment variables, non-credential names, and mode settings visible in commands", () => {
    const safeCommands = [
      "env PWD=/home/user/work ./run.sh",
      "env PWD='/home/user/work' ./run.sh",
      "env OLDPWD=/tmp ./run.sh",
      "env OLD_PWD=/tmp ./run.sh",
      "env BYPASS=custom-mode-1 ./run.sh",
      "env BYPASS='custom-mode-1' ./run.sh",
      "env GIT_ASKPASS=/usr/bin/ssh-askpass ./run.sh",
      "env COMPASS=north-east-1 ./run.sh",
      "env PW_HEADLESS=1 ./run.sh",
      "env OAUTH=client-v2 ./run.sh",
      "env OAUTH='client-v2' ./run.sh",
      "env NO_AUTH=1 ./run.sh",
      "env REQUIRE_AUTH=true ./run.sh",
      "env AUTH=oauth ./run.sh",
      "env HTTP_AUTH=basic ./run.sh",
      "env COMPAT=v2-strict ./run.sh",
      "env COMPAT='v2-strict' ./run.sh",
      "env SACRED=value-123 ./run.sh",
      "env KEY_ID=kid-1234567890 ./run.sh",
      "env KEY_ID='kid-1234567890' ./run.sh",
      "env TOKEN_LIMIT=4096 ./run.sh",
      "env GOOGLE_TOKEN_ENDPOINT=https://oauth2.googleapis.com/token ./run.sh",
      "env SECRET_SCAN_DISABLE=1 ./run.sh",
      "env HOST_PWD='/mnt/c/code' ./run.sh",
      "env BUILD_PWD='/workspace/build' ./run.sh", // secret-scan-ok: directory path fixture
      "env FILE_PAT='*.tsx' ./run.sh",
      "env GLOB_PAT='src/**/*.ts' ./run.sh",
      "env REGEX_PAT='^[a-z]+$' ./run.sh",
      "env PG_AUTH=scram-sha-256 ./run.sh",
      "sed -n 's/pat=foo/bar/g'",
      "player-one-vault env GITHUB_PAT='vault:{my-pat}'",
      "player-one-vault env SRV_PASS='vault:{my-srv-pass}'",
      "PASS: 95/95",
      "**Live check, all PASS:**",
      "All PASS: (A) realistic test",
    ];

    for (const command of safeCommands) {
      expect(redactCommandText(command).text, command).toBe(command);
    }
  });

  it("masks short prefixed assignments, backtick values, and whitespace-padded quoted values", () => {
    const sample = ["s3cr", "3tVal", "99"].join("");
    const alpha = ["let", "me", "in"].join("");
    const pad260 = " ".repeat(260);
    for (const command of [
      `env db_pass=${alpha} ./run.sh`,
      `env mysql_pwd=${alpha} ./run.sh`,
      `env db_pw=${alpha} ./run.sh`,
      `env pgpass=${alpha} ./run.sh`,
      `PASS: DB_PASS=${sample}`,
      `PASSWORD=\`${sample} extra\``,
      `API_KEY=\`${sample} extra\``,
      `s/password=${sample}!`,
      `curl -d '{"password":${pad260}"${sample}"}' https://api.test`,
      `mycli --password${pad260}'${sample}'`,
      `curl -H "Authorization: Bearer${pad260}'${sample}'"`,
    ]) {
      const rendered = redactCommandText(command).text;
      expect(rendered, command).not.toContain(sample);
      expect(rendered, command).not.toContain(alpha);
    }
    const safePadded = `echo OLD_PWD=${" ".repeat(251)}'harmless123'`;
    expect(redactCommandText(safePadded).text).toBe(safePadded);
  });

  it("keeps a URL readable and takes only the token out of it", () => {
    const { text } = redactCommandText(`curl 'https://api.test/hook?limit=10&token=${LINE_KEY}'`);
    expect(text).not.toContain(LINE_KEY);
    expect(text).toContain("https://api.test/hook?limit=10");
    expect(text).toContain("ek_liv");
    expect(text).toContain("…");
  });

  it("renders a quoted literal that is itself a command line, one level down", () => {
    // `sh -lc "<the whole command>"` is how every node-host approval arrives.
    // The wrapper is the decision surface; the secret inside it is not.
    const { text } = redactCommandText(`sh -lc "${INCIDENT_COMMAND}"`);
    expect(text).not.toContain(WEBHOOK_SECRET);
    expect(text).toBe(
      `sh -lc "printf '%s' '<redacted ${WEBHOOK_SECRET.length} chars>' | /usr/local/bin/player-one-vault import --name line-webhook"`,
    );
  });

  it("takes the value out of a JSON body and leaves the body readable", () => {
    const { text } = redactCommandText(`curl -d '{"password":"hunter2","name":"bob"}' https://api.test`);
    expect(text).not.toContain("hunter2");
    expect(text).toBe(`curl -d '{"password":"<redacted 7 chars>","name":"bob"}' https://api.test`);
  });

  it("masks a token inside a literal it keeps", () => {
    const { text } = redactCommandText(`curl -H "Authorization: Bearer ${LINE_KEY}" https://api.test`);
    expect(text).not.toContain(LINE_KEY);
    expect(text).toBe('curl -H "Authorization: Bearer ek_liv…6b3d" https://api.test');
  });

  it("keeps an empty literal, which can hide nothing", () => {
    expect(redactCommandText("sed -i '' s/a/b/ file").text).toBe("sed -i '' s/a/b/ file");
  });

  it("keeps a quoted program visible as the first token", () => {
    const { text } = redactCommandText(`'/opt/my tools/deploy' 'staging'`);
    expect(text).toBe(`'/opt/my tools/deploy' 'staging'`);
  });

  it("does not let an unterminated quote hide a token", () => {
    const { text } = redactCommandText(`echo 'oops ${LINE_KEY}`);
    expect(text).not.toContain(LINE_KEY);
    expect(text).toBe("echo 'oops ek_liv…6b3d");
  });

  it("does not let an unterminated quote hide a secret-shaped value", () => {
    const { text } = redactCommandText(`echo '${WEBHOOK_SECRET}`);
    expect(text).not.toContain(WEBHOOK_SECRET);
    expect(text).toBe(`echo '<redacted ${WEBHOOK_SECRET.length} chars>`);
  });

  it("keeps an apostrophe in a double-quoted literal readable", () => {
    // The unterminated single quote is content here, and the literal is put
    // back without a closing quote, so the text is exactly what was typed.
    expect(redactCommandText(`echo "it's fine"`).text).toBe(`echo "it's fine"`);
  });

  it("treats an escaped quote inside a double-quoted literal as content", () => {
    const { text } = redactCommandText('run "a\\"b" tail');
    expect(text).toBe('run "a\\"b" tail');
  });

  it("does not treat a backslash-escaped quote outside quotes as a literal opener", () => {
    const { text } = redactCommandText("echo \\'plain tail");
    expect(text).toBe("echo \\'plain tail");
  });

  it("keeps a Vault reference legible wherever it is quoted", () => {
    const ref = "vault:{01234567-89ab-cdef-0123-456789abcdef}";
    expect(redactCommandText(`player-one-vault use '${ref}'`).text).toBe(`player-one-vault use '${ref}'`);
  });
});

describe("hashCommandText", () => {
  it("is stable for one command and distinct between commands", () => {
    expect(hashCommandText(INCIDENT_COMMAND)).toBe(hashCommandText(INCIDENT_COMMAND));
    expect(hashCommandText(INCIDENT_COMMAND)).not.toBe(hashCommandText(`${INCIDENT_COMMAND} `));
    expect(hashCommandText(INCIDENT_COMMAND)).toHaveLength(COMMAND_HASH_LENGTH);
  });

  it("never reveals the command it names", () => {
    const hash = hashCommandText(INCIDENT_COMMAND);
    expect(hash).toMatch(/^[0-9a-f]{8}$/u);
    expect(INCIDENT_COMMAND).not.toContain(hash);
  });
});

describe("formatRedactedCommand", () => {
  it("appends the hash so a request and its completion name the same command", () => {
    const rendered = formatRedactedCommand(INCIDENT_COMMAND);
    expect(rendered).toContain(`[#${hashCommandText(INCIDENT_COMMAND)}]`);
    expect(rendered).not.toContain(WEBHOOK_SECRET);
  });
});

describe("maskSecretShapes", () => {
  it("masks the Player One prefixes that #682 leaked", () => {
    for (const token of [LINE_KEY, "uat_9f31c4a7b2e84d5f8c1a6b3d", "fold_9f31c4a7b2e84d5f8c1a6b3d"]) {
      const masked = maskSecretShapes(`value ${token} end`);
      expect(masked, token).not.toContain(token);
      expect(masked, token).toContain("…");
    }
  });

  it("masks bearer tokens and credential assignments", () => {
    expect(maskSecretShapes("Authorization: Bearer abcdef1234567890ghij")).not.toContain("abcdef1234567890ghij");
    expect(maskSecretShapes("credential=abcdef1234567890ghij")).not.toContain("abcdef1234567890ghij");
  });

  it("leaves a Vault reference legible, because a reference is not a secret", () => {
    const ref = "vault:{01234567-89ab-cdef-0123-456789abcdef}";
    expect(maskSecretShapes(`{"ref":"${ref}"}`)).toContain(ref);
    expect(maskSecretShapes(`PLAYER_ONE_API_KEY=${ref}`)).toContain(ref);
  });

  it("agrees with the Vault module about what a reference looks like", () => {
    // Parity control for the pattern copied into redact-command-text.ts: this
    // fails if either side's shape drifts.
    const corpus = [
      "vault:{01234567-89ab-cdef-0123-456789abcdef}",
      "vault:{my-item-name}",
      "vault:01234567-89ab-cdef-0123-456789abcdef",
    ];
    for (const ref of corpus) {
      expect(findVaultReferenceOccurrences(ref), ref).toHaveLength(1);
      expect(maskSecretShapes(`TOKEN=${ref}`), ref).toContain(ref);
    }
  });

  it("still masks a secret sitting next to a reference", () => {
    const masked = maskSecretShapes(`ref vault:{item-a} key ${LINE_KEY} end`);
    expect(masked).toContain("vault:{item-a}");
    expect(masked).not.toContain(LINE_KEY);
  });

  it("keeps structured output readable while masking the token inside it", () => {
    const output = `{"ref":"vault:{item-a}","token":"${LINE_KEY}"}`;
    const masked = maskSecretShapes(output);
    expect(masked).not.toContain(LINE_KEY);
    expect(masked).toContain('"ref":"vault:{item-a}"');
  });
});
