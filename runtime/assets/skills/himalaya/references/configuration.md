# Himalaya Configuration Reference

Configuration file location: `~/.config/himalaya/config.toml`

## Security boundary

Agents must not write raw passwords, OAuth tokens, keyring lookups or commands
that print credentials into this file. A shell agent could call those sources
directly. Use `email-connect` for Gmail, iCloud, Outlook and custom IMAP/SMTP;
the trusted runtime integration resolves a native Player One vault reference. Use
Himalaya only with a credential-free local backend or a reviewed broker adapter.

## Folder Aliases

Map custom folder names:

```toml
[accounts.default.folder.alias]
inbox = "INBOX"
sent = "Sent"
drafts = "Drafts"
trash = "Trash"
```

## Multiple Accounts

```toml
[accounts.personal]
email = "personal@example.com"
default = true
# ... backend config ...

[accounts.work]
email = "work@company.com"
# ... backend config ...
```

Switch accounts with `--account`:

```bash
himalaya --account work envelope list
```

## Notmuch Backend (local mail)

```toml
[accounts.local]
email = "user@example.com"

backend.type = "notmuch"
backend.db-path = "~/.mail/.notmuch"
```

## Additional Options

### Signature

```toml
[accounts.default]
signature = "Best regards,\nYour Name"
signature-delim = "-- \n"
```

### Downloads directory

```toml
[accounts.default]
downloads-dir = "~/Downloads/himalaya"
```

### Editor for composing

Set via environment variable:

```bash
export EDITOR="vim"
```
