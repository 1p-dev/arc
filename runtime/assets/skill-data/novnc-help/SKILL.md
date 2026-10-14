---
name: novnc-help
description: "Plain-language help for a person using a Player One noVNC browser-login link. Load when the user asks what the link is, where to click, how to type or paste, how to use it on a phone, or what to do when the remote browser does not appear."
parent: browser-login
tier: deferred
tags: [browser, login, authentication, vnc, novnc, remote-browser, user-help, mobile]
metadata:
  {"player-one": {"emoji": "🖥️"}}
disable-model-invocation: true
---

# Help Someone Use a Player One noVNC Link

A Player One noVNC link is a temporary, clickable web link to the visible Chromium window running on the user's Player One machine. The agent can open it in a tab beside the chat, or the person can open it in their usual browser. A view-only observer link lets them watch the agent safely. A control link lets them click, type or sign in, then use **Hand back** to say they are finished. Both use the same managed browser and persistent profile.

The link's expiry ends the current viewing or control capability; it does not discard the profile, cookies or login. State the expiry once if useful, then avoid unsolicited countdowns until five minutes or less remain. Recheck `login_status` before giving an exact remaining time.

This link opens in Chrome, Edge, Firefox or Safari and needs no installed VNC application. Player One sets it to connect and reconnect automatically.

If the link is view-only, tell the user that watching is expected and their clicks and typing are intentionally ignored while the agent works. Player One's controls above the browser show **View only** and **Take control**. Clicking inside the remote browser briefly highlights that panel; clicking **Take control** asks the agent to enable mouse and keyboard input in the same tab. Do not troubleshoot the lack of input as a broken connection.

## Guide the user

Give one instruction at a time and stay with the user until the remote browser is usable.

1. In Player One webchat, ensure `panels` is attached, using `tools_load({tools:["panels"]})` if needed, then call `panels({action:"open", kind:"browser", title:"Browser", url:"<url>"})`. Include the ordinary `start_login` URL as well, so the user can choose the tab beside the chat or a separate browser tab. Each open and reload of the tab loads a fresh viewer document; do not add a random query parameter to the handoff URL yourself. Tell them to allow about ten seconds for the remote browser to appear.
2. Once connected, the large central area is the remote Chromium window. Ask them to click inside it, then use the website as normal. If noVNC shows a **Connect** button instead, ask them to click it once. Ctrl+C or Cmd+C copies remote text back to the local clipboard, and that works while they are only watching, so a password or code the remote browser has already copied can be lifted straight into a Player One field; selecting fresh text on the page needs **Take control** first. Ctrl+V or Cmd+V sends local clipboard text into the remote browser and needs control; without it Player One says *Take control to paste into the browser*. The web browser may ask for clipboard permission the first time, and if it refuses, Player One says *This browser blocked clipboard access* and the **Copy from browser** and **Paste into browser** buttons above the browser still work.
3. Ask them to enter passwords and verification codes directly in the remote website. They do not need to disclose them in chat. A VNC password prompt is not part of the normal Player One handoff, so never tell them to enter a business password into that prompt.
4. When the website shows the signed-in page, ask them to click **Hand back** in the controls above the browser. This returns the tab to **View only**, tells the agent that their browser step is complete and lets automation interact again while they continue watching. If they opened a separate browser tab or cannot see that button, ask them to close the tab and reply **done**. Closing the viewer does not discard the login.

Use plain language such as:

> Open [the secure browser window](<url>) and wait for the remote Chrome window to appear. Click inside it, sign in and complete any verification the website requests. When you can see the signed-in page, click **Hand back** above the browser window. If that button is not visible, close the browser tab and reply **done** here.

## Where the useful controls are

In the tab beside the chat, Player One's controls sit on the bar above the browser. In view-only mode they show **View only**, **Take control** and **Copy from browser**. In control mode they add **Paste into browser** beside **Hand back**. Normally the person can click the destination field and use Ctrl+V or Cmd+V directly. They can select remote text and use Ctrl+C or Cmd+C to copy it back. Use the buttons only when the browser denies clipboard permission or a shortcut does not transfer the text.

When a website downloads a file, wait for the remote Chromium download to finish. Player One then starts a local copy automatically on the current phone or computer, whether the viewer is in the tab beside the chat or in a separate browser tab. If nothing arrives, allow automatic or multiple downloads when the local browser asks, then click **Save downloaded file** or the named file in the bottom-right noVNC tray. Player One's controls above the browser also offer **Save N**. A file shown only in remote Chromium is not yet on the person's device.

When the link is open in a separate tab, noVNC folds its controls into a small handle on the left edge of the remote screen. Ask the user to click or tap that handle only when they need one of these controls:

- **Clipboard:** open the clipboard panel and paste text into its box when ordinary paste does not reach the remote browser. Click outside the box to send it, then paste inside the remote page.
- **Keyboard:** on a phone or tablet, tap the keyboard button to show the on-screen keyboard.
- **Full screen:** tap the full-screen button when the remote page is too cramped. The browser's Escape key leaves full-screen mode on a computer.
- **Disconnect:** leave this alone during login. Closing the outer browser tab is enough when the user is finished.

The password manager and device-bound passkeys on the person's own computer may not appear inside the remote Chromium window. When the website offers alternatives, help them choose its QR code, security key, authenticator, SMS, email or other-device route.

## If it does not work

- **Blank screen, disconnected message or Connect button in the browser tab:** reload it with `panels({action:"update", tabId:"<id>", reload:true})` and wait ten seconds. If it still fails, ask the user to try the ordinary link once, then return to `browser-login` and create a fresh handoff.
- **VNC password prompt:** return to `browser-login`; do not guess a password or ask the user to enter a business password.
- **Expired link:** Player One handoff links normally last 30 minutes. Return to `browser-login`, issue the new link and clearly say that it replaces the old one.
- **Typing goes to the outer browser:** ask the user to click once inside the remote Chromium page before typing.
- **Remote page is too small on mobile:** use noVNC's left-edge control handle, full-screen button and on-screen keyboard.
- **Downloaded file is missing:** wait for Chromium to finish, allow automatic or multiple downloads if the local browser asks, then use **Save downloaded file** in the bottom-right noVNC tray. In the tab beside the chat, **Save N** above the browser provides the same files.

Done means the user can see the signed-in website and has either clicked **Hand back** or replied to the agent. The hand-back button signals completion and releases the interaction lock; a chat reply requires the agent to use `finish_login`. In both cases, the agent verifies the authenticated page through automation.
