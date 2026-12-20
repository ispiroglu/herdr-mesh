# DESIGN

Why herdr-mesh is shaped the way it is, and which claims behind that shape have
actually been checked.

## Position

herdr exposes 103 JSON API methods over a Unix socket plus a matching CLI. Several
other herdr MCP servers mirror that surface one-to-one — 92 tools, one per method.
That is the worst available answer for context economy: every tool definition is
rent paid on every request, before the model has read a single result.

herdr-mesh takes the other position. A curated surface, sized to what an
orchestrating agent actually does: discover siblings, hand work over, wait for it,
read the result back. Tools are added when supervision needs them, not for parity.

The consumer is a coding agent running *inside* a herdr pane, coordinating its
siblings — not a human, and not a remote client driving herdr from elsewhere.

## Verified findings

Checked against herdr 0.9.5 for the CLI surface, and — by the original author —
against a live multi-agent session on herdr 0.9.0. Recorded here because each one
cost something to learn.

### The CLI help text is incomplete

`herdr`'s usage strings disagree with each other. In 0.9.5 the `herdr agent` group
lists `agent read ... --source ...|detection` while the bare `herdr agent read`
usage omits it; `herdr pane` does the opposite for `pane read`. Both subcommands
accept `detection` — probing `--source bogus` fails with `invalid read source`, so
the source is validated before the server is reached. Confirm a command by running
it with no arguments — a usage line means it exists, falling back to the group
listing means it does not. This is the single most useful habit when working on this project;
the alternative is silent drift as herdr evolves.

### Detection beats the viewport for agent state

`agent read --source visible` returns whatever is in the user's viewport, so a
human scrolling the target pane changes what an agent reads. `--source detection`
is the bottom-buffer slice herdr's own detector inspects and is scroll-independent.
herdr's own guidance is explicit that the visible viewport must not be used for
agent status for this reason.

### `idle` and `done` both mean ready

They differ only in whether the server considers the completion *seen* — focus
marks an agent seen, reads do not. Waiting on `idle` alone can therefore hang for
a full timeout against an agent that finished and reported `done`. `--until` is
repeatable, so waiting on both is one flag rather than a retry loop.

### Detection cannot tell you what an agent is asking

A matched detection rule carries an id, a priority, a region and a state — but no
captured text. So `blocked` is a reliable boolean, while the question being asked
and its options are not available, and recovering them would mean building a
second detection system. Worth knowing before designing any triage feature.

### Transcripts are cheaper and truer than screens

Where an agent integration is installed, herdr receives the agent's on-disk
session path and stores it for resume. Measured on a live session, reading a
sibling agent:

| Source | Cost | Fidelity |
|---|---|---|
| Viewport read | ~723 tokens | clipped mid-sentence, plus UI chrome |
| Session transcript | ~382 tokens | the complete assistant turn, clean prose |

The fidelity difference matters more than the token difference: the transcript
returns the whole message, the screen returns whatever fits in the pane. Note the
dependency — integrations are not installed by default, and the path cannot be
safely guessed from the pane's working directory, because two agents working in
one repository share a project directory.

### Cursors are mostly unavailable

Three different revision counters are easy to conflate, and the one returned by
`pane read` is hardcoded to zero. Treat resumable output cursors as unavailable
for now rather than building on them.

## herdr-core (`hc`) runtime adapter

Verified against **herdr-core 0.1.23** (`hc 0.1.23`) on 2026-12-20, next to the
original herdr 0.9.5 CLI path. `HERDR_MESH_RUNTIME=hc|herdr` selects the adapter;
unset, the mesh keeps `herdr` when that binary exists and falls back to `hc` only
when `herdr` is absent and `hc server status` exits 0. The herdr argv is built
unchanged and translated centrally (`src/hc.ts#translateHerdrToHc`), so the 38
existing tools and their exact-argv tests stay as they were.

| herdr 0.9.5 argv | herdr-core 0.1.23 argv | mapped detail |
|---|---|---|
| `agent list` / `pane list` | `hc ls --json` | terminal list; `--workspace` refused (no workspaces) |
| `agent get T` / `pane get T` | `hc get T --json` | `pane_id` → `address` |
| `agent read T --source S --lines N` | `hc read T --lines N` | `--source` and `--format` ignored (hc has no read sources) |
| `agent prompt T text [--wait --until X --timeout ms]` | `hc send T text [--wait] [--timeout s] --json` | `--until` dropped; hc waits for the turn the send started and reports the status word |
| `agent wait T --until X --timeout ms` | `hc wait T [--timeout s] --json` | `--until` dropped; timeout ms → whole seconds |
| `pane run P cmd` | `hc send P cmd --json` | paste + Enter |
| `pane wait-output P --match X --timeout ms` | `hc wait P --output X [--timeout s] --json` | `--regex`, `--source`, `--lines`, `--raw` refused/ignored; `--output` is plain text |
| `agent send-keys T …` / `pane send-keys P …` | `hc keys T … --json` | key names already normalized to `ctrl+c`/`esc` form |
| `pane close P` | `hc kill P --json` | |
| `agent start name --kind K …` | `hc run --bg --name N --cwd D --label k=v --json K …` | handled in `herdr_agent_start`; kind map `agy` → `antigravity`; `pane_id`/`split`/`workspace` refused |
| `pane send-text` | **refused** | hc has no text-without-Enter primitive (`hc send` always submits) |
| `tab *`, `workspace *`, `session *`, `integration *`, `agent rename/focus`, `pane split/rename` | **refused** | no herdr-core equivalent; error names the gap |

A few more hc facts that shaped the code:

- **`doc.get`/`doc.set` have no CLI subcommand.** `hc doc` is an unrecognized
  subcommand; documents are reached through `hc connect --json` (one JSON-RPC
  request per child, see `rpcHc`). The task queue (`mesh.queue`) is built on that,
  with `doc.set` version compare-and-swap retried on `conflict` and idempotency
  keys on enqueue.
- **`hc send`/`wait` `--timeout` is seconds**, not milliseconds. Verified with
  `hc send --help`; translation rounds ms up to whole seconds (≥1).
- **`--force` is never emitted.** `hc send` refuses a blocked program unless
  `--force`; mesh translation has no path that produces it, so a blocked agent
  stays blocked and is routed to a human.

Worktree tools (`herdr_worktree_create|list|remove`) shell out to local `git
worktree` (hc has no git API). They never pass `--force`, never delete branches,
refuse the main worktree, refuse dirty trees unless `clean=true`, and with
`clean=true` still let unforced git refuse a dirty tree; the error carries the
`git status --porcelain` evidence.

## Constraints

These encode how herdr itself behaves, and hold regardless of what a caller asks.

- **Never auto-answer an approval prompt.** herdr refuses to prompt a `blocked`
  agent on purpose — approval is a trust decision. Surface it to a human.
- **A stall does not prove nothing was sent.** After `agent_prompt_stalled` or a
  timeout, read before retrying; re-prompting can hand the same task over twice.
- **Never move the human's focus** unless the caller explicitly asked for it.
- **Pane ids are not stable.** A pane moved across workspaces is issued a new id.
  Resolve immediately before use; never cache one.
- **Bound every read.** No tool should return unbounded text, and truncation
  should always be visible to the caller.

## Possible directions

Not built. Recorded so the shape of the project stays legible.

- A projected, diffable fleet roll-up. `agent.list` returns roughly a dozen fields
  per agent unconditionally; a supervisor needs about six, and the difference
  compounds with pane count.
- A multiplexed wait returning the first agent that needs attention, rather than
  one blocking call per agent.
- Reading structured turns from the session transcript, with the screen as fallback.
- Worktree fan-out and fan-in, for running variants in parallel and comparing them.
  Phase 1 added isolated worktrees (`herdr_worktree_*`) and the `mesh.queue` task
  family; fan-out harvesting is still open.

The first two want a persistent socket connection for `events.subscribe`, which
the current CLI shell-out transport cannot provide. Design new code so the
transport can be swapped underneath.
