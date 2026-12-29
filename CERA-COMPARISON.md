# Cera v0.1.1 · Token savings and scale tests

## How much does it cost to check the same project repeatedly?

**Over 10 checks, Cera Lite used 569 MCP tokens instead of 10,448, a 94.6% reduction.** The baseline fetched the map and opened the tablet on every check using the same version of Cera. Compared with fetching the map every time and opening the tablet only on the first check or after a revision change, Lite used **90.0% fewer tokens**.

The Turkish-language test environment contained 30 projects and 12 tasks. The script checked one project 10 times, updating a decision before checks 4 and 8. It verified that the first response included the preference, latest decision and first assigned task. It also checked that subsequent responses reflected both updates.

| Strategy | First check | 10 checks | 10 checks + 1 save |
|---|---:|---:|---:|
| Map + open every time | 1,459 | 10,448 | 10,487 |
| Map every time, open on revision change | 1,459 | 5,686 | 5,727 |
| Standard brief + changes | 612 | 912 | **952** |
| Lite brief + changes | **269** | **569** | 1,120 |

Each cell shows the median token count across three runs. The 10 checks include the first check. To calculate savings, divide the difference between the two medians by the baseline median. For example, `(10,448 − 569) / 10,448 × 100 ≈ 94.6%`.

Briefs contain less detail than full reads. When the client also saved a note, standard mode used fewer tokens because Lite had to reload the tool list to access the remaining tools.

The counts use `o200k_base` and include tool lists, tool names, JSON arguments and text replies. The test did not measure the model's generated response, billing or quota usage.

[Raw results from all three runs](CERA-SANDBOX.md) · [Measurement script](scripts/measure-memory.mjs) · [v0.1.1 source code](https://github.com/lingobuilds/cera/tree/v0.1.1)

To reproduce the results, run `npm ci` and `npm run build` in a v0.1.1 checkout. Then run `node scripts/measure-memory.mjs` three times without arguments. Random record IDs can cause small variations.

## Watching unchanged notes with seven clients

Each of seven MCP clients first fetched its own set of 12 notes by ID. The notes stayed unchanged for the next nine checks. The [scale test script](scripts/scale-memory.mjs) included the initial read in both totals. For full reads, it counted the measured cost of a response without a revision nine more times. For watches, it made nine actual calls with `since` and verified that each returned `=`.

| Notes verified | Archived | Full reads (tokens) | Watches (tokens) | Read savings |
|---:|---:|---:|---:|---:|
| 100/100 | 84 | 24,990 | 4,794 | 80.8% |
| 1,000/1,000 | 985 | 24,961 | 4,810 | 80.7% |
| 10,000/10,000 | 9,986 | 24,878 | 4,763 | **80.9%** |

The totals cover reads across all seven clients and exclude writes and tool schemas. The script verified the ID, text and revision of every note. All local automated tests for v0.1.1 also passed (**55/55**).

To reproduce the scale test, run `node scripts/scale-memory.mjs` after building.
