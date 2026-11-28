// Shared in-conversation private-mode contract (`[librarian:private=on|off]`, rethink D11).
//
// Mentioning the literal on-marker anywhere in a turn pauses automatic capture
// from that point forward until a later turn contains the off-marker (per
// docs/slash-commands.md). Both `/toggle-private` and the `session/event`
// capture listener share one `PrivateModeRegistry` instance per plugin mount.

export const PRIVATE_ON_MARKER = "[librarian:private=on]";
export const PRIVATE_OFF_MARKER = "[librarian:private=off]";

const MAX_SESSIONS = 500;

/**
 * Scan text for the last occurrence of `[librarian:private=on]` or
 * `[librarian:private=off]`. Returns `"on"`, `"off"`, or `null` if neither
 * appears.
 */
export function scanPrivateMarker(text: string): "on" | "off" | null {
  const onIdx = text.lastIndexOf(PRIVATE_ON_MARKER);
  const offIdx = text.lastIndexOf(PRIVATE_OFF_MARKER);
  if (onIdx === -1 && offIdx === -1) return null;
  return onIdx > offIdx ? "on" : "off";
}

export class PrivateModeRegistry {
  private readonly states = new Map<string, boolean>();

  isPrivate(sessionId: string): boolean {
    return this.states.get(sessionId) === true;
  }

  set(sessionId: string, active: boolean): void {
    if (this.states.has(sessionId)) {
      this.states.delete(sessionId);
    } else if (this.states.size >= MAX_SESSIONS) {
      const oldest = this.states.keys().next().value;
      if (oldest !== undefined) this.states.delete(oldest);
    }
    this.states.set(sessionId, active);
  }

  toggle(sessionId: string): boolean {
    const next = !this.isPrivate(sessionId);
    this.set(sessionId, next);
    return next;
  }

  delete(sessionId: string): void {
    this.states.delete(sessionId);
  }
}
