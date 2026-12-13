/**
 * Initial Librarian 2.0 schema (spec §4).
 *
 * Stored as individual DDL statements so both Node 24 `node:sqlite` and
 * Cloudflare Durable Object `ctx.storage.sql` execute every table, index,
 * FTS5 virtual table, and trigger identically without semicolon-splitting.
 *
 * Never edit a shipped migration — append a new numbered migration instead.
 */
export const MIGRATION_0001_STATEMENTS: readonly string[] = [
  `CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  `CREATE TABLE sessions (
    id                  TEXT PRIMARY KEY,
    member_id           TEXT,
    harness             TEXT NOT NULL,
    project             TEXT,
    machine             TEXT,
    started_at          TEXT NOT NULL,
    ended_at            TEXT,
    last_seq            INTEGER NOT NULL DEFAULT 0,
    last_compaction_seq INTEGER,
    turn_count          INTEGER NOT NULL DEFAULT 0,
    first_prompt        TEXT,
    title               TEXT,
    summary             TEXT,
    settled_at          TEXT,
    source              TEXT NOT NULL DEFAULT 'live'
  )`,
  `CREATE INDEX sessions_time    ON sessions (started_at DESC)`,
  `CREATE INDEX sessions_project ON sessions (project, started_at DESC)`,
  `CREATE INDEX sessions_harness ON sessions (harness, started_at DESC)`,
  `CREATE INDEX sessions_member  ON sessions (member_id, started_at DESC)`,

  `CREATE TABLE turns (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    role       TEXT NOT NULL,
    ts         TEXT NOT NULL,
    text       TEXT NOT NULL,
    tool_name  TEXT,
    tool_ok    INTEGER
  )`,
  `CREATE UNIQUE INDEX turns_session ON turns (session_id, seq)`,
  `CREATE INDEX turns_ts             ON turns (ts DESC)`,

  `CREATE VIRTUAL TABLE turns_fts USING fts5(
    text,
    content='turns',
    content_rowid='id',
    tokenize='porter unicode61 remove_diacritics 2'
  )`,

  `CREATE TRIGGER turns_ai AFTER INSERT ON turns BEGIN
    INSERT INTO turns_fts(rowid, text) VALUES (new.id, new.text);
  END`,

  `CREATE TRIGGER turns_ad AFTER DELETE ON turns BEGIN
    INSERT INTO turns_fts(turns_fts, rowid, text) VALUES('delete', old.id, old.text);
  END`,

  `CREATE TRIGGER turns_au AFTER UPDATE OF text ON turns BEGIN
    INSERT INTO turns_fts(turns_fts, rowid, text) VALUES('delete', old.id, old.text);
    INSERT INTO turns_fts(rowid, text) VALUES (new.id, new.text);
  END`,

  `CREATE TABLE usage_events (
    id             TEXT PRIMARY KEY,
    session_id     TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    member_id      TEXT,
    is_private     INTEGER NOT NULL DEFAULT 0,
    ts             TEXT NOT NULL,
    day            TEXT NOT NULL,
    month          TEXT NOT NULL,
    harness        TEXT NOT NULL,
    provider       TEXT,
    model_raw      TEXT NOT NULL,
    model          TEXT NOT NULL,
    project        TEXT,
    machine        TEXT,
    input_uncached INTEGER NOT NULL DEFAULT 0,
    cache_read     INTEGER NOT NULL DEFAULT 0,
    cache_write    INTEGER NOT NULL DEFAULT 0,
    output         INTEGER NOT NULL DEFAULT 0,
    reasoning      INTEGER NOT NULL DEFAULT 0,
    cost_usd       REAL,
    CHECK (is_private = 0 OR (session_id IS NULL AND project IS NULL))
  )`,
  `CREATE INDEX usage_session ON usage_events (session_id)`,
  `CREATE INDEX usage_month   ON usage_events (month, harness, model)`,
  `CREATE INDEX usage_day     ON usage_events (day)`,

  `CREATE TABLE usage_daily (
    day            TEXT NOT NULL,
    month          TEXT NOT NULL,
    member_id      TEXT NOT NULL DEFAULT '',
    harness        TEXT NOT NULL,
    model          TEXT NOT NULL,
    project        TEXT NOT NULL DEFAULT '',
    machine        TEXT NOT NULL DEFAULT '',
    call_count     INTEGER NOT NULL DEFAULT 0,
    input_uncached INTEGER NOT NULL DEFAULT 0,
    cache_read     INTEGER NOT NULL DEFAULT 0,
    cache_write    INTEGER NOT NULL DEFAULT 0,
    output         INTEGER NOT NULL DEFAULT 0,
    reasoning      INTEGER NOT NULL DEFAULT 0,
    cost_usd_exact REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (day, member_id, harness, model, project, machine)
  )`,
  `CREATE INDEX usage_daily_month ON usage_daily (month, harness, model)`,

  `CREATE TABLE mcp_events (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    ts                  TEXT NOT NULL,
    day                 TEXT NOT NULL,
    month               TEXT NOT NULL,
    member_id           TEXT,
    harness             TEXT,
    model               TEXT,
    tool                TEXT NOT NULL,
    mode                TEXT,
    ok                  INTEGER NOT NULL,
    error_code          TEXT,
    rows_returned       INTEGER NOT NULL DEFAULT 0,
    rows_read           INTEGER NOT NULL DEFAULT 0,
    duration_ms         INTEGER NOT NULL DEFAULT 0,
    consecutive_search  INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE INDEX mcp_events_month ON mcp_events (month, harness, tool)`,
  `CREATE INDEX mcp_events_day   ON mcp_events (day)`,
];
