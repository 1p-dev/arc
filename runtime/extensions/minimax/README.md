# MiniMax (Player One plugin)

Bundled MiniMax plugin for both:

- API-key provider setup (`minimax`)
- Coding Plan OAuth setup (`minimax-portal`)

## Enable

```bash
1p plugins enable minimax
```

Restart the Gateway after enabling.

```bash
1p gateway restart
```

## Authenticate

OAuth:

```bash
1p models auth login --provider minimax-portal --set-default
```

API key:

```bash
1p setup --wizard --auth-choice minimax-global-api
```

## Notes

- MiniMax OAuth uses a user-code login flow.
- OAuth currently targets the Coding Plan path.
- This legacy OAuth flow does not refresh automatically; reconnect it after the access token expires or is revoked.
