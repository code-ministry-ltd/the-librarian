# Pi and OpenCode capture

Pi sends agent messages through the same decoder during live capture and history import. The extension also listens for session compaction. Both paths retain a compaction boundary and discard the generated summary. Pi usage keys use the message ID or timestamp when available. Reasoning is deducted from output only if the supplied total shows it was included.

OpenCode history reads a transactionally consistent SQLite snapshot. Legacy message and part rows share the SDK decoder. In the newer schema, user text comes directly from the message and assistant parts are read by ordinal. A literal paste stays in the prompt. File arrays, synthetic text and hidden reasoning are excluded. OpenCode compaction retains usage and cost while excluding the summary text. A separate shell record contributes an outcome without its command or output.

Both importers use the same session identity as their live hooks. Unsettled Pi sessions, Pi sessions with unresolved tool calls, legacy OpenCode sessions and modern sessions without a closing idle record cannot replace an existing archive. Malformed rows and pending tools prevent import of the affected session.
