# Aeven and DeepSeek Harness capture

The Cordis plugin and CLI share the decoder in `integrations/cordis/src/cordis-events.mjs`. The plugin delivers buffered turns at `turn/end`. The CLI reads plain JSONL, gzip and Zstandard files under the harness sessions directory. Decompression stops at 64 MiB per file. The importer skips a changed or malformed file as a whole, including an unterminated final record. Only settled compressed archives are eligible to replace existing sessions.

The decoder keeps visible message text and ignores injected prompts, except for the Librarian plugin's own private mode notices. Compaction contributes a boundary. A tool call and its assistant block share a call ID. A nested tool result supplies the outcome. An unmatched call has an unknown outcome. Neither arguments nor file bodies are saved.

Aeven records cache reads separately from input. Its output includes reasoning, so the decoder subtracts reasoning before recording visible output. A turn total is used only when message usage is absent.

The Aeven format comes from archive inspection. Tests exercise synthetic archives for each harness and an in-process Cordis host. Live Aeven and DeepSeek Harness installations still need verification, as does the current DeepSeek on-disk format.
