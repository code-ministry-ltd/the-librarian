// Duck-typed Cordis service interfaces shared verbatim by both Aeven (`@aeven/*`)
// and DeepSeek Harness (`@deepseek-ai/dsh-*`). Declaring these locally avoids any
// runtime or peer dependency on harness-specific packages so a single published
// bundle activates cleanly on both harnesses.

export interface CordisAssembleContext {
  readonly scope?: unknown;
  readonly signal?: AbortSignal;
  readonly agent?: CordisAgent;
}

export interface CordisPromptSection {
  readonly name: string;
  readonly order: number;
  readonly text: string | ((context: CordisAssembleContext) => string);
  readonly interpolate?: boolean;
}

export interface CordisSystemPromptService {
  section(section: CordisPromptSection): () => void;
}

export interface CordisTextBlock {
  readonly type: "text";
  readonly text: string;
}

export interface CordisContentBlock {
  readonly type: string;
  readonly text?: string;
}

export interface CordisUserMessage {
  readonly id: string;
  readonly role: "user";
  readonly content: readonly CordisContentBlock[];
  readonly source:
    | { readonly kind: "user" }
    | {
        readonly kind: "plugin";
        readonly plugin: string;
        readonly form?: string;
        readonly summary?: string;
      }
    | { readonly kind: string };
}

export interface CordisAssistantMessage {
  readonly id?: string;
  readonly role: "assistant";
  readonly content: readonly CordisContentBlock[];
  readonly source?: { readonly kind: string };
}

export interface CordisSessionHeader {
  readonly id?: string;
  readonly cwd?: string;
}

export interface CordisSession {
  readonly id: string;
  readonly header?: CordisSessionHeader;
  readonly meta?: CordisSessionHeader;
  readonly cwd?: string;
}

export interface CordisAgent {
  readonly session: CordisSession;
  followup(message: CordisUserMessage): void;
  inject(message: CordisUserMessage): void;
}

export interface CordisCommandInvocation {
  readonly commandId: string;
  readonly agent: CordisAgent;
  readonly rawInput: string;
  readonly attachments: readonly unknown[];
  readonly signal: AbortSignal;
}

export type CordisCommandResult =
  | { readonly kind: "success"; readonly text?: string }
  | { readonly kind: "error"; readonly text: string };

export interface CordisCommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly input?: { readonly hint: string; readonly images?: boolean };
  readonly recordInput?: boolean;
  readonly handler: (
    invocation: CordisCommandInvocation,
  ) => CordisCommandResult | Promise<CordisCommandResult>;
}

export interface CordisCommandRuntime {
  register(definition: CordisCommandDefinition): () => void;
}

export interface CordisSessionEvent {
  readonly seq?: number;
  readonly time?: number;
  readonly type: string;
  readonly data?: unknown;
}
