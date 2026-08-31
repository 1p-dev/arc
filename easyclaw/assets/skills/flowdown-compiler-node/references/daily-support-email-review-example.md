# Worked Example: Daily Support Email Review

This example shows the level of compilation expected from a readable support-email process.

## Source intent

The flow checks unread support emails every weekday morning. It classifies each email as support, sales, spam, or needs-attention. Low-risk support replies can be sent automatically if they match standard guidance. Refunds, legal threats, angry customers, account closures, billing disputes, and unclear technical details must be escalated. The final result reports handled counts, sent replies, and unresolved attention items.

## Artifact shape

Generate a Node artifact with these functions:

- `fetchUnreadSupportEmails(input)`
- `classifyEmail(email)`
- `draftSupportReply(email, classification)`
- `sendReply(email, draft)`
- `recordEscalation(email, reason)`
- `runBusinessProcess(input)`

The fetch/send functions may call real APIs if the flow names them. If the flow does not provide concrete API details yet, keep those functions as explicit integration boundaries and report the assumption.

## Agent classification schema

Use a structured agent call for classification:

```json
{
  "type": "object",
  "required": ["category", "urgency", "action", "riskFlags", "reason"],
  "additionalProperties": false,
  "properties": {
    "category": {
      "type": "string",
      "enum": ["support", "sales", "spam", "needs_attention"]
    },
    "urgency": {
      "type": "string",
      "enum": ["low", "medium", "high", "critical"]
    },
    "action": {
      "type": "string",
      "enum": ["auto_reply", "draft_only", "escalate", "ignore"]
    },
    "riskFlags": {
      "type": "array",
      "items": {
        "type": "string",
        "enum": [
          "refund",
          "legal_threat",
          "angry_customer",
          "account_closure",
          "billing_dispute",
          "unclear_technical_details"
        ]
      }
    },
    "reason": {
      "type": "string"
    }
  }
}
```

## Runtime calls

Expected runtime use:

- `status` before fetching, classifying, sending, and finalising
- `progress` once per reviewed email
- `heartbeat` inside the email loop
- `call-agent` with the schema above for each ambiguous email
- `log` for every classification, sent reply, draft, ignored spam message, and escalation
- `result` once with totals and unresolved items

## Final result shape

```json
{
  "reviewed": 12,
  "sentReplies": 4,
  "draftedReplies": 3,
  "escalated": 2,
  "ignoredSpam": 3,
  "attentionItems": [
    {
      "emailId": "email_123",
      "subject": "Billing dispute",
      "reason": "billing_dispute"
    }
  ]
}
```
