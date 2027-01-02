import { describe, expect, it } from "vitest";
import { isRuntimeLocationEnvVarName } from "./runtime-location-env.js";

describe("isRuntimeLocationEnvVarName", () => {
  it.each([
    // The programs the #14 review found the gateway executing from these names.
    "PLAYER_ONE_SOFFICE_PATH",
    "PLAYER_ONE_WMCTRL_PATH",
    "PLAYER_ONE_XTIGERVNC_PATH",
    "PLAYER_ONE_OPENBOX_PATH",
    "PLAYER_ONE_WEBSOCKIFY_PATH",
    "PLAYER_ONE_BROWSER_EXECUTABLE_PATH",
    "PLAYER_ONE_CLI_PATH",
    // An interpreter fs-safe runs for pinned writes, a module the browser
    // control server imports, the docs interpreter (#14 review, round 2).
    "PLAYER_ONE_PINNED_WRITE_PYTHON",
    "PLAYER_ONE_BROWSER_CONTROL_MODULE",
    "PLAYER_ONE_DOCS_PYTHON",
    "PLAYER_ONE_TTS_PREFS",
    "PLAYER_ONE_UPDATE_PACKAGE_SPEC",
    "PLAYER_ONE_LOAD_SHELL_ENV",
    // Kept to the host.
    "PLAYER_ONE_SOFTWARE_ACCESS",
    "player_one_software_access",
    "BUN_INSTALL",
    "CLOUDSDK_PYTHON",
    "PLAYER_ONE_SOME_FUTURE_LAUNCHER",
    "player_one_some_future_runner",
    "PLAYER_ONE_SOME_FUTURE_CLI",
    // The rule, for a name nobody has listed yet, in any case.
    "PLAYER_ONE_SOME_FUTURE_TOOL_PATH",
    "player_one_some_future_tool_bin",
    "FLOWDOWN_CLI_PATH",
    "WORKSPACE_SYNC_RCLONE_BIN",
    "EASY_STATE_DIR",
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_HOME",
    "PLAYER_ONE_BROWSER_LOGIN_DOCKER_IMAGE",
    // The list: names the rule cannot see.
    "PLAYER_ONE_SHELL",
    "PLAYER_ONE_PROFILE",
    "HOME",
    "BROWSER_EXECUTABLE_PATH",
    "PLAYWRIGHT_BROWSERS_PATH",
    "HOMEBREW_PREFIX",
    "NVM_DIR",
    "CODEX_HOME",
    // Every coding harness's settings variable, from its definition.
    "CLAUDE_CONFIG_DIR",
    "KIMI_CODE_HOME",
    "OPENCODE_CONFIG_CONTENT",
    "PI_CODING_AGENT_DIR",
    "RCLONE_CONFIG",
    " XDG_CONFIG_HOME ",
    // Debug captures, their files, and the temp roots.
    "PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG",
    "PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG_FILE",
    "PLAYER_ONE_RAW_STREAM",
    "PLAYER_ONE_RAW_STREAM_PATH",
    "PLAYER_ONE_CACHE_TRACE",
    "PLAYER_ONE_CACHE_TRACE_FILE",
    "PLAYER_ONE_CLAWHUB_CONFIG_PATH",
    "PLAYER_ONE_APNS_PRIVATE_KEY_PATH",
    "TMPDIR",
    "tmpdir",
    "PLAYER_ONE_TMP_DIR",
  ])("refuses %s", (name) => {
    expect(isRuntimeLocationEnvVarName(name)).toBe(true);
  });

  it.each([
    // gateway.restart writes this one into env.vars.
    "PLAYER_ONE_RESTART_AT",
    // A switch whose name ends in _FILES, not a path.
    "PLAYER_ONE_AGENT_FILES",
    "PLAYER_ONE_PUBLIC_URL",
    // The bundled sherpa-onnx-tts skill is configured through its own env.
    "SHERPA_ONNX_MODEL_DIR",
    "OPENROUTER_API_KEY",
    "AWS_REGION",
    "",
  ])("leaves %s to config env and skill env", (name) => {
    expect(isRuntimeLocationEnvVarName(name)).toBe(false);
  });
});
