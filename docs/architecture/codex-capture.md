# Codex rollout capture

The CLI ships the same record decoder as the Codex hooks. Both read complete UTF-8 JSONL records. Live capture waits for the newline before advancing. Import skips a file if it changes during the read, has an unfinished tail or contains malformed JSON. A completed or aborted task can supply a replacement snapshot until another turn begins.

Human text comes from legacy user_message events and newer item_completed UserMessage text blocks. A local digest pairs matching adjacent representations across hook invocations. Two identical prompts in the same format remain separate. User-role response items can include injected context and are ignored. Assistant output_text is retained. Compaction records contribute a boundary only. Tool arguments, file blocks and raw tool results stay out of the archive.

Usage snapshots are compared with the previous cumulative counters. Standalone observations use their byte position for stable retry IDs. The decoder subtracts cache reads from input and splits reasoning from output when the rollout explicitly includes it. Both paths apply the shared privacy tracker before delivery.
