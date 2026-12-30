#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { CeraStore } from "./core/store.js";
import { renderTabletWire } from "./core/format.js";
import { runMcpStdio } from "./mcp/server.js";
import {
  getAgentTargets,
  inspectAgents,
  linkAgent,
  resolveCeraMcpCommand,
  unlinkAgent,
} from "./integrator/agents.js";
import { consoleLink, findRunningUiServer, openInBrowser, startUiServer } from "./ui/server.js";
import { EntryKind } from "./core/types.js";

const __filename = fileURLToPath(import.meta.url);

/** Every command with its options: `on` ones are switches, `value` ones need text. */
const COMMANDS: Record<string, { on?: string[]; value?: string[] }> = {
  mcp: { on: ["lite"], value: ["agent"] },
  init: { on: ["all", "lite", "dry-run", "no-rules", "no-open"], value: ["agents"] },
  unlink: { value: ["agents"] },
  encrypt: {}, backup: {}, restore: {}, doctor: {},
  ui: { on: ["no-open"], value: ["port"] },
  map: { on: ["cold"], value: ["agent", "q", "tablet", "page"] },
  open: { on: ["archive"], value: ["agent"] },
  save: { value: ["kind", "resolve", "agent", "summary", "title"] },
  handoff: { value: ["from"] },
  done: { value: ["agent"] },
};
const SWITCHES = new Set(["help", ...Object.values(COMMANDS).flatMap(c => c.on ?? [])]);

function parseFlags(argv: string[]): { pos: string[]; flags: Record<string, string | boolean> } {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    // Later on it can be part of a note.
    if (a === "-h" && pos.length <= 1) {
      flags.help = true;
    } else if (a.startsWith("--")) {
      const [key, ...inline] = a.slice(2).split("=");
      if (inline.length) {
        flags[key] = inline.join("=");
        continue;
      }
      const next = argv[i + 1];
      if (!SWITCHES.has(key) && next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function checkFlags(cmd: string, flags: Record<string, string | boolean>): void {
  const { on = [], value = [] } = COMMANDS[cmd];
  for (const [key, given] of Object.entries(flags)) {
    if (on.includes(key)) {
      if (given !== true) throw new Error(`Use --${key} without a value.`);
    } else if (!value.includes(key)) {
      throw new Error(`Unknown option '--${key}' for cera ${cmd}. Run 'cera help'. Put -- before note text that starts with dashes.`);
    } else if (typeof given !== "string" || !given.trim()) {
      throw new Error(`Expected --${key} with a value.`);
    }
  }
}

function positive(flag: string, value: string, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > max) throw new Error(`Invalid --${flag} '${value}'.`);
  return n;
}

function printHelp(): void {
  console.log(`cera — warm memory tablets for all your AI agents

Quick start:
  1. cera init                       Link installed AI agents (one-time)
  2. cera ui                         Open the visual console in your browser
  3. cera doctor                     Check linked agents & token savings

Commands:
  cera mcp [--lite] [--agent name]                  Start stdio MCP server, optionally with one initial tool
  cera init [--agents a,b | --all]   Link agents (default: detected only). Flags: --lite, --dry-run, --no-rules, --no-open
  cera unlink [--agents a,b]         Remove cera from selected agents (default: all linked)
  cera encrypt <new-home> <new-key-file>  Copy memory to an encrypted home
  cera backup <new-directory>        Export tablets, tasks and archives
  cera restore <backup> <new-home>   Verify and restore into a fresh directory
  cera doctor                        Show detected/linked agents, console status and token stats
  cera ui [--port 4173] [--no-open]  Launch (or focus) the local Cera Console in your browser
  cera map [--agent name] [--q query] [--tablet id] [--cold] [--page n]  Read the map or focus search
  cera open <tablet> [--archive]                Open and warm a single tablet
  cera save <tablet> <text> [--kind decision|fact|next|gotcha] [--resolve id1,id2] [--agent name]
  cera handoff <tablet> [<to> <task>] [--from name]  List or send tasks
  cera done <tablet> <handoffId> --agent name    Mark a handoff completed, also as <tablet#handoffId>
`);
}

/** One agent's failure must not stop the others, but the command still fails. */
function reportAgentFailure(label: string, error: unknown): void {
  console.error(`[FAILED]   ${label.padEnd(15)} ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

async function promptYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "" || answer === "y" || answer === "yes" || answer === "e" || answer === "evet";
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

async function launchConsole(opts: {
  store: CeraStore;
  port: number;
  explicitPort: boolean;
  noOpen: boolean;
  fromInit?: boolean;
}): Promise<void> {
  if (!opts.explicitPort) {
    const running = await findRunningUiServer(opts.store.rootDir);
    if (running) {
      console.log(`cera console is already running at ${running.url}`);
      if (!opts.noOpen) {
        if (openInBrowser(consoleLink(running))) console.log("Opened in your browser.");
      } else {
        console.log(`Private link (do not share): ${consoleLink(running)}`);
      }
      return;
    }
  }

  const handle = await startUiServer({
    store: opts.store,
    cliEntryAbsPath: path.resolve(__filename),
    port: opts.port,
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  console.log(`cera console running at ${handle.url}`);
  if (!opts.noOpen) {
    openInBrowser(handle.openUrl);
  } else {
    console.log(`Private link (do not share): ${handle.openUrl}`);
  }
  console.log(`storage: ${opts.store.rootDir}`);
  console.log(
    opts.fromInit
      ? "Next time, run 'cera ui' anytime. Press Ctrl+C to stop."
      : "Press Ctrl+C to stop."
  );
}

// New files are owner-only, but a home from 0.1.0, a hand-made directory or a copied key can
// still be open to other accounts. Report it and leave the change to the owner.
async function sharedAccessWarnings(home: string, keyFile?: string): Promise<string[]> {
  if (process.platform === "win32") return [];
  const warnings: string[] = [];
  for (const [file, label, fix] of [
    [home, "memory home", "chmod -R go-rwx"],
    [keyFile, "key file", "chmod 600"],
  ] as const) {
    if (!file) continue;
    const mode = await fs.stat(file).then(stat => stat.mode & 0o777, () => undefined);
    if (mode !== undefined && mode & 0o077) {
      warnings.push(`warning: other accounts can access the ${label} (mode ${mode.toString(8)}). Run: ${fix} ${JSON.stringify(file)}`);
    }
  }
  return warnings;
}

async function main(): Promise<void> {
  const { pos, flags } = parseFlags(process.argv.slice(2));
  const cmd = pos[0] || "help";

  if (flags.help || cmd === "help") {
    printHelp();
    return;
  }
  if (!Object.hasOwn(COMMANDS, cmd)) throw new Error(`Unknown command '${cmd}'. Run 'cera help'.`);
  checkFlags(cmd, flags);
  const most: Record<string, number> = { mcp: 1, doctor: 1, ui: 1, map: 1, open: 2, done: 3 };
  if (pos.length > (most[cmd] ?? Infinity)) throw new Error(`Unexpected argument '${pos[most[cmd]]}' for cera ${cmd}. Run 'cera help'.`);

  // Restoring must work when the usual home is lost, so it never opens that home.
  if (cmd === "restore") {
    if (pos.length !== 3) throw new Error("Use cera restore <backup> <new-home>");
    const count = await new CeraStore(path.resolve(pos[1])).backup(path.resolve(pos[2]), true);
    console.log("restore complete, tablets: " + count);
    return;
  }
  // Linking agents and reading the help must work without the key of an encrypted home.
  const store = cmd === "init" || cmd === "unlink" ? null! : new CeraStore();

  if (cmd === "mcp") {
    await runMcpStdio(store, flags.lite === true, typeof flags.agent === "string" ? flags.agent : undefined);
    return;
  }

  if (cmd === "encrypt") {
    if (pos.length !== 3 || !pos[1] || !pos[2]) throw new Error("Use cera encrypt <new-home> <new-key-file>");
    const count = await store.backup(path.resolve(pos[1]), false, path.resolve(pos[2]));
    console.log("Encrypted tablets: " + count + ". Keep the key safe. Set CERA_HOME and CERA_KEY_FILE together.");
    return;
  }

  if (cmd === "backup") {
    if (pos.length !== 2) throw new Error("Use cera backup <new-directory>");
    const count = await store.backup(path.resolve(pos[1]));
    console.log("backup complete, tablets: " + count);
    return;
  }

  if (cmd === "map") {
    const agent = typeof flags.agent === "string" ? flags.agent : "cli";
    const query = typeof flags.q === "string" ? flags.q : undefined;
    const page = typeof flags.page === "string" ? positive("page", flags.page) : undefined;
    if (typeof flags.tablet === "string") {
      if (flags.cold) throw new Error("Use --cold without --tablet.");
      if (query === undefined) {
        if (page !== undefined) throw new Error("Use --page with the map or a search.");
        console.log(await store.resumeTablet(flags.tablet, { agent }));
        return;
      }
      console.log((await store.searchMemory(query, { tablet: flags.tablet, agent, page })).wire);
      return;
    }
    console.log((await store.getMap({ agent, includeCold: flags.cold === true, query, page })).wire);
    return;
  }

  if (cmd === "open") {
    const id = pos[1];
    if (!id) throw new Error("Usage: cera open <tablet>");
    const res = await store.openTablet(id, {
      agent: typeof flags.agent === "string" ? flags.agent : "cli",
      includeArchive: Boolean(flags.archive),
    });
    if (!res) {
      console.error(`Tablet '${id}' not found.`);
      process.exitCode = 1;
      return;
    }
    console.log(res.wire);
    return;
  }

  if (cmd === "save") {
    const tablet = pos[1];
    const text = pos.slice(2).join(" ");
    if (!tablet || !text) throw new Error("Usage: cera save <tablet> <text>");
    const kind = (typeof flags.kind === "string" ? flags.kind : "fact") as EntryKind;
    const resolveIds =
      typeof flags.resolve === "string"
        ? flags.resolve.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
    if (resolveIds && !resolveIds.length) throw new Error("Expected --resolve with a value.");
    const res = await store.saveEntry({
      coalesceRetry: true,
      tablet,
      text,
      kind,
      agent: typeof flags.agent === "string" ? flags.agent : "cli",
      summary: typeof flags.summary === "string" ? flags.summary : undefined,
      title: typeof flags.title === "string" ? flags.title : undefined,
      resolveIds,
    });
    const extra = [
      res.duplicate ? "already saved" : "",
      res.resolvedCount ? `resolved ${res.resolvedCount}` : "",
      res.archivedThisWrite ? `cooled ${res.archivedThisWrite}` : "",
    ].filter(Boolean);
    console.log(
      `SAVED ${res.tablet.id} rev:${res.tablet.rev} (${res.tablet.activeTokens} tok${extra.length ? `, ${extra.join(", ")}` : ""}) ${res.tablet.id}#${res.entry.id}`
    );
    if (res.olderId) console.log(`OLDER TABLET ${res.olderId} may hold earlier notes under this name.`);
    if (res.unresolvedIds) console.log("NOT RESOLVED (not active here): " + res.unresolvedIds.join(", "));
    return;
  }

  if (cmd === "handoff") {
    const tablet = pos[1];
    const to = pos[2];
    const task = pos.slice(3).join(" ");
    if (tablet && pos.length === 2) {
      const view = await store.getTablet(tablet);
      if (!view) throw new Error(`Tablet '${tablet}' not found.`);
      console.log(renderTabletWire(view, { allTasks: true }));
      return;
    }
    if (!tablet || !to || !task) throw new Error("Usage: cera handoff <tablet> <to> <task>");
    const res = await store.addHandoff({
      tablet,
      from: typeof flags.from === "string" ? flags.from : "cli",
      to,
      task,
    });
    console.log(`HANDOFF #${res.handoff.id} on ${res.tablet.id}: ${res.handoff.from} -> ${res.handoff.to}: ${res.handoff.task}`);
    return;
  }

  if (cmd === "done") {
    // Accepts the tablet#ID form that Cera prints.
    const hash = pos.length === 2 ? pos[1].indexOf("#") : -1;
    const [tablet, id] = hash < 0 ? pos.slice(1) : [pos[1].slice(0, hash), pos[1].slice(hash + 1)];
    if (!tablet || !id) throw new Error("Usage: cera done <tablet> <handoffId>");
    const res = await store.completeHandoff({ tablet, handoffId: id, agent: typeof flags.agent === "string" ? flags.agent : "cli" });
    if (!res) {
      console.error(`Handoff #${id} not found.`);
      process.exitCode = 1;
      return;
    }
    console.log(`DONE handoff #${id.slice(id.indexOf("#") + 1)} on ${res.id}`);
    return;
  }

  let filterSet: Set<string> | undefined;
  if (cmd === "init" || cmd === "unlink") {
    if (pos.length !== 1) throw new Error(`Invalid arguments for ${cmd}. Run 'cera help'.`);
    if (typeof flags.agents === "string") {
      if (flags.all) throw new Error("Use --agents or --all, not both.");
      filterSet = new Set(flags.agents.split(",").map(s => s.trim().toLowerCase()));
      const targets = getAgentTargets();
      for (const id of filterSet) {
        if (!targets.some(t => t.id === id)) throw new Error(`Unknown agent '${id}'.`);
      }
    }
  }

  if (cmd === "init") {
    const dryRun = Boolean(flags["dry-run"]);
    const noOpen = Boolean(flags["no-open"]);
    const allTargets = getAgentTargets();
    const statuses = await inspectAgents();
    const chosen = allTargets.filter((t) => {
      if (filterSet) return filterSet.has(t.id);
      if (flags.all) return true;
      return statuses.find((s) => s.id === t.id)?.detected;
    });

    if (chosen.length === 0) {
      console.log("No supported AI agents detected automatically. Use --agents claude-code,codex,cursor,antigravity or --all.");
      const snippet = resolveCeraMcpCommand(path.resolve(__filename), flags.lite === true);
      console.log("\nGeneric MCP config:\n" + JSON.stringify({ mcpServers: { cera: snippet } }, null, 2));
      return;
    }

    let linkedCount = 0;
    for (const t of chosen) {
      try {
        const res = await linkAgent(t, path.resolve(__filename), {
          dryRun,
          lite: flags.lite === true,
          skipRules: Boolean(flags["no-rules"]),
        });
        linkedCount++;
        console.log(
          `${dryRun ? "[DRY-RUN]" : "[LINKED] "} ${t.label.padEnd(15)} -> ${res.configPath}${res.rulePath && !flags["no-rules"] ? ` (+rule)` : ""}`
        );
      } catch (error) {
        reportAgentFailure(t.label, error);
      }
    }

    if (!dryRun) {
      console.log(`\nDone — linked ${linkedCount} ${linkedCount === 1 ? "agent" : "agents"}.`);
      console.log("Console: run 'cera ui' anytime to check agents, tablets, handoffs & token savings.");
      if (!noOpen && process.stdin.isTTY && process.stdout.isTTY) {
        const shouldOpen = await promptYesNo("Open the Cera console in your browser now? [Y/n] ");
        if (shouldOpen) {
          await launchConsole({
            store: new CeraStore(),
            port: 4173,
            explicitPort: false,
            noOpen: false,
            fromInit: true,
          });
        }
      }
    }
    return;
  }

  if (cmd === "unlink") {
    const allTargets = getAgentTargets();
    for (const t of allTargets) {
      if (filterSet && !filterSet.has(t.id)) continue;
      try {
        const res = await unlinkAgent(t, { sharedTargets: allTargets });
        if (res.removed) console.log(`[UNLINKED] ${t.label.padEnd(15)} -> ${res.configPath}`);
      } catch (error) {
        reportAgentFailure(t.label, error);
      }
    }
    return;
  }

  if (cmd === "doctor") {
    const [statuses, stats, { tablets, unreadable }, runningUi] = await Promise.all([
      inspectAgents(),
      store.getStats(),
      store.inspectTablets(),
      findRunningUiServer(store.rootDir),
    ]);
    console.log(`cera home: ${store.rootDir}`);
    for (const warning of await sharedAccessWarnings(store.rootDir, process.env.CERA_KEY_FILE)) console.log(warning);
    console.log("Benchmark (o200k_base, 10 checks, 2 updates): Lite briefs 569 vs map + open 10,448 tokens (94.6% fewer, median of 3 runs).");
    if (stats.mcp) console.log(`Measured MCP o200k_base · ${stats.mcp.calls} calls · ${stats.mcp.arguments} argument tokens · ${stats.mcp.replies} reply tokens`);
    const usage = stats.warning ?? `calls: ${stats.totalCalls} | estimated savings: ${stats.savingsPct}% (${stats.tokensSaved} tok)`;
    console.log(`tablets: ${tablets.length} (${tablets.filter((t) => t.band !== "cold").length} warm) | ${usage}\n`);
    for (const t of unreadable) console.log(`  [UNREADABLE] tablet ${t.id}: ${t.error}`);
    for (const s of statuses) {
      const stateTag = s.configError ? "UNREADABLE" : s.linked ? "LINKED  " : s.detected ? "DETECTED" : "not found";
      console.log(`  [${stateTag}] ${s.label.padEnd(15)} ${s.configPath}`);
      if (s.configError) console.log(`    ${s.configError}`);
    }
    console.log(
      runningUi
        ? `\nconsole: running at ${runningUi.url}`
        : "\nconsole: run 'cera ui' to open the visual console"
    );
    return;
  }

  if (cmd === "ui") {
    const explicitPort = typeof flags.port === "string";
    const port = typeof flags.port === "string" ? positive("port", flags.port, 65535) : 4173;
    await launchConsole({
      store,
      port,
      explicitPort,
      noOpen: Boolean(flags["no-open"]),
    });
  }
}

main().catch((err) => {
  console.error(`cera error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
