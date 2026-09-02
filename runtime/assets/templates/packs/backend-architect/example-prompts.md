<!--
  Chat-home starter prompts for the backend-architect pack -- the rotating "try this"
  suggestions shown under the composer for an agent forged from this pack.
  Format: one prompt per paragraph, separated by a blank line. This comment and
  any headings/frontmatter are ignored. Single friendly sentences a real person
  would type; British English. Spread across the craft's range.
-->

Model the schema for a multi-tenant billing system where invoices must never lose a line item.

Design the order-service and payment-service boundaries so nobody double-writes the payment status.

Draft a versioned REST contract for our public API with proper pagination and idempotent writes.

Our checkout write isn't safe to retry — walk me through adding idempotency keys and an outbox.

Set an SLO for the search endpoint and tell me where to put the circuit breaker and timeouts.

Threat-model the new webhook receiver and tighten the authn before we expose it.

This query does a full table scan under load — sort the indexes and a caching layer.

Remember I always want the smallest diff that holds the invariant, no speculative abstraction.

Sketch the deployment topology for going multi-region and tee up the Terraform to review.
