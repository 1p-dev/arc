# Safe op CLI examples

## Sign in

- `op signin`
- `op signin --account <shorthand|signin-address|account-id|user-id>`

## Metadata only

- `op vault list`
- `op item list --vault <vault>`
- `op item get <item> --vault <vault> --fields label=title`

Do not use value-reading, environment-injection or file-output commands from an agent session. Secret material must enter Player One through the isolated vault capture path or remain behind an operator-managed trusted runtime adapter.

## Whoami / accounts

- `op whoami`
- `op account list`
