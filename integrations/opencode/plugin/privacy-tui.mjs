export default {
  id: "librarian-capture.tui",
  setup(ctx) {
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "librarian.private",
          title: "Toggle Librarian privacy for this session",
          slash: { name: "librarian-private" },
          run: async () => {
            const { sessionID } = ctx.ui.router.current();
            try {
              if (!/^ses_[a-zA-Z0-9_-]+$/.test(sessionID)) throw new Error();
              await ctx.client.session.shell({
                sessionID,
                command: `env CODEX_THREAD_ID= CLAUDE_CODE_SESSION_ID= ANTIGRAVITY_CONVERSATION_ID= OPENCODE_SESSION_ID= LIBRARIAN_OPENCODE_SESSION_ID=${sessionID} librarian private`,
              });
            } catch {
              ctx.ui.toast.show({
                message: "The Librarian could not change privacy for this session.",
                variant: "error",
              });
            }
          },
        },
      ],
    }));
  },
};
