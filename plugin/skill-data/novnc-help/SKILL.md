---
name: novnc-help
description: "Plain-language help for a person using an Easy noVNC browser-login link. Load when the user asks what the link is, where to click, how to type or paste, how to use it on a phone, or what to do when the remote browser does not appear."
parent: browser-login
tier: deferred
tags: [browser, login, authentication, vnc, novnc, remote-browser, user-help, mobile]
metadata:
  {"openclaw": {"emoji": "🖥️"}}
disable-model-invocation: true
---

# Help Someone Use an Easy noVNC Link

An Easy noVNC link is a temporary, clickable web link to the visible Chromium window running on the user's Easy machine. The agent can open it beside the chat in Easy's wide preview, or the person can open it in their usual browser. They sign in inside the remote window, then tell the agent when the signed-in page is visible. The managed profile keeps the resulting cookies and site state.

This link opens in Chrome, Edge, Firefox or Safari and needs no installed VNC application. Easy sets it to connect and reconnect automatically.

## Guide the user

Give one instruction at a time and stay with the user until the remote browser is usable.

1. In Easy webchat, call `preview_url({url:"<url>", mode:"wide"})` when the tool is available and an embedded viewer would help. Include both a `preview-url://` reopen button and the ordinary `start_login` URL, so the user can choose the wide preview or a separate tab. Otherwise send the ordinary clickable URL. Tell them to allow about ten seconds for the remote browser to appear.
2. Once connected, the large central area is the remote Chromium window. Ask them to click inside it, then use the website as normal. If noVNC shows a **Connect** button instead, ask them to click it once.
3. Ask them to enter passwords and verification codes directly in the remote website. They do not need to disclose them in chat. A VNC password prompt is not part of the normal Easy handoff, so never tell them to enter a business password into that prompt.
4. When the website shows the signed-in page, ask them to close the Easy browser-window tab and reply **done**. Closing the viewer does not discard the login.

Use plain language such as:

> Open [the secure browser window](<url>) in your normal browser and wait for the remote Chrome window to appear. Click inside that window, sign in and complete any verification the website requests. When you can see the signed-in page, close this browser tab and reply **done** here.

## Where the useful controls are

noVNC folds its controls into a small handle on the left edge of the remote screen. Ask the user to click or tap that handle only when they need one of these controls:

- **Clipboard:** open the clipboard panel and paste text into its box when ordinary paste does not reach the remote browser. The text is then available to paste inside the remote window.
- **Keyboard:** on a phone or tablet, tap the keyboard button to show the on-screen keyboard.
- **Full screen:** tap the full-screen button when the remote page is too cramped. The browser's Escape key leaves full-screen mode on a computer.
- **Disconnect:** leave this alone during login. Closing the outer browser tab is enough when the user is finished.

The password manager and device-bound passkeys on the person's own computer may not appear inside the remote Chromium window. When the website offers alternatives, help them choose its QR code, security key, authenticator, SMS, email or other-device route.

## If it does not work

- **Blank screen or disconnected message:** ask the user to refresh the same link once and wait ten seconds. If it still fails, return to `browser-login` and create a fresh handoff.
- **Connect button:** ask them to click it once. If the page then asks for a VNC password, return to `browser-login`; do not guess a password.
- **Expired link:** Easy handoff links normally last 30 minutes. Return to `browser-login`, issue the new link and clearly say that it replaces the old one.
- **Typing goes to the outer browser:** ask the user to click once inside the remote Chromium page before typing.
- **Remote page is too small on mobile:** use noVNC's left-edge control handle, full-screen button and on-screen keyboard.

Done means the user can see the signed-in website and has replied to the agent. The agent must then use `finish_login` and verify the authenticated page through automation.
