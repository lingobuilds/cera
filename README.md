# cera

**Warm memory tablets for all your AI agents.**

*cera* (Latin for the ancient Roman wax writing tablet — warm to inscribe, cool to seal, reusable without bloat) is an ultra-lightweight, local-first shared memory layer for **Claude Code, Claude Desktop, Codex, Cursor, Antigravity, Gemini CLI, Windsurf**, and any MCP-compatible agent.

Each project has a **wax tablet** (`~/.cera/tablets/*.md`) with a short active section and a searchable archive.

**94.6% fewer MCP tokens in a repeated-read benchmark.** Over ten checks of one project with two updates, Lite briefs used **569 tokens** compared with **10,448** for fetching the map and opening the tablet each time. [See the workload and all four strategies](#measured-token-cost).

![Cera Console — Memory workspace](docs/console-memory.png)

![Cera Console — 7-agent orbit](docs/console-agents.png)

---

## Measured token cost

We measured four ways to read the same Cera project in a Turkish sandbox with 30 projects and 12 tasks. The test checked the preference, latest decision, first assigned task and two updates. A brief returns selected context. Open the tablet when you need more detail.

| Strategy | First check | 10 checks | 10 checks + 1 save |
|---|---:|---:|---:|
| Map + open every time | 1,459 | 10,448 | 10,487 |
| Map every time, open on revision change | 1,459 | 5,686 | 5,727 |
| Standard brief + changes | 612 | 912 | **952** |
| Lite brief + changes | **269** | **569** | 1,120 |

Each cell is the median of three runs with `o200k_base`. Counts include tool definitions, names, JSON arguments and text replies. Lite used **90.0% fewer tokens** than revision-aware map + open for ten checks. Standard cost less when the client also saved a note because Lite had to load the remaining tools.

Run `npm run build` and then `node scripts/measure-memory.mjs` three times from a source checkout. Random IDs cause small variations. [Raw runs and scale checks](CERA-SANDBOX.md) are available in Turkish. Small projects can cost less to read directly.

**Your usage.** The console and `cera doctor` count arguments and replies from successful MCP calls locally, excluding tool schemas and protocol envelopes. The all-time savings percentage estimates a full-memory alternative using assumed costs. Neither number measures provider billing, quota or client caching.

---

## Batches, change checks and optional semantic search

- Pass an array of 1–128 strings as `text` to `cera_save` for one tablet. The whole batch commits under one lock. Each string gets a revision and an ID in input order. A repeated batch appends again. Single-note retry handling is unchanged.
- Use `cera_map({tablet, agent, q: [id1, id2]})` to fetch full notes by bare ID, including archived notes. The reply contains `rev`, ordered `items` (null for missing IDs) and a `watch` handle for named agents. Keep the IDs and original items.
- Poll `cera_map({agent, q: watch, since: rev})` only while the prior data is available. `=` means unchanged. Otherwise update the revision and apply `delta` by zero-based index or replace the list with `items`. This checks only those IDs. Use the tablet brief for new notes. Omit `since` to reload the full list. After a restart or eviction from the 64-entry server cache, resend the original tablet and IDs.
- Normal searches give previews and references. An exact match past the preview returns the source. For a complete note use `q: "tablet#id"`. Rewritten tablets carry a SHA-256 checksum over metadata, notes and tasks. New archive rows carry individual checksums. Changing protected text by hand can prevent reads. Legacy rows without checksums remain readable. Checksums detect changes and do not repair missing data.
- Optional CPU search uses [multilingual MiniLM](https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2). Run `python3 scripts/install-embeddings.py` (or `py -3.14 scripts/install-embeddings.py` on Windows) once. The installer downloads and verifies the model and creates an isolated Python environment in `~/.cache/cera/minilm`. Set `CERA_MODEL_DIR` for a different trusted installation directory. Use `q: "~how do I reset my password?"` to rank by meaning plus keyword relevance. The model scores the full note in overlapping 128-token windows and keeps the best match. Plain search and ID reads still cover the full text. The local `minilm-v1.sqlite` cache in the Cera home contains content hashes and vectors shared by processes, including older versions until the cache is cleared. Treat it as private. Model errors and timeouts return labeled keyword results. Inference uses no network.

See [comparison and scale results](CERA-COMPARISON.md) (Turkish). Run `node scripts/scale-memory.mjs` after building for the seven-client check.

## Optional encrypted storage

Run `cera encrypt <new-home> <new-key-file>` from a plaintext home with other writers paused. Choose a new directory and a new file in an existing private directory outside both homes. This copies tablets, tasks and archives. The source, prior logs and backups remain untouched. The copy starts with fresh usage statistics and activity.

Back up the key separately. Losing it makes the encrypted data inaccessible. Set `CERA_HOME` to the new directory and `CERA_KEY_FILE` to the absolute key file path in every client, then restart and verify the copy. Never share the key or put it in a project. Encrypted backups require the same key. See [storage limits](SECURITY.md).

## Storage and recovery

- Use `cera backup <new-directory>` to export active tablets, tasks and archives. Each tablet is locked separately. Pause writers for a single point in time. Metrics, caches and agent settings are excluded.
- Use `cera restore <backup> <new-home>` with a trusted backup. Restore checks the manifest and refuses existing destinations. Only use the new directory as `CERA_HOME` after the command succeeds. A failed operation may leave an incomplete directory. Keep the original files.
- Non-ASCII names get a readable prefix and stable suffix. Use the returned ID for links. Older IDs remain accessible by their exact stored name. Review earlier collisions manually before separating mixed notes.
- Activity rotates at 4 MiB with one previous file. Lifetime metrics keep existing agents and group additional names after 256 under `(other)`. Cera indexes keywords, links and note references in \`.search\`. The first search reads the archive. Later searches check file metadata and inspect matching blocks of up to 32 notes. An archive change rebuilds its index. Common terms may match every block. Semantic ranking still examines all candidate notes. Encrypted homes also encrypt their indexes.

## Sync two devices

Run `cera sync <ssh-host>` to merge the memory of this device with another one, for example a laptop and a server. Cera must be installed on both, and `ssh <ssh-host>` must work. Nothing else runs in between, and both devices keep working offline. Sync runs only when you start it.

- Notes from both sides are kept. A note that one device resolved or archived becomes archived on the other.
- A task finished on one device is finished on both. If two agents claimed the same task, the first claim stays and the report says so.
- When both devices changed a title or summary, the newer one wins. Slots stay per device.
- A tablet deleted on one device is deleted on the other, unless it changed there since the last sync. The first sync never deletes. Deleting more than half of a home needs `--allow-deletes`.
- `cera sync <ssh-host> --dry-run` lists the changes without making them.
- Before a sync changes a home, it backs that home up to `sync/backups` and keeps the last three. These backups can contain notes you deleted later.
- If the server cannot find `cera`, pass its full path with `--remote-cera`.

Encrypted homes are not supported yet. A damaged tablet stops the sync on both sides.

## Quick Start (1-time setup)

```bash
# Download the prebuilt v0.1.2 release tarball and install globally
# (On Windows PowerShell 5.1, use `curl.exe -fLO ...`)
curl -fLO https://github.com/lingobuilds/cera/releases/download/v0.1.2/cera-memory-0.1.2.tgz
npm install -g ./cera-memory-0.1.2.tgz

# 1. Auto-detect and link all installed AI agents (offers to open the console)
cera init

# 2. Open the visual Cera Console anytime in your browser
cera ui

# 3. Check linked agents & token savings in the terminal
cera doctor
```

*(From source: `git clone https://github.com/lingobuilds/cera.git && cd cera && npm install && npm run build && npm link`, then run `cera init` / `cera ui`.)*

Linked clients launch `cera mcp` over stdio. A separate background service is optional. Run `cera ui` to inspect memory, test configurations or view estimates. Restart an existing MCP session or console after updating its code to load the new version.

---

## How It Works

### 1. Choose how much to read
- **Brief** · For a known project use `cera_map(agent,tablet)` or `cera map --tablet checkout --agent codex`. The brief shows recent preferences, status, selected notes and one addressed task. Sealed tablets stay sealed.
- **Changes** · In the same MCP session pass the last brief revision as `since` only when the previous context is still available. Cera compares current state to its last read for that agent and tablet. After a restart, a missed revision or eviction from the 32-entry cache, expect a new brief marked `RESET`. Large changes also return a brief. Use a full read for detail.
- **Search** · Global search combines keywords with a limited local Turkish/English synonym list. Synonyms match whole words. Add `q` to a tablet request or use `cera map --tablet checkout --q payment` for broader developer concepts and two results per page. Record IDs and explicit links stay exact.
- **Lite** · `cera mcp --lite` or `cera init --agents cursor --lite --no-open` starts with just `cera_map`. Call it with `full: true` and refresh the tool list for the other three tools. Use the default four-tool mode for clients with static lists or frequent writes. Re-linking updates configuration and managed instructions. Existing installations keep their settings until explicitly changed.
- **Warm map** · `cera_map` returns up to 960 characters per index page, prioritizing recent profile preferences and alternating addressed tasks with project summaries. Cold projects and sealed tablets stay off the default index. Repeat the same call with `page: 2` when it says `MORE: page=2`. CLI users can pass `--page 2`. Pages reflect current data and may shift after writes.
- **One tablet** · `cera_open` budgets 1,600 characters for the summary and active note previews. Notes retain the full trimmed text. Previews show up to 220 characters per note. Use `cera_map(q="tablet#id")` for the complete record. Headers, a task preview and the optional 15 archived notes add to the response. To see all open tasks for a tablet, pass just its ID to `cera_handoff` or run `cera handoff <tablet>`.
- **Overflow** · Older facts move to `~/.cera/archive/<tablet>.jsonl` first. Next steps take priority over older decisions, but even next steps can overflow. Use a handoff for work that must stay in the recipient's queue.
- **Source lookup** · Save a note mentioning `[[checkout]]` and search for `[[checkout]]` to find explicit references across projects. A save returns a reference such as `api#0123456789ab`. Use that exact string in the console search, `cera map --q` or `cera_map(q)` to retrieve the stored record even after archival. Search results also support paging.

### 2. Thermal Memory
- Unsealed tablets with slots, pins or open handoffs stay **hot (65–100°)**.
- Untouched tablets cool exponentially (7-day half-life) and drop off the map below `15°`.
- Explicit `cera_open()` or **Reheat** warms any cold tablet back up instantly.

### 3. Safe Cross-Agent Collaboration
- Saves append notes. A new summary can replace a previous summary. Resolving a note moves it to the archive.
- The console note editor, CLI and named MCP writers reuse the last note ID for an identical consecutive retry within 60 seconds. Changes to kind, author or summary, explicit resolutions and intervening writes remain separate.
- **Ownership** · Pass `tablet`, `id`, `from` and `stage` to `cera_handoff`. Use `received` or `working` to claim an open task, `release` to return it, and `doneId` with `from` to finish. Re-link and restart clients to bind their MCP sessions to the configured agent ID. Custom launches can use `cera mcp --agent codex`. Unbound sessions self-report names. Only the local console can override an assignment through the UI. Shared filesystem access still requires trust.
- Per-tablet file locks serialize concurrent writes. The sandbox test exercises seven separate MCP processes.
- **Optimistic revision diffs (`rev`)** return other agents’ newer active entries when the caller supplies its last seen revision to `cera_save`.
- **Handoffs** · Tasks appear on the recipient's map until completed or sealed. Use the same agent name when reading the map. Delivery depends on the recipient reading the relevant page. Tasks accept up to 4,096 UTF-16 units after whitespace normalization. The task list returns full text. Each tablet retains the latest ten completed tasks.
- **Sealing** · Sealing hides a tablet from the default map. Explicit search still includes it. Opening a tablet through MCP or the CLI unseals it. Clients sharing a Cera home share access.

---

## Only 4 MCP Tools

| Tool | Purpose |
|---|---|
| `cera_map` | Read the index, resume a project, check changes or search. In lite mode pass `full: true` to enable the other tools. |
| `cera_open` | Open and warm a single tablet (optional cold archive tail) |
| `cera_save` | Append one note or a batch of the same kind (optional `resolveId` to archive finished notes) |
| `cera_handoff` | Assign, list, claim, release or complete tasks |

---

## Supported Agents

`cera init` auto-detects and safely links (with clean `cera unlink` support; `.cera.bak` keeps the original file, `.cera.latest.bak` the version before the latest change):

- **Claude Code** (`~/.claude.json` + `~/.claude/CLAUDE.md`)
- **Claude Desktop** (`claude_desktop_config.json`)
- **Codex** (`~/.codex/config.toml` + `~/.codex/AGENTS.md`)
- **Cursor** (`~/.cursor/mcp.json` + `~/.cursor/rules/cera.mdc`)
- **Antigravity** (`~/.gemini/config/mcp_config.json` + `~/.gemini/GEMINI.md`)
- **Gemini CLI** (`~/.gemini/settings.json` + `~/.gemini/GEMINI.md`)
- **Windsurf** (`~/.codeium/windsurf/mcp_config.json`)

Plus standard stdio MCP & CLI (`cera map`, `cera open`, `cera save`, `cera handoff`) for any other tool.

---

## License

MIT
