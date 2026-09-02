# Fold

This page explains the memory store behind [Fold](../../parts/fold.md) and the semantic half of [Memory](../../parts/memory.md).

Fold is the memory system Easy runs beside the runtime: it stores what workspaces, Memory Spaces and code repositories contain, and recalls it by meaning. It is an experimental form of proto-holographic memory: it extends regular semantic vector search with an auto-linked knowledge graph, recall-strength decay modelled on human memory, and structured reconstruction of results, described below. It is a separate project with its own repository, its own release line (the version shows among the component versions on Admin > Runtime, `/admin/gateway`) and its own documentation. This page covers what it is and how it recalls; [Fold, full-text search and context search](search.md) covers how Easy binds content to it and queries it, and [Search deployment](../operate/search.md) covers running it.

The division of labour with Engram is fixed: Engram classifies and curates a Memory Space; Fold stores and recalls. Neither does the other's job.

## What it is made of

Fold is written in Rust and keeps its vectors in Qdrant. It is deployed as two containers beside the runtime, exposes an HTTP API and an SSE event stream, and speaks the MCP protocol so agent tooling outside Easy can query it directly. The runtime holds only the client (`runtime/src/knowledge/fold-client.ts`) and the credential handling.

Content is organised into projects, each with a slug, an immutable id, a root path and include and exclude patterns. Files are split by tree-sitter semantic chunking, which understands the structure of source code in more than twenty-five languages and of prose, so a chunk is a function, a section or a paragraph rather than a fixed window of characters. Each chunk is summarised and embedded, and each file gets a whole-file summary as well, which is why a hit carries a summary as its content and a path and line range for what to read next.

Fold needs a language model for summaries and an embedding model for vectors. In an Easy deployment it takes both from the runtime's own OpenAI-compatible endpoint, so indexing runs on the installation's connected accounts rather than a second set of keys; on its own it supports several providers with priority fallback. Indexing runs as background jobs, and a git repository can be auto-indexed from a webhook on push.

## Proto-holographic recall

Proto-holographic recall means that any fragment reaches the whole: the fragment you find pulls in the decisions, siblings, sessions and consequences connected to it. It does not contain the whole, which is the proto. Three mechanisms provide it, on top of ordinary vector search.

### The knowledge graph

Every memory is linked to others automatically, by four signals: file-path relationships, semantic similarity, links a language model suggests with a confidence score, and commit and file associations. The graph supports traversal, finding paths between two memories, assembling the context around one memory, and impact analysis: which memories a change touches directly and indirectly, with a total impact score. A search result is therefore a neighbourhood rather than a point.

### Decay modelled on human recall

Each memory carries a retrieval strength that follows the ACT-R model of memory from cognitive science. Strength decays exponentially, with a half-life of thirty days by default, and is boosted by how often the memory has been retrieved and how recently. It decays towards a floor, half strength by default, rather than towards zero, so an old memory plateaus and is never lost. The final rank blends the semantic score with that strength, weighted at 0.3 by default. The algorithm is configurable per project, and a pure-semantic mode switches the decay off. The defaults are set on the Fold side, not in Easy's configuration.

### Structured reconstruction

Results are grouped under a parent document, with up to five related sections nested beneath the best hit, so a question lands on the passage and brings the surrounding structure with it. A separate context endpoint assembles curated task context for an agent, rather than returning a list of hits to sift.

## A worked example

A coding agent working on the Fold codebase itself was asked: "If I need to create a new LLM provider, what has to be done?"

Without Fold that means reading through several crates, tracing the call paths between them and piecing the picture together by hand: easily thirty minutes of exploration and thousands of tokens spent on file reads. With Fold the agent calls one memory search, gets the indexed architecture back in seconds, and produces a complete checklist with exact file paths and line numbers.


![The first half of the checklist the agent produced: the models enum, the default endpoint and model, the request builder, each with a file path and line range](images/fold-example-checklist-1.png)

![The second half: authentication headers, response parsing, API validation, the test endpoint and the bridge layer](images/fold-example-checklist-2.png)

![The summary table: ten files and what changes in each](images/fold-example-summary.png)

Asked afterwards whether Fold had helped, the agent listed what the search gave it (the purpose, the architecture, the schema, the crate history and the API design, from indexed summaries of the code and its git history) and what it still did itself (directory listings and the deployment notes), and concluded that Fold supplied the understanding while the filesystem supplied the structure.

![The agent's own account of what the Fold search contributed and what it looked up itself](images/fold-example-reflection.png)

## What it offers

| Feature | What it does |
|---|---|
| Proto-holographic recall | Any fragment reconstructs the context around it |
| Semantic search | Natural-language queries across everything indexed |
| Knowledge graph | Memories linked to each other: code, decisions, specifications, sessions |
| Git integration | Auto-indexing from repository webhooks on push |
| MCP protocol | Works with Claude Code and other MCP clients such as Cursor and Windsurf |
| ACT-R decay | Recent and frequently used memories surface first, and old ones never vanish |
| Tree-sitter chunking | Semantic splitting of code across more than twenty-five languages |
| Multi-provider models | Several language-model providers with priority fallback |
| Multi-provider embeddings | Several embedding providers with automatic failover |
| Background jobs | Asynchronous indexing, syncing and commit processing |
| OAuth and role-based access | Sign-in through code-hosting accounts or OIDC, with per-project access control |
| Real-time events | Server-sent events for job progress and system activity |

## Technology

![The Fold dashboard: system overview, vector points and the job queue](images/fold-ui.png)

Rust throughout, organised as a workspace of focused crates: core services (linking, graph, decay, search), models, providers, embeddings and the HTTP API. Qdrant holds the vectors; SQLite holds projects, memories and links; the HTTP layer is Axum with SSE streaming; tree-sitter does the chunking; background workers run indexing and commit processing.

## Further reading

Fold began from a reference implementation and stands on four older ideas.

- **Reference implementation.** A-MEM: Agentic Memory for LLM Agents, Wujiang Xu and others, NeurIPS 2025 ([arXiv:2502.12110](https://arxiv.org/abs/2502.12110)). Dynamic memory organisation on Zettelkasten principles, with auto-generated metadata and links between memories. The codebase Fold initially referenced.
- **Sparse Distributed Memory**, Pentti Kanerva, 1988 (MIT Press; also a NASA technical report). Distributed storage in a very high-dimensional address space, where a partial cue retrieves a whole ([overview](https://en.wikipedia.org/wiki/Sparse_distributed_memory)).
- **Holographic Reduced Representations**, Tony Plate, 1995 (IEEE Transactions on Neural Networks; book edition CSLI, 2003). Compositional structure encoded in fixed-width vectors that can be superposed and unbound ([overview](https://en.wikipedia.org/wiki/Holographic_reduced_representation)).
- **Vector Symbolic Architectures**, Ross Gayler, 2003 ([arXiv:cs/0412059](https://arxiv.org/abs/cs/0412059)). The family of representations that includes the above, proposed as a building material for general intelligence.
- **The Zettelkasten method**, Niklas Luhmann. A slip-box of atomic notes linked by reference rather than filed by category, the working practice A-MEM and Fold automate ([overview](https://en.wikipedia.org/wiki/Zettelkasten)).

## How Easy uses it

- **Bindings.** A Memory Space, a workspace with its knowledge switch on, or a standalone source is bound to a Fold project; the binding lives on the Easy side and is verified and healed on attach. Agent workspaces index their `fold` subdirectory automatically once Fold is configured.
- **Change notification.** Fold's own file watcher is off in Easy deployments. The runtime batches filesystem events per binding and posts them to Fold, so indexing follows what the runtime knows changed.
- **Search.** `context_search` runs one Fold query per eligible source in parallel with the full-text and catalogue searches, trims Fold rows by score band rather than a hard cap, and interleaves the results. Sandboxed agents reach only their own material through a guarded proxy.
- **Health and cost.** Admin > Fold (`/admin/fold`) lists every binding with its health, counts and token usage; a Memory Space's Fold tab shows the same for one Space, with Index changes and a confirmed full re-index.
- **Access.** Fold has its own users, API keys, OAuth and role-based access; in an Easy deployment the runtime holds one admin key in the vault and every request goes through it, so Fold sits on a private network and is never published through the ingress.

## Related

- [Fold, full-text search and context search](search.md)
- [Memory overview](README.md)
- [Search deployment](../operate/search.md)
- [Workspaces and cloud sync](../subsystems/workspaces.md)
- [Services](../services/README.md)
- [Fold](../../parts/fold.md), the customer page this explains
