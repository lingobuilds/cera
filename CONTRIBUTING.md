# Contributing to Cera

Cera lets agents pick up work where another agent left off. A client can read a short project brief, look up the original note when it needs detail and hand a task to another agent. The memory stays on the user's machine.

## Before you start

Check the [issues](https://github.com/lingobuilds/cera/issues) and [open pull requests](https://github.com/lingobuilds/cera/pulls) for related work. For a new feature or a change to the storage format or MCP interface, please describe the use case in an issue first. A short example of what a client does today and what it should be able to do helps others weigh in.

Report suspected vulnerabilities privately using [SECURITY.md](SECURITY.md). Keep personal tablets, keys, logs and agent configurations out of issues, test fixtures and screenshots.

## Build and test

Use Node.js 22 to match [CI](.github/workflows/ci.yml). From the root of your checkout, run:

```sh
npm ci
npm run build
npm test
```

The tests run against compiled files in `dist/`. After editing TypeScript, use `npm run test:dev` to rebuild and run the tests together. For manual checks, point `CERA_HOME` at a fresh temporary directory and use fictional notes. You can run `node dist/cli.js map` without linking Cera to your agents.

## What to check

Keep each pull request focused on one problem. Update the relevant docs when behavior changes and add a regression test for a bug fix.

- **Storage and search** — Check that existing tablets still open and archived notes remain retrievable by ID.
- **MCP and handoffs** — Try the change with two clients. Check what the second client sees after the first saves a note or assigns a task.
- **Token savings** — Compare the same workload before and after. State what you counted and what information the client received. See the [benchmark methodology](CERA-COMPARISON.md) for an example.
- **Documentation** — Check links, commands and examples. For benchmark edits, compare the figures with the [raw results](CERA-SANDBOX.md).

## Opening a pull request

Use a specific title, such as `fix(search): find archived notes by ID`. Write the description in English and use this outline:

```md
## Problem
What happens today? Who does it affect? Link any related issue.

## Change
What changed? Mention any compatibility concerns or steps users need to take.

## Verification
How did you check it? Include commands, results and anything you couldn't test.
For console changes, include before and after screenshots with sample data.

## AI assistance
List the tool and model used and what they helped with, or write "None".
```

If you use a coding agent, have it read this guide before it starts. Review the full diff and make sure you can explain the change and reproduce the results.
