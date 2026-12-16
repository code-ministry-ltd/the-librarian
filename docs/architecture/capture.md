# Capture contract v1

Decoders emit ordered turn and usage events. Keep source offsets and pending state local.
The privacy tracker consumes both in order before upload. Public turns contain visible
prompts and responses, including code. Tool summaries contain a name, outcome, optional
exit code and a recognised failure category. Never include file bodies, arguments or raw output.
Only a standalone off marker or the prescribed toggle response resumes capture.
A quoted off marker inside an example or a tool result cannot resume capture.

The shared JSONL reader snapshots the size at open and reports complete record boundaries
in bytes. It defers unfinished lines and stops on invalid UTF-8, malformed JSON or a record
above 64 MiB. The 256 KiB read size does not limit individual messages. Memory scales with
the largest record being decoded. A stalled hook must leave the cursor before the gap.
