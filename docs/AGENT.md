# The chat agent: cost, memory, skills, worker

Code: `core/src/agent/` — `index.js` (the loop), `cost.js` (prices, routing, spend ledger),
`context.js` (digests, trimming, compaction cuts), `skills.js`, `tools.js`, `worker.js`,
`approvals.js`, `prompt.js`. Tests: `core/test/agent.test.js`, `core/test/agent-cost.test.js`.

## Where the money went

Measured from the live database on 2026-11-15 (three chats, 126 model calls, reconstructed
from `chat_api` with Opus 5.5 prices): about **$11.5**, of which

| part | tokens | cost |
| --- | --- | --- |
| cache writes after a pause (the 5-minute cache had expired, so the whole chat was rewritten at 1.25 × input) | 1.38 M | $6.90 |
| other cache writes | 0.27 M | $1.34 |
| cache reads | 7.86 M | $1.57 |
| output | ~84 k | $1.67 |

The Telegram chat alone was ~$8: 75 calls averaging 95 k input tokens (the last one 186 k),
because compaction only started at 300 k and every old tool result (feeds, market data output,
24 KB skill pages) and every old reasoning block stayed in the transcript.

## What changed

- **Routing** (`agent.router`: `auto` default, `fast`, `chat`). Auto sends short routine messages
  to the background model (`claude-fable-5-2`, effort low) and anything about money, settings,
  launches, research, addresses, long or multi-step work to the chat model. If the fast model
  calls a money/settings/launch/vault/shell/delegate tool, that step is thrown away unrun and
  the chat model redoes it; a fast turn past 4 tool rounds moves to the chat model.
- **Daily cap** (`agent.dailyCapUsd`, 0 = off). Every call is priced into `agent_usage`
  (RPC `agent.spend`). At the cap every turn uses the fast model and nothing escalates.
- **Cold-cache trimming** (`agent.trimHistory`, on). When this chat's cache for the model about
  to answer has expired, the transcript is rewritten anyway, so old tool results become short
  digests and all old reasoning blocks are dropped (removing all of them is allowed by the
  API's history check). Inside a warm turn the history stays append-only.
- **Early compaction** (`agent.compactAtTokens`, 50 k). Older turns are summarised by the fast
  model; the last two owner turns are kept with reasoning removed. The summary is the first
  block and carries a cache breakpoint.
- **Cache breakpoints**: system prompt (covers the tools), the summary, the end of the previous
  request, the newest block.
- **Web tools**: the basic `web_search_20250305` / `web_fetch_20250910` whenever the fast model
  may answer (Haiku 5.5 is not listed for the dynamic-filtering versions; one chat keeps one
  tool list for both models). Pinned to the chat model, the `_20260209` versions are used.

Scripted test (`agent-cost.test.js`, 30 Telegram messages an hour apart, each reading a 12 KB
feed): old policy 4.24 M input tokens / est. $11.45; trimming + early compaction alone $3.25;
with routing $0.40. A warm 16-turn chat now compacts once and no request passes ~50 k.

## Memory

Memory is never pasted into the prompt. `memory_search` returns top-k digests (FTS5 OR-match,
bm25 ranked with importance; filters for kind, segment, mint, wallet); `memory get` reads one
in full. An owner turn carries a one-line "recent lessons" note only when the newest lessons
changed since that chat last saw them. `memory` action `search` still works (same digests).

## Skills

The prompt lists each enabled skill as id + one line. `skill_load` returns a short skill whole;
a long one returns its introduction and a numbered outline, then sections by number or heading
words (8 k character pages). Market data setup sections (install, key, config, rate limits) are marked
skip. Skills are text only: market data commands still go through the `gmgn` tool's read-only groups,
the trade skills stay locked, and no skill can unlock a tool or an approval.

## Sandboxed worker (`agent.sandbox`, off)

`delegate { task, context?, files? }` runs a sub-agent (fast model by default,
`agent.sandboxModel`) with a token budget (`agent.sandboxBudgetTokens`) and a time limit
(`agent.sandboxTimeSec`). Its tools: `ws_list/ws_read/ws_write` (relative workspace paths only;
absolute, `~`, `..` and symlinks leading out are refused), read-only `market`, `intel_read`,
`gmgn`, `memory_search`, `memory_read`, `skill_load`, and `image` / `speech` only while
`ctx.services.openrouter` is enabled. No shell, AppleScript, typing, settings, trades, launches,
vault, wallet tracking or approvals. Its cost is recorded as kind `worker`.

## Approvals

Every money and key path is gated exactly as before (live-mode gate, launch settings and
proposals, vault authority, locked trade skills, owner-only settings namespaces).
`agent.autoApproveReadOnly` (on) lets one sandboxed shell command run without asking when it
only reads inside the workspace: a known read-only program (ls, cat, grep, find, git status …),
no `; & | < > $ \` \\`, no absolute, `~` or `..` paths, no writing flags (`find -delete/-exec`,
`sort -o`, `git` other than read subcommands), no network. Everything else still asks.
