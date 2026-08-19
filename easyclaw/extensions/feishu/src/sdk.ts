import type * as Lark from "@larksuiteoapi/node-sdk";

type FeishuSdkRuntimeModule = {
  default: typeof Lark;
};

const runtimeModule = (await import("../sdk-runtime.js")) as FeishuSdkRuntimeModule;

export const larkSdk = runtimeModule.default;
