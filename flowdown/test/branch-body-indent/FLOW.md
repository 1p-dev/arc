# Flow: branch-body-indent

> Repro for L12: branch bodies must be indented under IF / ELSE / ELSE IF.

## Trigger
Manual.

## Healing

### Safe to fix
- Formatting mistakes in branch body indentation.

### Warn operator
- Any change to the business outcome of a branch.

### Notes
This fixture exists to prove IF / ELSE branch bodies must be visibly indented.

## Steps

### Decide

Some prose at step level.

**IF** the message is urgent
- Page the on-call team.
- **GOTO** Notify

**ELSE IF** the message is sales
  - Add to the sales digest.
  - **GOTO** Schedule

**ELSE**
- Drop into the daily summary.

### Notify

**RETURN** "paged"

### Schedule

**RETURN** "scheduled"

## On Flow Error
Log it and **STOP**.
