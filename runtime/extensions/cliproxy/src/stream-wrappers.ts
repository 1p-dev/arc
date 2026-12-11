import type { StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "player-one/plugin-sdk/provider-stream";
import {
  type RouterAccountRoute,
  applyCliProxySessionAffinity,
  createCliProxyStreamWrapper as createSharedCliProxyStreamWrapper,
  createCliProxyTraceCaptureWrapper,
  resolveCliProxyAffinityKey,
} from "player-one/plugin-sdk/router-provider";
import { stripRouterAccountPrefix, withRouterAccountPrefix } from "./router-account-prefix.js";

export { applyCliProxySessionAffinity, resolveCliProxyAffinityKey };

/**
 * CLIProxyAPI transport and session-affinity stream wrapper delegating to the
 * shared leaf implementation on `player-one/plugin-sdk/router-provider`, plus
 * the capture of which router account served the turn (`X-CPA-TRACE-ID`, plan
 * B-5c). Player One Provider shares the transport wrapper but not the capture:
 * its accounts are not the operator's to map.
 */
export function createCliProxyStreamWrapper(
  baseStreamFn: StreamFn | undefined,
  routerAccount?: RouterAccountRoute,
): StreamFn {
  const base = baseStreamFn ?? streamSimple;
  const routed = routerAccount ? createCliProxyAccountPrefixWrapper(base, routerAccount) : base;
  return createCliProxyTraceCaptureWrapper(createSharedCliProxyStreamWrapper(routed));
}

/**
 * A derived account (full-integration S5): the request names `<prefix>/<model>`, which CLIProxyAPI serves from the
 * one account carrying that prefix and strips before the upstream call. Only the payload's `model` changes, and only
 * when it is this turn's own id, so nothing is prefixed twice and the rest of Arc keeps the plain id. The same field
 * names the model on every wire: the Anthropic and OpenAI bodies, and the Gemini SDK's params, which put it in the
 * request path.
 */
export function createCliProxyAccountPrefixWrapper(
  baseStreamFn: StreamFn,
  routerAccount: RouterAccountRoute,
): StreamFn {
  return (model, context, options) => {
    const stream = baseStreamFn(model, context, withRouterAccountPrefix(options, routerAccount));
    // A router that echoes the prefixed id leaves it on completions' responseModel: read it as the call's own.
    const plain = (message: unknown) => {
      const typed = message as { responseModel?: unknown } | undefined;
      if (typed && typeof typed.responseModel === "string") {
        typed.responseModel = stripRouterAccountPrefix(typed.responseModel, routerAccount);
      }
    };
    const decorate = <S>(s: S): S => {
      const target = s as { result?: () => Promise<unknown> };
      if (s && typeof s === "object" && typeof target.result === "function") {
        const original = target.result.bind(s);
        target.result = async () => {
          const message = await original();
          plain(message);
          return message;
        };
      }
      return s;
    };
    return stream instanceof Promise ? stream.then(decorate) : decorate(stream);
  };
}
