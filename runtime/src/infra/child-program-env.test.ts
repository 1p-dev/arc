import { describe, expect, it } from "vitest";
import { isChildProgramSteeringEnvVarName } from "./child-program-env.js";

describe("isChildProgramSteeringEnvVarName", () => {
  it.each([
    // python3: the forge scanner runs it as the gateway when a skill installs.
    "PYTHONUSERBASE",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "pythonstartup",
    // git: workspace init and marketplace clones.
    "GIT_TEMPLATE_DIR",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_SSH_COMMAND",
    // package managers skills-install drives.
    "UV_INDEX_URL",
    "UV_DEFAULT_INDEX",
    "PIP_INDEX_URL",
    "HOMEBREW_CORE_GIT_REMOTE",
    "YARN_NPM_REGISTRY_SERVER",
    "GOPROXY",
    "GOTOOLCHAIN",
    // editors, pagers and helpers a tool may start.
    "EDITOR",
    "VISUAL",
    "PAGER",
    "BROWSER",
    "SSH_ASKPASS",
  ])("refuses %s", (name) => {
    expect(isChildProgramSteeringEnvVarName(name)).toBe(true);
  });

  it.each([
    // Inside a refused family but shaping only output or identity.
    "PYTHONUNBUFFERED",
    "PYTHONIOENCODING",
    "GIT_AUTHOR_NAME",
    "GIT_COMMITTER_EMAIL",
    // Not a child-steering name at all.
    "OPENROUTER_API_KEY",
    "AWS_REGION",
    "SHERPA_ONNX_MODEL_DIR",
    "PLAYER_ONE_RESTART_AT",
    "",
  ])("leaves %s alone", (name) => {
    expect(isChildProgramSteeringEnvVarName(name)).toBe(false);
  });
});
