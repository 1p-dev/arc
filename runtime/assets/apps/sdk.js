/*
 * The Player One app SDK, for an Arc app's frame. Served into every app's document as `__sdk.js`, after the
 * `player-one-app-instance` meta, by the runtime. A plain script with no build step: it defines `window.PlayerOne`.
 *
 *   const gw = await PlayerOne.connect();
 *   const res = await gw.request("arc.tree", { sessionKey });   // { ok, payload, error }, as the web UI's client
 *   const off = gw.on("arc.changed", (payload) => { ... });     // returns an unsubscribe
 *   gw.onStatus((status) => { ... });                            // "connecting" | "connected" | "disconnected"
 *   gw.openChat(sessionKey);                                     // asks the page to open that chat; no answer
 *   gw.open("agent", "arc-coder");                               // a chat, session, agent or job; no answer
 *   gw.open("chat", sessionKey, { draft: "Answer to ..." });     // a chat with its composer prefilled, never sent
 *   gw.open("link", "https://example.com/page");                 // an outside https page, in a new tab, on a press
 *   gw.open("inbox", entryId);                                   // the operator's Inbox, on that entry, or "" for the list
 *   gw.open("new-chat", "", { prompt: "...", skills: ["..."] }); // a fresh chat with the install's main agent (or an agent id)
 *   gw.setView("tab=organization");                              // what the app shows now, kept by its place
 *   gw.popout();                                                 // from a side panel tab: move to a window of its own
 *   gw.onTheme((mode) => { ... });                               // "light" | "dark", Arc's own; also on <html data-theme>
 *
 *   PlayerOne.context();                                         // the page's context, or null before it has said
 *   PlayerOne.onContextChange((context) => { ... });             // each change, not at subscribe; returns an unsubscribe
 *   PlayerOne.onShow((view) => { ... });                         // host telling a shared frame which declared view to show
 *   PlayerOne.setCount(view, n);                                 // report a non-negative integer count for a declared view
 *   // context = { projectId, allProjects, projectName, agentId, sessionKey, person: { id, name } | null, theme, locale }
 *   // What Arc's own pages have. The project is the one the person works in and follows their picker (`allProjects: true`
 *   // when the shell is on All projects, with `projectId` still the last selected concrete project). Every request this
 *   // SDK makes is held to it by the page, which adds it; the app passes nothing and cannot change it. Read it once, then listen:
 *   //   const now = PlayerOne.context(); if (now) use(now); PlayerOne.onContextChange(use);
 *   // Types: `sdk.d.ts`, beside this file in the Arc repo (it is not served into the frame).
 *
 * The app runs in a sandboxed frame with an opaque origin and no `fetch` or WebSocket (`connect-src 'none'`). That
 * is not a wall: what an app can read, it can also send out. The page that frames it holds the app's own gateway
 * connection, made with a short-lived credential minted for this app; the frame never sees the credential. This
 * script asks the page for a channel once per load, and every request and event goes over it.
 *
 * The frame protocol (the web UI's `ui/src/components/apps/app-frame-protocol.ts` holds the same names, and a test
 * runs this file against them):
 * - to the parent, once: { type: "player-one-app:ready", instanceId }
 * - from the parent, with one MessagePort: { type: "player-one-app:connected", instanceId }
 * - over the port, out: { t: "req", id, method, params } | { t: "open", kind, ref, draft? } (the page opens it only
 *   when it is one the person may open in this app's project, or for a `link` an https address, and answers nothing
 *   either way) | { t: "view", query } | { t: "count", view, n } | { t: "popout" }
 * - over the port, in:  { t: "res", id, ok, payload, error } | { t: "evt", event, payload, seq } | { t: "status", status }
 *   | { t: "theme", mode } | { t: "context", context } | { t: "show", view }
 *
 * The theme: from the start, Arc's where the app is open, which the page names the frame with
 * (`window.name` = `player-one-app:theme=light|dark`, read before the first paint); with no such name, the browser's
 * (`prefers-color-scheme`) until the page's first word. From then on it follows the page's. Either way it is on
 * `<html data-theme="light|dark">` for an app's CSS.
 */
(function () {
  "use strict";

  var READY = "player-one-app:ready";
  var CONNECTED = "player-one-app:connected";
  var INSTANCE_META = "player-one-app-instance";
  // The host answers every request (its own deadline is 30 seconds); this only frees a request it never answers.
  var REQUEST_TIMEOUT_MS = 60000;
  // Voice notes can run for several minutes on the host page before finishing.
  var VOICE_CAPTURE_TIMEOUT_MS = 600000;

  var meta = document.querySelector('meta[name="' + INSTANCE_META + '"]');
  var instanceId = meta ? meta.getAttribute("content") || "" : "";
  var framed = window.parent && window.parent !== window;

  var gateway = null;
  var activePort = null;
  var waiting = [];
  // The page's context, as it last said: a frozen copy, null before the first. Held out here, not in the gateway, so
  // `PlayerOne.context()` answers the moment the page speaks, whether or not the app has called `connect` yet.
  var context = null;
  var contextListeners = [];
  var showListeners = [];
  var OPEN_KINDS = ["chat", "session", "agent", "job", "link", "workspace", "inbox", "new-chat"];

  function applyTheme(mode) {
    var root = document.documentElement;
    if (root && (mode === "light" || mode === "dark")) root.setAttribute("data-theme", mode);
  }
  // Before the first paint: the theme the page named the frame with (`AppFrame`'s `appFrameName`), exactly "light" or
  // "dark"; anything else, or none, starts from the device's, until the page's first word on it.
  var NAMED_THEME = /^player-one-app:theme=(light|dark)$/;
  try {
    var named = typeof window.name === "string" ? NAMED_THEME.exec(window.name) : null;
    applyTheme(named ? named[1] : (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  } catch (error) {
    /* no media queries: the app's own default */
  }

  function textOrNull(value) {
    return typeof value === "string" && value ? value : null;
  }

  /** A snapshot as the page sends it, read down to its fields and frozen; null when it names no project. */
  function readContext(raw) {
    if (!raw || typeof raw !== "object" || typeof raw.projectId !== "string" || !raw.projectId) return null;
    var who = raw.person;
    var person =
      who && typeof who === "object" && typeof who.id === "string" && typeof who.name === "string"
        ? Object.freeze({ id: who.id, name: who.name })
        : null;
    var allProjects = raw.allProjects === true;
    return Object.freeze({
      projectId: raw.projectId,
      allProjects: allProjects,
      projectName: allProjects ? null : textOrNull(raw.projectName),
      agentId: textOrNull(raw.agentId),
      sessionKey: textOrNull(raw.sessionKey),
      person: person,
      theme: raw.theme === "dark" ? "dark" : "light",
      locale: textOrNull(raw.locale) || "en",
    });
  }

  function settle() {
    var list = waiting;
    waiting = [];
    for (var i = 0; i < list.length; i++) list[i](gateway);
  }

  function createGateway(port) {
    var nextId = 1;
    var pending = {};
    var pendingCanOpen = {};
    var pendingVoice = {};
    var events = {};
    var statusListeners = [];
    var themeListeners = [];
    var navigateListeners = [];
    var status = "connecting";
    var theme = null;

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
      } else if (msg.t === "canOpenRes") {
        var checkEntry = pendingCanOpen[msg.id];
        if (!checkEntry) return;
        delete pendingCanOpen[msg.id];
        window.clearTimeout(checkEntry.timer);
        checkEntry.resolve(msg.allowed === true);
      } else if (msg.t === "voiceCaptureRes") {
        var voiceEntry = pendingVoice[msg.id];
        if (!voiceEntry) return;
        delete pendingVoice[msg.id];
        window.clearTimeout(voiceEntry.timer);
        if (msg.ok === true) {
          var res = msg.result;
          if (res && res.kind === "text" && typeof res.text === "string") {
            voiceEntry.resolve(res.text);
          } else if (res && res.kind === "attachment" && res.attachment && typeof res.attachment === "object") {
            voiceEntry.resolve(res.attachment);
          } else {
            voiceEntry.resolve(null);
          }
        } else {
          voiceEntry.reject(new Error((msg.error && msg.error.message) || "Voice capture failed."));
        }
      } else if (msg.t === "navigate" && typeof msg.entryId === "string" && msg.entryId) {
        call(navigateListeners.slice(), Object.freeze({ entryId: msg.entryId }));
      } else if (msg.t === "show" && typeof msg.view === "string" && msg.view) {
        call(showListeners.slice(), msg.view);
      } else if (msg.t === "evt" && typeof msg.event === "string") {
        call((events[msg.event] || []).slice(), msg.payload);
      } else if (msg.t === "status" && typeof msg.status === "string") {
        status = msg.status;
        call(statusListeners.slice(), status);
      } else if (msg.t === "context") {
        var next = readContext(msg.context);
        if (!next) return;
        context = next;
        call(contextListeners.slice(), next);
      } else if (msg.t === "theme" && (msg.mode === "light" || msg.mode === "dark")) {
        theme = msg.mode;
        applyTheme(theme);
        call(themeListeners.slice(), theme);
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
      /** Arc's look as the page last said it, or null before it has. */
      get theme() {
        return theme;
      },
      onTheme: function (fn) {
        if (typeof fn !== "function") return function () {};
        themeListeners.push(fn);
        return function () {
          remove(themeListeners, fn);
        };
      },
      /**
       * Ask the page to open a chat, session, agent or job, or start a `new-chat` (empty `ref` means the install's
       * default main agent; `options.prompt` and optional `options.skills` start it through `useStartChat`).
       * `options.draft` (an existing chat only, plain text up to 500 characters) prefills its composer and is never
       * sent. In a page or a tab Arc goes there; in a window, the Arc window that opened it does. A `link` is an
       * outside page, an https address: it opens in a new tab with no way back to Arc, and only from the person's own
       * click or key, so call it from the press itself. `inbox` opens the operator's Inbox over the page, on the entry
       * whose id is `ref`, or on its list for "".
       */
      open: function (kind, ref, options) {
        if (OPEN_KINDS.indexOf(kind) < 0 || typeof ref !== "string" || (!ref && kind !== "inbox" && kind !== "new-chat")) return;
        var message = { t: "open", kind: kind, ref: ref };
        if (options && typeof options.draft === "string" && options.draft) message.draft = options.draft;
        if (options && typeof options.prompt === "string" && options.prompt) message.prompt = options.prompt;
        if (options && Array.isArray(options.skills) && options.skills.length) {
          var skills = [];
          for (var i = 0; i < options.skills.length; i += 1) {
            if (typeof options.skills[i] === "string" && options.skills[i]) skills.push(options.skills[i]);
          }
          if (skills.length) message.skills = skills;
        }
        port.postMessage(message);
      },
      /** Ask the host page whether a workspace:// ref is openable in this app's project; resolves false otherwise. */
      canOpen: function (kind, ref) {
        return new Promise(function (resolve) {
          if (kind !== "workspace" || typeof ref !== "string" || !ref) {
            resolve(false);
            return;
          }
          var id = "co_" + String(nextId++);
          var timer = window.setTimeout(function () {
            delete pendingCanOpen[id];
            resolve(false);
          }, REQUEST_TIMEOUT_MS);
          pendingCanOpen[id] = { resolve: resolve, timer: timer };
          port.postMessage({ t: "canOpen", id: id, kind: kind, ref: ref });
        });
      },
      /** Ask the page to open a chat by its session key. */
      openChat: function (sessionKey) {
        if (typeof sessionKey !== "string" || !sessionKey) return;
        port.postMessage({ t: "open", kind: "chat", ref: sessionKey });
      },
      /** Say what the app shows now, as a query its address would carry ("tab=org&chat=..."), kept by its place. */
      setView: function (query) {
        if (typeof query !== "string") return;
        port.postMessage({ t: "view", query: query });
      },
      /** From a side panel tab, move this app to a window of its own, at its view. Elsewhere nothing happens. */
      popout: function () {
        port.postMessage({ t: "popout" });
      },
      /**
       * Ask the host page to capture a voice note or dictation on its own origin (the frame never receives
       * microphone permission). Must be called from a click/key inside the frame. Resolves to an attachment ref,
       * dictated text string, or null if cancelled.
       */
      captureVoice: function (options) {
        return new Promise(function (resolve, reject) {
          var id = "vc_" + String(nextId++);
          var timer = window.setTimeout(function () {
            delete pendingVoice[id];
            reject(new Error("Voice capture timed out."));
          }, VOICE_CAPTURE_TIMEOUT_MS);
          pendingVoice[id] = { resolve: resolve, reject: reject, timer: timer };
          var msg = { t: "voiceCapture", id: id };
          if (options && (options.mode === "record" || options.mode === "dictate")) msg.mode = options.mode;
          port.postMessage(msg);
        });
      },
      /** Hear host-pushed navigation targets (e.g. `{ entryId }` from `?entry=<id>` without reloading the frame). */
      onNavigate: function (fn) {
        if (typeof fn !== "function") return function () {};
        navigateListeners.push(fn);
        return function () {
          remove(navigateListeners, fn);
        };
      },
    });
  }

  function onMessage(event) {
    if (gateway || event.source !== window.parent) return;
    var data = event.data;
    var port = event.ports && event.ports[0];
    if (!data || data.type !== CONNECTED || data.instanceId !== instanceId || !port) return;
    window.removeEventListener("message", onMessage);
    activePort = port;
    gateway = createGateway(port);
    settle();
  }

  if (framed && instanceId) {
    window.addEventListener("message", onMessage);
    window.parent.postMessage({ type: READY, instanceId: instanceId }, "*");
  }

  window.PlayerOne = Object.freeze({
    instanceId: instanceId,
    /** The page's context (project, agent, chat, person, theme, locale), or null before the page has sent it. */
    context: function () {
      return context;
    },
    /** Hears each change of the context, not the current one at subscribe. Returns an unsubscribe. */
    onContextChange: function (fn) {
      if (typeof fn !== "function") return function () {};
      contextListeners.push(fn);
      return function () {
        var at = contextListeners.indexOf(fn);
        if (at >= 0) contextListeners.splice(at, 1);
      };
    },
    /** Hear the host tell this shared app frame which declared view to show. Returns an unsubscribe. */
    onShow: function (fn) {
      if (typeof fn !== "function") return function () {};
      showListeners.push(fn);
      return function () {
        var at = showListeners.indexOf(fn);
        if (at >= 0) showListeners.splice(at, 1);
      };
    },
    /** Report a non-negative integer count for one of this app's declared views to the host tab row. */
    setCount: function (view, n) {
      if (!activePort) return;
      if (typeof view !== "string" || !view) return;
      if (typeof n !== "number" || !isFinite(n) || Math.floor(n) !== n || n < 0) return;
      activePort.postMessage({ t: "count", view: view, n: n });
    },
    /** Resolves to the app's gateway once the page has connected it. */
    connect: function () {
      if (gateway) return Promise.resolve(gateway);
      if (!framed || !instanceId) {
        return Promise.reject(new Error("This page is not open as an app in Arc."));
      }
      return new Promise(function (resolve) {
        waiting.push(resolve);
      });
    },
  });
})();
