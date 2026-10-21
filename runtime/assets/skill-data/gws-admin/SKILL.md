---
name: gws-admin
version: 1.3.0
description: "Google Workspace Admin SDK: Manage users, groups, and devices."
metadata:
  player-one:
    emoji: "🛡️"
    category: "productivity"
    requires:
      bins: ["gws"]
    cliHelp: "gws admin-reports:directory_v1 --help"
tier: deferred
---

# admin (directory_v1)

> **PREREQUISITE:** Read `../gws-shared/SKILL.md` for auth, global flags, and security rules. If missing, run `gws generate-skills` to create it.

> **Optional on Player One.** These commands work only on a connection that has the optional Workspace admin service, and only when the connected Google account has a Workspace admin role. Most connections do not have it. If the use check refuses a `gws admin` command, do not retry: ask the operator whether they want Workspace admin added, explain that it lets Player One change users, groups and devices for the whole organisation, and follow the `google-workspace` router's steps for adding it. Changes that cannot be undone, such as deleting a user, removing a member or resetting a password, need the operator's explicit confirmation for that exact change.

> **Spell the service `admin-reports:directory_v1`.** The installed `gws` (0.22) has no `admin` service and answers `gws admin ...` with "Unknown service 'admin'"; it reaches the Directory API only through the Reports alias with a version override (googleworkspace/cli#473). Write every command below as `gws admin-reports:directory_v1 <resource> <method> [flags]`, for example `gws admin-reports:directory_v1 groups list --params '{"customer":"my_customer"}'`. `gws schema` cannot describe these methods; use `--help` on the resource and method instead. Audit logs and usage reports are `gws admin-reports <resource> <method>` (see `gws-admin-reports`), and data transfers are `gws admin-reports:datatransfer_v1 <resource> <method>`; both come with Workspace admin. Admin APIs the connection cannot reach are at the end of this skill.

```bash
gws admin <resource> <method> [flags]
```

## API Resources

### asps

  - `delete` — Deletes an ASP issued by a user.
  - `get` — Gets information about an ASP issued by a user.
  - `list` — Lists the ASPs issued by a user.

### channels

  - `stop` — Stops watching resources through this channel.

### chromeosdevices

  - `action` — Use [BatchChangeChromeOsDeviceStatus](https://developers.google.com/workspace/admin/directory/reference/rest/v1/customer.devices.chromeos/batchChangeStatus) instead. Takes an action that affects a Chrome OS Device. This includes deprovisioning, disabling, and re-enabling devices. *Warning:* * Deprovisioning a device will stop device policy syncing and remove device-level printers. After a device is deprovisioned, it must be wiped before it can be re-enrolled.
  - `get` — Retrieves a Chrome OS device's properties.
  - `list` — Retrieves a paginated list of Chrome OS devices within an account.
  - `moveDevicesToOu` — Moves or inserts multiple Chrome OS devices to an organizational unit. You can move up to 50 devices at once.
  - `patch` — Updates a device's updatable properties, such as `annotatedUser`, `annotatedLocation`, `notes`, `orgUnitPath`, or `annotatedAssetId`. This method supports [patch semantics](https://developers.google.com/workspace/admin/directory/v1/guides/performance#patch).
  - `update` — Updates a device's updatable properties, such as `annotatedUser`, `annotatedLocation`, `notes`, `orgUnitPath`, or `annotatedAssetId`.

### customer

  - `devices` — Operations on the 'devices' resource

### customers

  - `get` — Retrieves a customer.
  - `patch` — Patches a customer.
  - `update` — Updates a customer.
  - `chrome` — Operations on the 'chrome' resource

### domainAliases

  - `delete` — Deletes a domain Alias of the customer.
  - `get` — Retrieves a domain alias of the customer.
  - `insert` — Inserts a domain alias of the customer.
  - `list` — Lists the domain aliases of the customer.

### domains

  - `delete` — Deletes a domain of the customer.
  - `get` — Retrieves a domain of the customer.
  - `insert` — Inserts a domain of the customer.
  - `list` — Lists the domains of the customer.

### groups

  - `delete` — Deletes a group.
  - `get` — Retrieves a group's properties.
  - `insert` — Creates a group.
  - `list` — Retrieves all groups of a domain or of a user given a userKey (paginated).
  - `patch` — Updates a group's properties. This method supports [patch semantics](https://developers.google.com/workspace/admin/directory/v1/guides/performance#patch).
  - `update` — Updates a group's properties.
  - `aliases` — Operations on the 'aliases' resource

### members

  - `delete` — Removes a member from a group.
  - `get` — Retrieves a group member's properties.
  - `hasMember` — Checks whether the given user is a member of the group. Membership can be direct or nested, but if nested, the `memberKey` and `groupKey` must be entities in the same domain or an `Invalid input` error is returned. To check for nested memberships that include entities outside of the group's domain, use the [`checkTransitiveMembership()`](https://cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/checkTransitiveMembership) method in the Cloud Identity Groups API.
  - `insert` — Adds a user to the specified group.
  - `list` — Retrieves a paginated list of all members in a group. This method times out after 60 minutes. For more information, see [Troubleshoot error codes](https://developers.google.com/workspace/admin/directory/v1/guides/troubleshoot-error-codes).
  - `patch` — Updates the membership properties of a user in the specified group. This method supports [patch semantics](https://developers.google.com/workspace/admin/directory/v1/guides/performance#patch).
  - `update` — Updates the membership of a user in the specified group.

### mobiledevices

  - `action` — Takes an action that affects a mobile device. For example, remotely wiping a device.
  - `delete` — Removes a mobile device.
  - `get` — Retrieves a mobile device's properties.
  - `list` — Retrieves a paginated list of all user-owned mobile devices for an account. To retrieve a list that includes company-owned devices, use the Cloud Identity [Devices API](https://cloud.google.com/identity/docs/concepts/overview-devices) instead. This method times out after 60 minutes. For more information, see [Troubleshoot error codes](https://developers.google.com/workspace/admin/directory/v1/guides/troubleshoot-error-codes).

### orgunits

  - `delete` — Removes an organizational unit.
  - `get` — Retrieves an organizational unit.
  - `insert` — Adds an organizational unit.
  - `list` — Retrieves a list of all organizational units for an account.
  - `patch` — Updates an organizational unit. This method supports [patch semantics](https://developers.google.com/workspace/admin/directory/v1/guides/performance#patch)
  - `update` — Updates an organizational unit.

### privileges

  - `list` — Retrieves a paginated list of all privileges for a customer.

### resources

  - `buildings` — Operations on the 'buildings' resource
  - `calendars` — Operations on the 'calendars' resource
  - `features` — Operations on the 'features' resource

### roleAssignments

  - `delete` — Deletes a role assignment.
  - `get` — Retrieves a role assignment.
  - `insert` — Creates a role assignment.
  - `list` — Retrieves a paginated list of all roleAssignments.

### roles

  - `delete` — Deletes a role.
  - `get` — Retrieves a role.
  - `insert` — Creates a role.
  - `list` — Retrieves a paginated list of all the roles in a domain.
  - `patch` — Patches a role.
  - `update` — Updates a role.

### schemas

  - `delete` — Deletes a schema.
  - `get` — Retrieves a schema.
  - `insert` — Creates a schema.
  - `list` — Retrieves all schemas for a customer.
  - `patch` — Patches a schema.
  - `update` — Updates a schema.

### tokens

  - `delete` — Deletes all access tokens issued by a user for an application.
  - `get` — Gets information about an access token issued by a user.
  - `list` — Returns the set of tokens specified user has issued to 3rd party applications.

### twoStepVerification

  - `turnOff` — Turns off 2-Step Verification for user.

### users

  - `createGuest` — Create a guest user with access to a [subset of Workspace capabilities](https://support.google.com/a/answer/16558545). This feature is currently in Alpha. Please reach out to support if you are interested in trying this feature.
  - `delete` — Deletes a user.
  - `get` — Retrieves a user.
  - `insert` — Creates a user. Mutate calls immediately following user creation might sometimes fail as the user isn't fully created due to propagation delay in our backends. Check the error details for the "User creation is not complete" message to see if this is the case. Retrying the calls after some time can help in this case. If `resolveConflictAccount` is set to `true`, a `202` response code means that a conflicting unmanaged account exists and was invited to join the organization.
  - `list` — Retrieves a paginated list of either deleted users or all users in a domain.
  - `makeAdmin` — Makes a user a super administrator.
  - `patch` — Updates a user using patch semantics. The update method should be used instead, because it also supports patch semantics and has better performance. If you're mapping an external identity to a Google identity, use the [`update`](https://developers.google.com/workspace/admin/directory/v1/reference/users/update) method instead of the `patch` method. This method is unable to clear fields that contain repeated objects (`addresses`, `phones`, etc). Use the update method instead.
  - `signOut` — Signs a user out of all web and device sessions and reset their sign-in cookies. User will have to sign in by authenticating again.
  - `undelete` — Undeletes a deleted user.
  - `update` — Updates a user. This method supports patch semantics, meaning that you only need to include the fields you wish to update. Fields that are not present in the request will be preserved, and fields set to `null` will be cleared. For repeating fields that contain arrays, individual items in the array can't be patched piecemeal; they must be supplied in the request body with the desired values for all items.
  - `watch` — Watches for changes in users list.
  - `aliases` — Operations on the 'aliases' resource
  - `photos` — Operations on the 'photos' resource

### verificationCodes

  - `generate` — Generates new backup verification codes for the user.
  - `invalidate` — Invalidates the current backup verification codes for the user.
  - `list` — Returns the current set of valid backup verification codes for the specified user.

## Discovering Commands

Before calling any API method, inspect it:

```bash
# Browse resources and methods
gws admin --help

# Inspect a method's required params, types, and defaults
gws schema admin.<resource>.<method>
```

Use `gws schema` output to build your `--params` and `--json` flags.

## Admin APIs the connection cannot reach: a separate sign-in

The installed `gws` (0.22) has no service for Groups Settings (who can join, post to and view a group), Licensing, Cloud Identity, Alert Center or Vault, so the Google Workspace connection cannot reach them in any spelling. Tell the operator first; they can always make the change in the Google Admin console. If they want Player One to make it, and only with their agreement, use a separate sign-in on the gateway host, the way it was first done on Player One on 2026-10-21:

1. **Reuse one that exists.** Look for a helper under `~/.config/gws-admin/` on the gateway host (for example `gadmin.py METHOD URL [JSON_BODY]`, which prints the HTTP status, then the body). If it is there and holds the scopes needed, use it and skip to step 5.
2. **Google Cloud, in the organisation's own project** (never a project that belongs to someone else): enable the API needed (for example the Groups Settings API), then under Google Auth Platform create an OAuth client of type **Desktop app**, audience Internal. The operator downloads its JSON and uploads it to this chat; copy it to `~/.config/gws-admin/client_secret.json` with mode 600 and move the upload to the trash.
3. **Admin console, Security, API controls, Manage third-party app access:** add the client as **Trusted**. Without it the sign-in fails with `Error 400: access_not_configured`, even for an Internal app, because these are admin scopes.
4. **The helper and the sign-in.** Write the helper in `~/.config/gws-admin/` (directory mode 700). It signs in with PKCE and a loopback redirect `http://localhost:8765/`, asks only for the scopes the task needs (for Groups settings, `https://www.googleapis.com/auth/apps.groups.settings`), keeps only the refresh token in `token.json` with mode 600, and exchanges it for a fresh access token on each call. Run its login on the gateway host; it waits on `127.0.0.1:8765`. If the operator's browser is on another computer, they first run `ssh -N -L 8765:127.0.0.1:8765 <user>@<gateway host>` there, then open the printed link signed in as the admin account.
5. **Calls.** Groups Settings is `GET` or `PATCH https://www.googleapis.com/groups/v1/groups/<group email>?alt=json`. Change only the fields the operator asked for, then read the group back to confirm. Never print the client secret, the refresh token or an access token.
6. **Say what you left behind.** This sign-in lives outside Vault and is not a Player One connection. Tell the operator where it is and how to revoke it: delete `~/.config/gws-admin/token.json`, or remove the app's access in the Google account's security settings. Use the connection for everything it can reach; the separate sign-in is only for these missing APIs.
