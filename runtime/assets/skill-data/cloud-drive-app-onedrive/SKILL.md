---
name: cloud-drive-app-onedrive
parent: cloud-drives
description: "Creating the user's own Microsoft Entra app registration for OneDrive and SharePoint folder sync, page by page: supported account types and the tenant, the Web redirect URI, the client secret value and its expiry, the delegated Microsoft Graph permissions, admin consent, and the AADSTS errors that mean a setting is wrong."
tier: deferred
tags: [onedrive, sharepoint, microsoft 365, entra, azure ad, app registration, client secret, tenant, redirect uri, graph permissions, admin consent, aadsts50194, aadsts50011]
metadata:
  player-one:
    emoji: "☁️"
disable-model-invocation: true
---

# Microsoft app registration for OneDrive and SharePoint

The user registers one app in Microsoft Entra for this Player One instance. Folder sync for OneDrive, and the SharePoint document libraries added through it, signs in through that registration. The console lives at the `consoleUrl` from `connections requirements` (adapter `onedrive`). Give one page at a time and wait for the user to say they are done; if they get lost, ask for a cropped screenshot without the secret value in it.

1. **App registrations, New registration.** Suggest the name `Player One <organisation> <instance>`. **Supported account types** decides the tenant the options form asks for:
   - Work or school accounts in their own organisation only: the form's tenant is the **Directory (tenant) ID**.
   - Any organisation and personal Microsoft accounts (a personal OneDrive needs this): the tenant stays `common`.

   Under **Redirect URI**, choose the **Web** platform and paste the `callbackUrl` from `requirements` exactly, then **Register**.
2. **Overview.** The **Application (client) ID** is the client ID the options form asks for; the **Directory (tenant) ID** is its tenant for a single-organisation registration.
3. **Certificates & secrets, Client secrets, New client secret.** Copy the **Value** column, not the Secret ID, straight into the secure credentials form; Microsoft shows it only once. Tell the user the expiry they chose: when it passes, the connection needs a new secret, captured again.
4. **API permissions, Add a permission, Microsoft Graph, Delegated permissions.** Add each permission `requirements` lists: `Files.ReadWrite.All`, `Sites.Read.All`, `User.Read`, `offline_access`, `openid`, `email`. Where the organisation stops users consenting to apps, an administrator selects **Grant admin consent for <organisation>** on the same page; otherwise Microsoft's consent screen says the app needs admin approval.

An organisation that already registered an app for Player One's Microsoft 365 email may add this redirect URI and these permissions to that registration instead. It still gets its own secret capture here, since each connection keeps its own Vault item.

Microsoft's own error codes on the consent page name the setting:
- `AADSTS50011`: the redirect URI differs from the registration's. It must be the Web platform and match `callbackUrl` character for character.
- `AADSTS50194`: a single-organisation registration was used with tenant `common`. Start again with the Directory (tenant) ID as the tenant.
- `AADSTS7000215`: the secret is wrong or expired, often the Secret ID pasted instead of the Value. Capture a new secret.

After connecting, `drive.status` `drive_unavailable` means the account has no OneDrive (no licence that includes it, or never opened once in the browser). SharePoint libraries are added from that OneDrive account's folder chooser, so the account needs its own OneDrive first.
