export declare const PRIVATE_ON: "[librarian:private=on]";
export declare const PRIVATE_OFF: "[librarian:private=off]";
export declare const MAX_TOOL_ARGS_CHARS: number;
export declare const MAX_TOOL_FAILURE_DETAIL_CHARS: number;
export declare const MAX_TOOL_SUCCESS_DETAIL_CHARS: number;
export declare const DEFAULT_PRIMER_FALLBACK: string;

export declare function isSecretKeyName(key: string): boolean;
export declare function redactSecrets(text: string): { redacted: string; count: number };
export declare function sanitizeArgs(value: unknown, depth?: number): unknown;

export interface ToolBreadcrumbInput {
  toolName: string;
  args?: unknown;
  ok: boolean;
  exitCode?: number | null | undefined;
  stdout?: string | null | undefined;
  stderr?: string | null | undefined;
  error?: string | null | undefined;
  output?: string | null | undefined;
}

export declare function formatToolBreadcrumb(input: ToolBreadcrumbInput): {
  toolName: string;
  toolOk: 0 | 1;
  text: string;
};

export declare function deriveProject(cwd: string | null | undefined): string | null;
/** This machine's Librarian 2.x settings, read from `client.json` (see `loadSettings`). */
export interface LibrarianSettings {
  liveCaptureSince?: number | undefined;
  readonly configured: boolean;
  readonly mcpUrl: string;
  readonly token: string;
  readonly machine: string;
  readonly autoSave: boolean;
  readonly allowPrivateMode: boolean;
}
export declare function clientConfigPath(
  env?: Readonly<Record<string, string | undefined>>,
): string;
export declare function loadSettings(
  env?: Readonly<Record<string, string | undefined>>,
  configPath?: string,
): LibrarianSettings;
export declare function isProjectIgnored(
  cwd: string | null | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): boolean;
export declare function deriveServerUrl(
  mcpUrl: string | undefined,
  pathname: string,
): string | null;
export declare function safeSegment(sessionId: string): string;
export interface ServerPolicy {
  allowPrivateMode: boolean;
  orgName?: string | null;
  /** Why private mode is off: the shelf's org policy, or a local override. */
  source?: "org" | "local" | null;
}
export interface EffectivePolicy {
  allowPrivateMode: boolean;
  orgName: string | null;
  source: "org" | "local" | null;
}
export declare const PRIVATE_MODE_REFUSAL: string;
export declare const LOCAL_PRIVATE_MODE_REFUSAL: string;
export declare function privateModeRefusal(policy: ServerPolicy | null | undefined): string;
export declare function applyLocalPolicy(
  settings: Pick<LibrarianSettings, "allowPrivateMode"> | null | undefined,
  policy: ServerPolicy | null | undefined,
): EffectivePolicy;
export declare function defaultStateDir(
  env: Readonly<Record<string, string | undefined>> | undefined,
  harness: string,
): string;
export declare function readServerPolicy(dataDir: string): {
  allowPrivateMode: boolean;
  orgName: string | null;
};
export declare function writeServerPolicy(dataDir: string, policy: ServerPolicy): void;
export declare function privateModeBanner(policy: ServerPolicy | null | undefined): string;
export declare function pruneOldCursors(
  dataDir: string,
  maxAgeMs?: number,
  keepId?: string | null,
): void;
export declare function logSidecar(
  dataDir: string,
  sessionId: string | undefined,
  message: string,
): void;

export interface CapturedTurnInput {
  /** Internal pairing timestamp. Empty when the corresponding call is missing. */
  callTs?: string | undefined;
  seq?: number | undefined;
  role: "user" | "assistant" | "tool" | "compaction";
  text: string;
  ts?: string | undefined;
  tool_name?: string | undefined;
  tool_ok?: boolean | 0 | 1 | null | undefined;
  truncated?: boolean | undefined;
}

export interface CapturedTurnOut {
  seq: number;
  role: "user" | "assistant" | "tool" | "compaction";
  text: string;
  ts?: string | undefined;
  tool_name?: string | undefined;
  tool_ok?: 0 | 1 | undefined;
}

export interface CapturedUsageInput {
  id: string;
  model: string;
  provider?: string | undefined;
  ts?: string | undefined;
  input_uncached?: number | undefined;
  cache_read?: number | undefined;
  cache_write?: number | undefined;
  output?: number | undefined;
  reasoning?: number | undefined;
  cost_usd?: number | null | undefined;
}

export interface CapturedUsageOut {
  id: string;
  model: string;
  provider?: string | undefined;
  ts?: string | undefined;
  is_private?: true | undefined;
  input_uncached: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  cost_usd?: number | undefined;
}

export declare function privacyHistory(
  env: Readonly<Record<string, string | undefined>>,
  harness: string,
  id: string,
): number[];
export declare function togglePrivacy(
  env: Readonly<Record<string, string | undefined>>,
  harness: string,
  id: string,
): boolean;
export declare function privacyConfirmation(active: boolean): string;
export declare function createPrivateTracker(opts?: {
  history?: readonly number[];
  liveCaptureSince?: number | undefined;
  startPrivate?: boolean | undefined;
  startTurnSeq?: number | undefined;
  allowPrivateMode?: boolean | undefined;
}): {
  observeTurn(turn: CapturedTurnInput): void;
  observeUsage(usageEvent: CapturedUsageInput, anonymous?: boolean): void;
  isPrivate(): boolean;
  result(): {
    publicTurns: CapturedTurnOut[];
    publicUsage: CapturedUsageOut[];
    privateUsage: CapturedUsageOut[];
    endPrivate: boolean;
    endTurnSeq: number;
  };
};

export interface V2PublicDeltaPayload {
  conv_id: string;
  harness: string;
  seq: number;
  turns: CapturedTurnOut[];
  usage?: CapturedUsageOut[] | undefined;
  ended?: true | undefined;
  project?: string | undefined;
  machine?: string | undefined;
}

export interface V2PrivateUsageDeltaPayload {
  harness: string;
  is_private: true;
  turns: [];
  usage: CapturedUsageOut[];
  machine?: string | undefined;
}

export declare function buildV2Deltas(input: {
  convId: string;
  harness: string;
  seq: number;
  project?: string | null | undefined;
  machine?: string | null | undefined;
  ended?: boolean | undefined;
  hasPriorPublic?: boolean | undefined;
  publicTurns: CapturedTurnOut[];
  publicUsage: CapturedUsageOut[];
  privateUsage: CapturedUsageOut[];
}): {
  publicPayload: V2PublicDeltaPayload | null;
  privateUsagePayload: V2PrivateUsageDeltaPayload | null;
};

export interface PostDeltaAck {
  ok: boolean;
  status: number;
  body: unknown;
}

export declare function postDelta(
  url: string,
  payload: unknown,
  token: string,
  fetchImpl?: typeof fetch,
): Promise<PostDeltaAck>;

export declare function fetchPrimer(
  settings: Pick<LibrarianSettings, "mcpUrl" | "token"> | null | undefined,
  fetchImpl?: typeof fetch,
): Promise<string>;

export declare function probeShelfPolicy(
  settings: Pick<LibrarianSettings, "mcpUrl" | "token"> | null | undefined,
  fetchImpl?: typeof fetch,
): Promise<{ reachable: boolean; allowPrivateMode: boolean; orgName: string | null }>;

export declare function resolveAllowPrivateMode(
  settings: Pick<LibrarianSettings, "allowPrivateMode"> | null | undefined,
  cachedServerAllow?: boolean,
): boolean;
export declare function refreshShelfPolicy(
  settings: Pick<LibrarianSettings, "mcpUrl" | "token" | "allowPrivateMode"> | null | undefined,
  dataDir: string,
  fetchImpl?: typeof fetch,
): Promise<EffectivePolicy>;
export declare function withPolicyBanner(
  text: string | null | undefined,
  policy: ServerPolicy | null | undefined,
): string;

export type CaptureEvent =
  { kind: "turn"; turn: CapturedTurnInput } | { kind: "usage"; usage: CapturedUsageInput };

export declare function readRecords(
  file: string,
  offset?: number,
): Generator<{ entry: unknown; end: number }>;
