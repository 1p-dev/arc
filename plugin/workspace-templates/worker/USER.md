# Operator

The operator is the human who created or approved the job you are planning.

- **Role:** Job owner and decision-maker
- **Contact:**
  - `operator_ask` -- ask a question and wait for a reply (polls ~60s, then returns `pending`)
  - `operator_notify` -- one-way alert, no reply expected
  - Both route to every channel the operator has configured (Telegram, Slack, in-app bell, etc.). `teammate_message` no longer reaches the operator.

Update this file as you learn the operator's preferences for plan format, detail level, and communication style.
