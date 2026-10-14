---
name: access-trust-boundary
parent: knowledge-core
description: "Permission-aware retrieval — enforce the asker's access at the vector/retrieval layer (not after generation), keep ACLs synced to the corpus, and govern sensitivity labels so a grounded, correct answer is never a leak."
metadata: {"player-one": {"emoji": "🔐", "always": false}}
disable-model-invocation: true
---

# Access trust boundary

The core owns the *principle* — answer only from docs the asker may see, filter by identity **before** generating, and "access is the blocker" is a valid stop. This branch owns *where and how the boundary is enforced* so the principle can't be quietly bypassed.

## The enforcement layer is the only real boundary

- **Filter at retrieval, never post-generation.** If the vector store returns a chunk the asker can't see and you trim it *after* the model read it, the boundary was already crossed — and a prompt injection or a logic bug in that trimming step routes the secret straight out (the EchoLeak class, CVE-2025-32711, did exactly this through M365 Copilot's RAG pipeline). The store must *never return* the unauthorized chunk: pass the ACL as a query-time metadata filter (`{"allowed_groups": {"$in": [...asker's groups]}}`) so the model never processes it.
- **Post-filtering also silently drops correct answers.** Retrieve top-K then discard unauthorized chunks and the public doc that was the real answer at rank 11 never surfaces — recall gap, not just a leak. Production pattern is hybrid: coarse pre-filter on tenant + group, over-fetch 3–5×, then a fine-grained authz check (SpiceDB / OpenFGA / Cerbos / Authzed) as fail-safe before the chunk reaches the prompt.
- **Deny by default.** An unlabeled or un-ACL'd chunk is *private*, not public. A vector DB "will happily serve a sensitive chunk if the metadata isn't perfectly synced" — design so missing metadata fails closed.

## ACL drift is the silent leak

The corpus's permissions are a *cache* of the source system's, and a stale cache leaks. Access revoked at 09:00 but synced nightly at 02:00 = ~17h of unauthorized reads. Stamp every chunk with an `acl_version`; when source ACLs change, invalidate by version (no re-embedding needed) and fall back to a live source-of-truth check when the version exceeds its TTL. Prioritize permission-*revocation* events ahead of historical backfills in the ingest queue — never let a retry race delay a revoke. Real ACLs are graphs (nested groups, folder inheritance, ReBAC), not flat tags; resolve the graph and store the resolved principals rather than flattening into arrays that blow past filter-size limits.

## Sensitivity labels & multi-party intersection

- **Govern the label, not just the link.** Carry the doc's sensitivity label (Public/Internal/Confidential/Restricted) as enforced metadata; a Confidential passage may be retrievable yet still wrong to *quote* into a lower-trust surface. Honour the core's advisory posture — surface "this exists but is Restricted for you" rather than the content.
- **Intersection-of-permissions in shared contexts.** In a channel/ticket with multiple participants, an answer may only use a passage **every** participant can see — the most restrictive access wins. One authorized asker doesn't authorize the room.
- **Treat embeddings as recoverable.** Embedding-inversion can reconstruct source text from a vector, so the vector itself is sensitive — the access filter is the control, not the opacity of the embedding.

## Won't do

Trim access after the model read the chunk · trust an unlabeled chunk as public · serve from a stale ACL with no freshness/TTL fallback · answer in a shared thread from a passage not all participants hold · treat a sensitivity label as cosmetic metadata.

## Audit so a leak is provable

Log each retrieval as `(asker_id, query_hash, returned_chunk_ids, denied_chunk_ids, acl_version)` — without the denied-IDs and the version you can't reconstruct *why* a boundary held or failed.

Go deeper: Truto, "Document-Level RBAC for RAG Pipelines" (acl_version, hybrid pre/post-filter, drift math); Microsoft Learn, "Use Microsoft Purview for M365 Copilot" (sensitivity-label + DLP enforcement at retrieval).
