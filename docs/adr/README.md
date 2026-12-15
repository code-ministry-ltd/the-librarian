# Architecture decision records

ADRs 0001–0016 record decisions made for **The Librarian 1.x**: the curated memory vault, the curator, handoffs, the tRPC admin API and the 8-verb MCP surface. 2.0 replaced that design (verbatim transcripts, four read-only tools, a runtime-pure core shared with the Cloud), so most of them no longer describe the code. They stay here as history; the 1.x code they describe is on the [`v1` branch](https://github.com/code-ministry-ltd/the-librarian/tree/v1).

One still holds in 2.0: [0003 — no `any`](./0003-no-any.md), enforced by ESLint.

For how 2.0 fits together, see [`docs/architecture/`](../architecture/). Record new decisions as `0017-…` onwards.
