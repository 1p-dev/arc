/*
 * The Player One app SDK, for an Arc app's frame. Served into every app's document as `__sdk.js`, after the
 * `player-one-app-instance` meta, by the runtime. A plain script with no build step: it defines `window.PlayerOne`.
 *
 *   const gw = await PlayerOne.connect();
 *   const res = await gw.request("arc.tree", { sessionKey });   // { ok, payload, error }, as the web UI's client
 *   const off = gw.on("arc.changed", (payload) => { ... });     // returns an unsubscribe
 *   gw.onStatus((status) => { ... });                            // "connecting" | "connected" | "disconnected"
 *   gw.openChat(sessionKey);                                     // asks the page to open that chat; no answer
 *
 * The app runs in a sandboxed frame with an opaque origin and no network of its own. The page that frames it holds
 * the app's own gateway connection, made with a short-lived credential minted for this app; the frame never sees
 * the credential. This script asks the page for a channel once per load, and every request and event goes over it.
 *
 * The frame protocol (the web UI's `ui/src/components/apps/app-frame-protocol.ts` holds the same names, and a test
 * runs this file against them):
 * - to the parent, once: { type: "player-one-app:ready", instanceId }
 * - from the parent, with one MessagePort: { type: "player-one-app:connected", instanceId }
 * - over the port, out: { t: "req", id, method, params } | { t: "open", chat } (the page opens the chat only when it is
 *   one the person may open, and answers nothing either way)
 * - over the port, in:  { t: "res", id, ok, payload, error } | { t: "evt", event, payload, seq } | { t: "status", status }
 */
(function () {
  "use strict";

  var READY = "player-one-app:ready";
  var CONNECTED = "player-one-app:connected";
  var INSTANCE_META = "player-one-app-instance";
  // The host answers every request (its own deadline is 30 seconds); this only frees a request it never answers.
  var REQUEST_TIMEOUT_MS = 60000;

  var meta = document.querySelector('meta[name="' + INSTANCE_META + '"]');
  var instanceId = meta ? meta.getAttribute("content") || "" : "";
  var framed = window.parent && window.parent !== window;

  var gateway = null;
  var waiting = [];

  function settle() {
    var list = waiting;
    waiting = [];
    for (var i = 0; i < list.length; i++) list[i](gateway);
  }

  function createGateway(port) {
    var nextId = 1;
    var pending = {};
    var events = {};
    var statusListeners = [];
    var status = "connecting";

    function call(list, value) {
      for (var i = 0; i < list.length; i++) {
        try {
          list[i](value);
        } catch (error) {
          window.setTimeout(function () {
            throw error;
          }, 0);
        }
      }
    }

    port.onmessage = function (event) {
      var msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.t === "res") {
        var entry = pending[msg.id];
        if (!entry) return;
        delete pending[msg.id];
        window.clearTimeout(entry.timer);
        entry.resolve({ ok: msg.ok === true, payload: msg.payload, error: msg.error });
      } else if (msg.t === "evt" && typeof msg.event === "string") {
        call((events[msg.event] || []).slice(), msg.payload);
      } else if (msg.t === "status" && typeof msg.status === "string") {
        status = msg.status;
        call(statusListeners.slice(), status);
      }
    };

    function remove(list, fn) {
      var at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    }

    return Object.freeze({
      instanceId: instanceId,
      get status() {
        return status;
      },
      request: function (method, params) {
        return new Promise(function (resolve) {
          if (typeof method !== "string" || !method) {
            resolve({ ok: false, error: { code: "invalid_request", message: "request needs a method name" } });
            return;
          }
          var id = String(nextId++);
          var timer = window.setTimeout(function () {
            delete pending[id];
            resolve({ ok: false, error: { code: "timeout", message: "No answer to " + method } });
          }, REQUEST_TIMEOUT_MS);
          pending[id] = { resolve: resolve, timer: timer };
          port.postMessage({ t: "req", id: id, method: method, params: params || {} });
        });
      },
      on: function (name, fn) {
        if (typeof fn !== "function") return function () {};
        (events[name] = events[name] || []).push(fn);
        return function () {
          remove(events[name] || [], fn);
        };
      },
      onStatus: function (fn) {
        if (typeof fn !== "function") return function () {};
        statusListeners.push(fn);
        return function () {
          remove(statusListeners, fn);
        };
      },
      /** Ask the page to open a chat by its session key. Leaving for it closes this app. */
      openChat: function (sessionKey) {
        if (typeof sessionKey !== "string" || !sessionKey) return;
        port.postMessage({ t: "open", chat: sessionKey });
      },
    });
  }

  function onMessage(event) {
    if (gateway || event.source !== window.parent) return;
    var data = event.data;
    var port = event.ports && event.ports[0];
    if (!data || data.type !== CONNECTED || data.instanceId !== instanceId || !port) return;
    window.removeEventListener("message", onMessage);
    gateway = createGateway(port);
    settle();
  }

  if (framed && instanceId) {
    window.addEventListener("message", onMessage);
    window.parent.postMessage({ type: READY, instanceId: instanceId }, "*");
  }

  window.PlayerOne = Object.freeze({
    instanceId: instanceId,
    /** Resolves to the app's gateway once the page has connected it. */
    connect: function () {
      if (gateway) return Promise.resolve(gateway);
      if (!framed || !instanceId) {
        return Promise.reject(new Error("This page is not open as an app in Player One."));
      }
      return new Promise(function (resolve) {
        waiting.push(resolve);
      });
    },
  });
})();
