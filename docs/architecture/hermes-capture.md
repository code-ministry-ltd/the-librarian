# Hermes capture

Hermes supplies the current exchange to the Python memory provider through
`sync_turn`. When `messages` is available, capture begins at the last user
message. Only visible text blocks are retained. Tool results are paired by call
ID and reduced to name, known outcome, exit status and a recognised diagnostic
category. A result without reliable status stays unknown. The older callback
with plain text, optional tool calls and usage remains supported. Plain text
that Hermes has already flattened cannot reliably be separated from pasted text.

The TypeScript CLI reads a consistent, read-only snapshot of `state.db` through
Node SQLite. Python is unnecessary for this path. Active and compacted messages
are retained, compression summaries become boundaries, and inactive rows outside
compaction are excluded. An inactive private-on marker still closes capture.
Both paths suppress the entire exchange containing a privacy toggle. A quoted
example cannot switch private mode off.

Finished public sessions with a known model can supply one aggregate usage
observation at session end. Only actual cost is sent as exact spend. Estimates
stay local. The SQLite schema does not establish whether reasoning is included
in output, so the importer keeps the output count and omits a separate reasoning
count. A session spanning private mode contributes no aggregate counts because
there is no reliable breakdown. Live per-call counts require explicit telemetry.

The two implementations share the synthetic `exchange-v1.json` fixture under
`integrations/hermes/tests`. Both suites verify the public transcript after
filtering, including an attachment, a failed tool and hidden reasoning.
