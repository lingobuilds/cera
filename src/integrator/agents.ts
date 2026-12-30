import { parseTOML, getStaticTOMLValue, type AST } from "toml-eslint-parser";
import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import crypto from "node:crypto";

export type AgentId =
  | "claude-code"
  | "claude-desktop"
  | "codex"
  | "cursor"
  | "antigravity"
  | "gemini-cli"
  | "windsurf";

export interface AgentTarget {
  id: AgentId;
  label: string;
  detectPaths: string[];
  configPath: string;
  legacyConfigPaths?: string[];
  configKind: "json-mcpServers" | "toml-codex";
  rulePath?: string;
  ruleKind?: "markdown-block" | "cursor-mdc";
}

export interface AgentStatus {
  id: AgentId;
  label: string;
  detected: boolean;
  linked: boolean;
  configKind: "json-mcpServers" | "toml-codex";
  configPath: string;
  rulePath?: string;
  backupExists?: boolean;
  /** Set when the config exists but cannot be read, so `linked` is unknown. */
  configError?: string;
}

export interface McpVerificationResult {
  ok: boolean;
  agentId?: AgentId;
  source: "linked-config" | "runtime";
  configLinked: boolean;
  command: string;
  args: string[];
  latencyMs: number;
  tools: string[];
  schemaTokens: number;
  error?: string;
}

const RULE_START = "<!-- cera:start -->";
const RULE_END = "<!-- cera:end -->";

const RULE_BODY = `${RULE_START}
## cera shared memory
- Resume with \`cera_map(agent,tablet)\` or omit tablet to discover projects. Use since with the last brief rev only if its context is still available. Add q for focused search. Follow MORE using page.
- For full tools in lite mode call \`cera_map(full:true)\` and refresh tools. Open only for detail (unseals). Keep preferences in \`profile\`. Claim tasks via \`cera_handoff(tablet,id,stage:"working",from)\`.
- After key decisions, milestones, or before stopping, call \`cera_save(tablet, text, kind, agent)\` (1 concise line; pass \`resolveId\` to archive completed \`next\` notes and \`summary\` when status shifts). Use \`cera_handoff\` to pass tasks to another agent.
${RULE_END}`;

const CURSOR_MDC_BODY = `---
description: cera shared wax-tablet memory across AI agents
alwaysApply: true
---
${RULE_BODY}
`;

export function getAgentTargets(home = os.homedir(), env = process.env): AgentTarget[] {
  const appData =
    env.APPDATA ||
    (process.platform === "darwin"
      ? path.join(home, "Library", "Application Support")
      : path.join(home, ".config"));

  const agyConfigDir = path.join(home, ".gemini", "config");
  const agyLegacyDir = path.join(home, ".gemini", "antigravity");
  const agyModernConfig = path.join(agyConfigDir, "mcp_config.json");
  const agyLegacyConfig = path.join(agyLegacyDir, "mcp_config.json");
  const useModernAgy = fsSync.existsSync(agyConfigDir) || !fsSync.existsSync(agyLegacyDir);

  return [
    {
      id: "claude-code",
      label: "Claude Code",
      detectPaths: [path.join(home, ".claude"), path.join(home, ".claude.json")],
      configPath: path.join(home, ".claude.json"),
      configKind: "json-mcpServers",
      rulePath: path.join(home, ".claude", "CLAUDE.md"),
      ruleKind: "markdown-block",
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      detectPaths: [path.join(appData, "Claude")],
      configPath: path.join(appData, "Claude", "claude_desktop_config.json"),
      configKind: "json-mcpServers",
    },
    {
      id: "codex",
      label: "Codex",
      detectPaths: [path.join(home, ".codex")],
      configPath: path.join(home, ".codex", "config.toml"),
      configKind: "toml-codex",
      rulePath: path.join(home, ".codex", "AGENTS.md"),
      ruleKind: "markdown-block",
    },
    {
      id: "cursor",
      label: "Cursor",
      detectPaths: [path.join(home, ".cursor")],
      configPath: path.join(home, ".cursor", "mcp.json"),
      configKind: "json-mcpServers",
      rulePath: path.join(home, ".cursor", "rules", "cera.mdc"),
      ruleKind: "cursor-mdc",
    },
    {
      id: "antigravity",
      label: "Antigravity",
      detectPaths: [agyLegacyDir, agyModernConfig],
      configPath: useModernAgy ? agyModernConfig : agyLegacyConfig,
      legacyConfigPaths: [useModernAgy ? agyLegacyConfig : agyModernConfig],
      configKind: "json-mcpServers",
      rulePath: path.join(home, ".gemini", "GEMINI.md"),
      ruleKind: "markdown-block",
    },
    {
      id: "gemini-cli",
      label: "Gemini CLI",
      detectPaths: [path.join(home, ".gemini", "settings.json")],
      configPath: path.join(home, ".gemini", "settings.json"),
      configKind: "json-mcpServers",
      rulePath: path.join(home, ".gemini", "GEMINI.md"),
      ruleKind: "markdown-block",
    },
    {
      id: "windsurf",
      label: "Windsurf",
      detectPaths: [path.join(home, ".codeium", "windsurf")],
      configPath: path.join(home, ".codeium", "windsurf", "mcp_config.json"),
      configKind: "json-mcpServers",
    },
  ];
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export function resolveCeraMcpCommand(cliEntryAbsPath: string, lite = false): {
  command: string;
  args: string[];
} {
  return {
    command: process.execPath,
    args: [cliEntryAbsPath, "mcp", ...(lite ? ["--lite"] : [])],
  };
}

interface AgentConfig {
  raw?: string;
  linked: boolean;
  /** Parsed content, for JSON configs only. */
  json: Record<string, unknown> & { mcpServers?: Record<string, unknown> };
}

/** Reads a config without guessing: throws when it exists but cannot be understood. */
async function readConfig(target: AgentTarget, file = target.configPath): Promise<AgentConfig> {
  const fail = (reason: string) => new Error(`${reason} in ${target.label} config (${file}). File left unchanged.`);
  let raw: string | undefined;
  try {
    raw = await readOptional(file);
  } catch (error) {
    if (error instanceof BrokenLinkError) throw error;
    if (error instanceof InvalidEncodingError) throw fail("Invalid UTF-8");
    throw fail(`Read error ${(error as NodeJS.ErrnoException).code ?? ""}`.trim());
  }
  if (raw === undefined || raw.trim() === "") return { raw, linked: false, json: {} };
  if (target.configKind === "toml-codex") {
    let tables: AST.TOMLTable[];
    let entry: unknown;
    let inlineCera = false;
    try {
      const ast = parseTOML(plainToml(raw));
      tables = ceraTablesFromAst(ast);
      inlineCera = hasInlineCera(ast);
      const servers = (getStaticTOMLValue(ast) as { mcp_servers?: unknown }).mcp_servers;
      entry = isObject(servers) ? servers.cera : undefined;
    } catch (error) {
      throw fail(`Invalid TOML (${(error as Error).message})`);
    }
    // Dotted keys and inline tables are valid, but cannot be edited without touching the user's own entries.
    if (inlineCera || (entry !== undefined && !tables.length)) throw fail("Unsupported inline cera entry");
    return { raw, linked: tables.some(t => t.resolvedKey.length === 2), json: {} };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw fail("Invalid JSON (comments and trailing commas are not supported)");
  }
  if (!isObject(json) || (json.mcpServers !== undefined && !isObject(json.mcpServers))) {
    throw fail("Unexpected structure");
  }
  const config = json as AgentConfig["json"];
  return { raw, linked: Boolean(config.mcpServers?.cera), json: config };
}

/** An agent can be linked in its current or its older config. */
async function inspectTarget(target: AgentTarget): Promise<{ linked: boolean; configError?: string }> {
  let linked = false;
  let configError: string | undefined;
  for (const file of [target.configPath, ...(target.legacyConfigPaths ?? [])]) {
    try {
      linked = (await readConfig(target, file)).linked || linked;
    } catch (error) {
      configError ??= (error as Error).message;
    }
  }
  return { linked, configError };
}

export async function inspectAgents(
  home = os.homedir(),
  env = process.env
): Promise<AgentStatus[]> {
  const targets = getAgentTargets(home, env);
  const statuses: AgentStatus[] = [];
  for (const t of targets) {
    let detected = false;
    for (const dp of t.detectPaths) {
      if (await exists(dp)) {
        detected = true;
        break;
      }
    }
    const { linked, configError } = await inspectTarget(t);
    const backupExists = await exists(`${t.configPath}.cera.bak`);
    statuses.push({
      id: t.id,
      label: t.label,
      detected,
      linked,
      configKind: t.configKind,
      configPath: t.configPath,
      rulePath: t.rulePath,
      backupExists,
      ...(configError ? { configError } : {}),
    });
  }
  return statuses;
}

/** The parser rejects a byte order mark. A space keeps every position the same. */
function plainToml(raw: string): string {
  return raw.replace(/^\uFEFF/, " ");
}

function ceraTablesFromAst(ast: AST.TOMLProgram) {
  return ast.body[0].body.filter((item): item is AST.TOMLTable =>
    item.type === "TOMLTable" && item.resolvedKey[0] === "mcp_servers" && item.resolvedKey[1] === "cera");
}

function hasInlineCera(ast: AST.TOMLProgram): boolean {
  for (const item of ast.body[0].body) {
    if (item.type === "TOMLKeyValue") {
      const key = getStaticTOMLValue(item.key);
      if (key[0] !== "mcp_servers") continue;
      if (key[1] === "cera") return true;
      if (key.length === 1) {
        const val = getStaticTOMLValue(item.value);
        if (isObject(val) && Object.hasOwn(val, "cera")) return true;
      }
    } else if (item.type === "TOMLTable" && item.resolvedKey.length === 1 && item.resolvedKey[0] === "mcp_servers") {
      if (item.body.some(kv => getStaticTOMLValue(kv.key)[0] === "cera")) return true;
    }
  }
  return false;
}

function ceraTables(raw: string) {
  return ceraTablesFromAst(parseTOML(plainToml(raw)));
}

function editToml(raw: string, cmd?: { command: string; args: string[] }): string {
  const tables = ceraTables(raw);
  const root = tables.find(t => t.resolvedKey.length === 2);
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const edits: { range: [number, number]; text: string }[] = [];
  if (!cmd) {
    for (const table of tables) edits.push({ range: table.range, text: "" });
    for (const comment of parseTOML(plainToml(raw)).comments) {
      if (/^# cera:(start|end)$/.test(raw.slice(...comment.range)) &&
          !tables.some(t => t.range[0] <= comment.range[0] && t.range[1] >= comment.range[1])) {
        edits.push({ range: comment.range, text: "" });
      }
    }
  } else {
    // A remote entry becomes a local one. Codex rejects or misreads both together.
    const remoteKeys = ["url", "bearer_token_env_var", "http_headers", "env_http_headers"];
    for (const table of tables) {
      if (table.resolvedKey.length > 2 && remoteKeys.includes(String(table.resolvedKey[2]))) {
        edits.push({ range: table.range, text: "" });
      }
    }
    for (const field of root?.body ?? []) {
      if (!remoteKeys.includes(String(getStaticTOMLValue(field.key)[0]))) continue;
      const end = raw.indexOf("\n", field.range[1]);
      edits.push({ range: [field.range[0], end < 0 ? raw.length : end + 1], text: "" });
    }
    const missing: string[] = [];
    for (const [key, value] of Object.entries(cmd)) {
      const field = root?.body.find(k => k.key.keys.length === 1 && getStaticTOMLValue(k.key)[0] === key);
      if (field) edits.push({ range: field.value.range, text: JSON.stringify(value) });
      else missing.push(key + " = " + JSON.stringify(value));
    }
    if (!root) {
      raw += (raw ? newline + newline : "") + ["[mcp_servers.cera]", ...missing, ""].join(newline);
    } else if (missing.length) {
      const end = raw.indexOf("\n", root.range[1]);
      const pos = end < 0 ? raw.length : end + 1;
      edits.push({ range: [pos, pos], text: (end < 0 ? newline : "") + missing.join(newline) + newline });
    }
  }
  for (const { range: [a, b], text } of edits.sort((a, b) => b.range[0] - a.range[0])) {
    raw = raw.slice(0, a) + text + raw.slice(b);
  }
  parseTOML(plainToml(raw));
  return raw;
}

// A start marker that lost its end marker must not reach into the next block.
const RULE_BLOCK = `${RULE_START}(?:(?!${RULE_START})[\\s\\S])*?${RULE_END}`;

function upsertMarkdownRule(raw: string): string {
  const re = new RegExp(RULE_BLOCK);
  if (re.test(raw)) {
    return raw.replace(re, RULE_BODY);
  }
  const trimmed = raw.trimEnd();
  return trimmed ? `${trimmed}\n\n${RULE_BODY}\n` : `${RULE_BODY}\n`;
}

function removeMarkdownRule(raw: string): string {
  const re = new RegExp(`\\r?\\n?${RULE_BLOCK}\\r?\\n?`);
  return raw.replace(re, "\n").trimEnd() + "\n";
}

/**
 * Keeps at most two backups: `.cera.bak` is the file before Cera first touched it and is
 * never overwritten, `.cera.latest.bak` is the file right before the latest change.
 */
async function backupUserFile(file: string, hasCera: boolean): Promise<void> {
  const original = `${file}.cera.bak`;
  const isOriginal = !hasCera && !(await exists(original));
  const backup = isOriginal ? original : `${file}.cera.latest.bak`;
  const real = await fs.realpath(file);
  if ([original, `${file}.cera.latest.bak`].includes(path.join(path.dirname(file), path.basename(real))) &&
      path.dirname(real) === await fs.realpath(path.dirname(file))) {
    throw new Error(`${file} links to Cera's own backup. File left unchanged.`);
  }
  await fs.rm(backup, { force: true }); // Copying would write through a symbolic link.
  await fs.copyFile(file, backup, fs.constants.COPYFILE_EXCL);
}

class InvalidEncodingError extends Error {}

async function readUserFile(file: string): Promise<string> {
  const bytes = await fs.readFile(file);
  if (!isUtf8(bytes)) throw new InvalidEncodingError(`Invalid UTF-8 in ${file}. File left unchanged.`);
  return bytes.toString("utf8");
}

class BrokenLinkError extends Error {}

/**
 * A missing link target may still hold settings when it becomes available again.
 * ENOENT can also come from a broken directory link higher in the path.
 */
async function checkBrokenLink(file: string): Promise<void> {
  const orMissing = (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  };
  for (let current = file; ; current = path.dirname(current)) {
    const stat = await fs.lstat(current).catch(orMissing);
    if (stat) {
      if (!stat.isSymbolicLink() || (current !== file && await fs.stat(current).catch(orMissing))) return;
      throw new BrokenLinkError(`${current} is a broken symbolic link. File left unchanged.`);
    }
    if (path.dirname(current) === current) return;
  }
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readUserFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      await checkBrokenLink(file);
      return undefined;
    }
    throw error;
  }
}

/** Follows symbolic links, so dotfile setups keep their link and the real file is replaced. */
async function resolveUserFile(file: string): Promise<string> {
  try {
    return await fs.realpath(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await checkBrokenLink(file);
    return file;
  }
}

/**
 * Atomic write for files the user owns. These can hold credentials, so the temporary
 * file never has wider permissions than the file it replaces.
 */
async function writeUserFile(file: string, content: string, previous: string | undefined): Promise<void> {
  const real = await resolveUserFile(file);
  await fs.mkdir(path.dirname(real), { recursive: true, mode: 0o700 });
  const mode = await fs.stat(real).then(s => s.mode & 0o777, () => undefined);
  const tmp = `${real}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", flag: "wx", mode: mode ?? 0o600 });
    if (mode !== undefined) await fs.chmod(tmp, mode); // The umask may have narrowed it.
    for (let attempt = 1; ; attempt++) {
      // The agent itself may save its settings meanwhile. Its change wins and the user can retry.
      if (await readOptional(real) !== previous) {
        throw new Error(`${file} was changed by another program. File left unchanged, try again.`);
      }
      try {
        await fs.rename(tmp, real);
        return;
      } catch (error) {
        // Windows reports these while another process briefly holds the file.
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (attempt === 8 || !["EPERM", "EBUSY", "EACCES"].includes(code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 15 * attempt));
      }
    }
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function changeUserFile(file: string, previous: string | undefined, next: string, hasCera: boolean): Promise<void> {
  if (previous === next) return;
  if (previous !== undefined) await backupUserFile(file, hasCera);
  await writeUserFile(file, next, previous);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function linkAgent(
  target: AgentTarget,
  cliEntryAbsPath: string,
  opts: { dryRun?: boolean; skipRules?: boolean; lite?: boolean } = {}
): Promise<{ changed: boolean; configPath: string; rulePath?: string }> {
  const cmd = resolveCeraMcpCommand(cliEntryAbsPath, opts.lite);
  cmd.args.push("--agent", target.id);
  const { raw, linked, json } = await readConfig(target);
  if (opts.dryRun) {
    return { changed: true, configPath: target.configPath, rulePath: target.rulePath };
  }

  let config: string;
  if (target.configKind === "toml-codex") {
    config = editToml(raw ?? "", cmd);
  } else {
    // Settings such as env can point to an encrypted home. Only the launch command is Cera's.
    const previous = json.mcpServers?.cera;
    const kept = isObject(previous) ? { ...previous } : {};
    for (const remote of ["type", "url", "serverUrl", "httpUrl", "headers"]) delete kept[remote];
    json.mcpServers = { ...json.mcpServers, cera: { ...kept, ...cmd } };
    config = JSON.stringify(json, null, 2) + "\n";
  }

  const rulePath = opts.skipRules ? undefined : target.rulePath;
  const rule = rulePath ? await readOptional(rulePath) : undefined;
  // Fail before the first write when either file cannot be written.
  await resolveUserFile(target.configPath);
  if (rulePath) await resolveUserFile(rulePath);
  await changeUserFile(target.configPath, raw, config, linked);
  if (rulePath) {
    const next = target.ruleKind === "cursor-mdc" && !rule
      ? CURSOR_MDC_BODY : upsertMarkdownRule(rule ?? "");
    await changeUserFile(rulePath, rule, next, Boolean(rule?.includes(RULE_START)));
  }

  return { changed: true, configPath: target.configPath, rulePath: target.rulePath };
}

export async function unlinkAgent(
  target: AgentTarget,
  opts: { sharedTargets?: AgentTarget[] } = {}
): Promise<{ removed: boolean; configPath: string }> {
  async function ruleStillNeeded(): Promise<boolean> {
    for (const other of opts.sharedTargets ?? []) {
      if (other.id === target.id || other.rulePath !== target.rulePath) continue;
      // An unreadable config may still be linked.
      const config = await inspectTarget(other);
      if (config.linked || config.configError) return true;
    }
    return false;
  }

  // Check readability before changing configs. Recheck shared links and contents at removal.
  if (target.rulePath && !(await ruleStillNeeded())) await readOptional(target.rulePath);

  let removed = false;
  const configPaths = [target.configPath, ...(target.legacyConfigPaths ?? [])];
  // Validate both paths before unlinking either. Read again below because they may
  // be symlinks to the same file or the agent may have saved changes meanwhile.
  if (configPaths.length > 1) {
    for (const cfgPath of configPaths) await readConfig(target, cfgPath);
  }
  const errors: string[] = [];
  for (const cfgPath of configPaths) {
    try {
      const { raw, linked, json } = await readConfig(target, cfgPath);
      if (!linked && !(raw !== undefined && target.configKind === "toml-codex" && ceraTables(raw).length)) continue;
      if (target.configKind === "toml-codex") {
        await changeUserFile(cfgPath, raw, editToml(raw!), true);
      } else {
        delete json.mcpServers!.cera;
        await changeUserFile(cfgPath, raw, JSON.stringify(json, null, 2) + "\n", true);
      }
      removed = true;
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  // The agent may still be linked, so its rule stays too.
  if (errors.length) throw new Error(errors.join(" "));

  if (target.rulePath && !(await ruleStillNeeded()) && (await exists(target.rulePath))) {
    const raw = await readUserFile(target.rulePath);
    if (target.ruleKind === "cursor-mdc" && raw === CURSOR_MDC_BODY) {
      if ((await fs.lstat(target.rulePath)).isSymbolicLink()) {
        await changeUserFile(target.rulePath, raw, "", true);
      } else {
        if (await readOptional(target.rulePath) !== raw) {
          throw new Error(`${target.rulePath} was changed by another program. File left unchanged, try again.`);
        }
        await fs.unlink(target.rulePath);
      }
    } else if (raw.includes(RULE_START)) {
      await changeUserFile(target.rulePath, raw, removeMarkdownRule(raw), true);
    }
  }

  return { removed, configPath: target.configPath };
}

async function extractConfiguredMcpCommand(
  target: AgentTarget
): Promise<{ linked: boolean; command: { command: string; args: string[] } | null }> {
  const paths = [target.configPath, ...(target.legacyConfigPaths ?? [])];
  for (const cfgPath of paths) {
    const cfg = await readConfig(target, cfgPath);
    if (!cfg.linked) continue;
    const servers = target.configKind === "toml-codex"
      ? (getStaticTOMLValue(parseTOML(plainToml(cfg.raw!))) as { mcp_servers: Record<string, unknown> }).mcp_servers
      : cfg.json.mcpServers!;
    const entry = servers.cera as { command?: unknown; args?: unknown };
    if (typeof entry.command !== "string" || !entry.command.trim()) return { linked: true, command: null };
    return { linked: true, command: { command: entry.command, args: Array.isArray(entry.args) ? entry.args.map(String) : [] } };
  }
  return { linked: false, command: null };
}

export async function verifyMcpConnection(opts: {
  agentId?: AgentId;
  cliEntryAbsPath: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<McpVerificationResult> {
  const targets = getAgentTargets(opts.home, opts.env);
  const target = opts.agentId ? targets.find((t) => t.id === opts.agentId) : undefined;
  if (opts.agentId && !target) {
    return {
      ok: false,
      agentId: opts.agentId,
      source: "runtime",
      configLinked: false,
      command: "",
      args: [],
      latencyMs: 0,
      tools: [],
      schemaTokens: 0,
      error: `Unknown agent: ${opts.agentId}`,
    };
  }

  let linkedOnDisk = false;
  let configured: { command: string; args: string[] } | null = null;
  let configError: string | undefined;
  if (target) {
    try {
      const inspected = await extractConfiguredMcpCommand(target);
      linkedOnDisk = inspected.linked;
      configured = inspected.command;
    } catch (error) {
      configError = (error as Error).message;
    }
  }
  if (target && (configError || (linkedOnDisk && !configured))) {
    return {
      ok: false,
      agentId: opts.agentId,
      source: "linked-config",
      configLinked: linkedOnDisk,
      command: "",
      args: [],
      latencyMs: 0,
      tools: [],
      schemaTokens: 0,
      error: configError ?? `${target.label} config contains a cera entry with an invalid or missing command`,
    };
  }

  const fallback = resolveCeraMcpCommand(opts.cliEntryAbsPath);
  const resolved = configured || fallback;
  const source: "linked-config" | "runtime" = configured ? "linked-config" : "runtime";
  const timeoutMs = opts.timeoutMs ?? 5000;

  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "cera-probe-"));
  const started = Date.now();
  const transport = new StdioClientTransport({
    command: resolved.command,
    args: resolved.args,
    stderr: "pipe",
    env: { ...(opts.env || process.env), CERA_HOME: tempHome, CERA_KEY_FILE: "" } as Record<string, string>,
  });
  const client = new Client({ name: "cera-console-verifier", version: "0.1.3" });
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const result = await Promise.race([
      (async () => {
        await client.connect(transport);
        const initial = await client.listTools();
        if (resolved.args.includes("--lite") && initial.tools.length === 1 && initial.tools[0].name === "cera_map") {
          await client.callTool({ name: "cera_map", arguments: { full: true } });
          return client.listTools();
        }
        return initial;
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`MCP stdio handshake timed out after ${Math.round(timeoutMs / 1000)}s`)),
          timeoutMs
        );
      }),
    ]);

    const latencyMs = Math.max(1, Date.now() - started);
    const toolNames = result.tools.map((t) => t.name);
    const { countTokens } = await import("../core/tokens.js");
    const schemaTokens = countTokens(JSON.stringify(result.tools));
    const required = ["cera_map", "cera_open", "cera_save", "cera_handoff"];
    const missing = required.filter((r) => !toolNames.includes(r));

    return {
      ok: missing.length === 0,
      agentId: opts.agentId,
      source,
      configLinked: Boolean(configured),
      command: resolved.command,
      args: resolved.args,
      latencyMs,
      tools: toolNames,
      schemaTokens,
      ...(missing.length > 0 ? { error: `Missing tools: ${missing.join(", ")}` } : {}),
    };
  } catch (err: unknown) {
    return {
      ok: false,
      agentId: opts.agentId,
      source,
      configLinked: Boolean(configured),
      command: resolved.command,
      args: resolved.args,
      latencyMs: Math.max(1, Date.now() - started),
      tools: [],
      schemaTokens: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => {});
    await fs.rm(tempHome, { recursive: true, force: true }).catch(() => {});
  }
}
