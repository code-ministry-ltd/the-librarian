# Transcript uploads in beta.2

Upgrade the server first. Beta.1 servers reject the new upload envelope. Back up the database before importing. Allow live sessions to settle for five minutes. Use `librarian import --dry-run` to check the selected sources before writing. A successful complete import may **replace** an earlier archive of the same conversation.

## Transport

`POST /transcript` still accepts ordinary deltas up to 2 MiB and 500 turns or usage rows. A client can instead split the **already filtered and redacted** JSON string into parts of at most 250,000 UTF-16 code units. Each request carries a fresh per-transfer UUID in `upload`, a zero-based `index`, the part count in `total` and a string `chunk`. Use the same UUID and credentials for every part of a transfer. The server rejoins the strings before decoding, redacting and indexing the logical turns. A split surrogate pair is safe.

The authenticated app instance holds up to 32 unfinished transfers and 32 million code units combined. Each transfer expires after five minutes and can have at most 128 parts. Keep requests on one instance. On timeout, restart or rejection, retry the full transfer with a new UUID and the original event IDs and turn sequences. Intermediate responses contain `{"pending":true}`. Advance a live cursor only after the final transaction succeeds. Large turns stay intact in a single SQLite row. Runtime-specific SQLite row or memory limits can still reject a transfer. The old archive remains readable in that case. MCP response budgets continue to apply.

## Imports

Public multipart uploads include `session` (the same value as `conv_id`) on each envelope. Public imports also include `snapshot`. A concurrent change invalidates a pending transfer. Changed snapshots without evidence of freshness are rejected. A reader that cannot attest completeness uses `create`, which skips existing sessions. An authoritative reader uses `replace`. Private usage travels separately, with no session identity. Its independent event IDs allow safe retries. Direct SQLite imports use the same transaction without HTTP staging.

The server compares the owner and harness, the session revision from the first part and the most recent stored turn time. A recent open live write defers replacement. Within one transaction the server compares the ordered public turns, usage by ID and source metadata against the stored values. Matching snapshots preserve generated titles. A change removes the old turns and linked usage, subtracts their daily totals, then inserts the snapshot with fresh search entries and no stale generated title. Anonymous rows stay independent. Missing historical usage preserves prior measurements. Conflicting identities or missing exact cost rows abort the transaction.

A source reader is responsible for detecting corrupt records, incomplete snapshots and source changes during reading. A user who edits a transcript outside the harness should stop capture before importing it. Server replacement cannot rewrite an existing client cursor.
