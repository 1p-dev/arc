# Flow: daily-standup-digest

> Every weekday morning, ask each team member for their update, follow up on yesterday's blockers, collect the replies, and post one tidy standup digest to the team.

## Description

This flow replaces the live morning standup with a written one that does not need everyone in a room at the same time. Every weekday morning it asks each member of the team the same three questions: what they did yesterday, what they are doing today, and whether anything is blocking them.

Before it asks, it recalls the blockers people reported the day before and includes a gentle reminder so nothing is dropped between days. It then collects replies as they come in, in any order, and remembers who has answered so nobody is pestered twice. People who have not replied by the cut-off are simply noted as "no update yet" rather than holding everyone else up.

Once the cut-off is reached, the flow compiles the replies into one readable digest grouped by person, calls out the open blockers at the top, and posts it to the team's channel. It also remembers today's blockers so it can follow them up tomorrow. The flow only gathers and posts updates; it does not chase work or assign tasks.

## Trigger

Run automatically every weekday at 9:30. Each run collects updates for that day.

## What This Process Needs

- A way to ask each member of `contact-list:team` for their daily update and to read their replies.
- A remembered record of yesterday's open blockers, so they can be followed up, and of who has replied today.
- Post the finished digest to `contact-list:team`.

## Business Rules

- Everyone on the team is asked the same questions at the same time each morning.
- Someone who has already replied is not asked again that day.
- The digest is posted at the cut-off even if some people have not replied; missing updates are marked, not waited on.

## Healing

Runtime healing may repair generated-artifact problems that preserve this business process exactly.

### Safe to fix

- Wording of the questions or the digest layout, as long as the three questions and the grouping by person are kept.
- Retrying a transient send or post failure.

### Warn operator

- Any change to who is on the team or to the cut-off time.
- Any change that would hold the digest open instead of posting it at the cut-off.

### Notes

The cut-off is load-bearing: the digest must post on time with whatever has arrived. Remembered blockers and reply tracking let the flow follow up across days and resume cleanly after each reply without re-asking people.

## Steps

### Ask the team for updates

Recall yesterday's open blockers. Ask each member of `contact-list:team` for today's update: what they did yesterday, what they are doing today, and anything blocking them, including a gentle reminder of any blocker they raised yesterday.

> **ON ERROR:** note the failure on the run and tell the operator the morning ask could not go out.

### Collect the replies

Collect replies as they arrive, in any order, and remember who has answered so they are not asked again. Collection runs until the cut-off and then closes.

> **ON TIMEOUT:** at the 10:30 cut-off, close collection and mark anyone who has not replied as "no update yet".
> **ON ERROR:** keep whatever replies have been received and continue to the digest.

### Post the digest

- Compile the replies into one digest grouped by person, with the open blockers called out at the top and missing updates marked.
- Post the digest to `contact-list:team` and remember today's blockers for tomorrow's follow-up.
- **RETURN**

> **ON ERROR:** note the failure on the run and try once more to post the digest.

## On Flow Error

Note the failure on the run, tell the operator, and **STOP**.
