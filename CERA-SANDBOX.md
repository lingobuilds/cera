# Cera v0.1.1 · Raw token measurements

## Results from three runs

We ran `node scripts/measure-memory.mjs` three times with the same build on Windows using Node.js 24.16.0. Each cell lists total MCP tokens for **the first check / 10 checks / 10 checks plus one save**, in that order.

| Strategy | Run 1 | Run 2 | Run 3 | Median |
|---|---:|---:|---:|---:|
| Map + open every time | 1,459 / 10,448 / 10,487 | 1,458 / 10,439 / 10,477 | 1,463 / 10,471 / 10,510 | 1,459 / 10,448 / 10,487 |
| Map every time, open on revision change | 1,459 / 5,693 / 5,732 | 1,458 / 5,662 / 5,703 | 1,463 / 5,686 / 5,727 | 1,459 / 5,686 / 5,727 |
| Standard brief | 612 / 912 / 952 | 610 / 911 / 952 | 612 / 915 / 954 | 612 / 912 / 952 |
| Lite brief | 269 / 569 / 1,119 | 267 / 568 / 1,120 | 269 / 572 / 1,122 | 269 / 569 / 1,120 |

The Turkish-language scenario included 30 projects and 12 tasks. A decision changed before checks 4 and 8. Over 10 checks, Lite used **94.6% fewer tokens** than fetching the map and opening the tablet every time, and **90.0% fewer** than opening the tablet only on the first check or when the revision changed. These percentages use the median counts for 10 checks. Briefs return less detail than full reads.

We used `o200k_base` to count the initial tool list, any tool list refreshes, tool names, JSON arguments and text replies. We did not measure the model's generated response, account quota usage or billing.

## Scale test

The seven-client run of `node scripts/scale-memory.mjs` verified every record in the sets of 100, 1,000 and 10,000 notes. In the largest set, 9,986 notes were in the archive. Watching unchanged notes used 4,763 tokens instead of 24,878, an 80.9% reduction.

[Full scale test results and calculation method](CERA-COMPARISON.md)
