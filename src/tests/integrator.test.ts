import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type AgentId, getAgentTargets, inspectAgents, linkAgent, unlinkAgent, verifyMcpConnection } from "../integrator/agents.js";
import { CeraStore } from "../core/store.js";

const CLI = path.resolve("dist/cli.js");

async function setup(t: TestContext, id: AgentId, config?: string) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "cera-integrator-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { APPDATA: path.join(home, "AppData") };
  const target = getAgentTargets(home, env).find(a => a.id === id)!;
  await fs.mkdir(path.dirname(target.configPath), { recursive: true });
  if (config !== undefined) await fs.writeFile(target.configPath, config);
  return { home, env, target, read: () => fs.readFile(target.configPath, "utf8") };
}

// Removing a table can leave its blank lines behind. Everything else has to stay.
const compact = (text: string) => text.replace(/(\r?\n){2,}/g, "$1").trim();

// Written by codex-cli 0.180.0: `codex mcp add` and `codex features enable` insert before the end marker.
const CODEX_REWRITE = `model = "x"

# cera:start
[mcp_servers.cera]
command = "/usr/bin/node"
args = ["/x/cli.js", "mcp"]

[mcp_servers.other]
command = "echo"
args = ["hi"]

[features]
web_search_request = true
# cera:end
`;
const CODEX_USER = `model = "x"

[mcp_servers.other]
command = "echo"
args = ["hi"]

[features]
web_search_request = true
`;

test("tables Codex adds inside the Cera markers survive unlink and a second init", async t => {
  const { target, read } = await setup(t, "codex", CODEX_REWRITE);
  await linkAgent(target, CLI, { skipRules: true });
  const relinked = await read();
  assert.match(relinked, /\[mcp_servers\.other\][\s\S]*\[features\]/);
  assert.equal(relinked.match(/^\[mcp_servers\.cera\]/gm)?.length, 1);
  await unlinkAgent(target);
  assert.equal(compact(await read()), compact(CODEX_USER));
  await fs.writeFile(target.configPath, CODEX_REWRITE);
  await unlinkAgent(target);
  assert.equal(compact(await read()), compact(CODEX_USER));
});

test("Codex unlink restores the user's content, including CRLF", async t => {
  const { target, read } = await setup(t, "codex");
  for (const original of [
    'model = "x"\n', 'model = "x"\n\n\n', 'model = "x"\r\n\r\n[features]\r\na = true\r\n',
    'notes = """\n[mcp_servers.cera]\n# cera:start\nkeep\n# cera:end\n"""\n',
    "notes = '''\n[mcp_servers.cera]\nkeep\n'''\nlist = [\n  \"]\", # ]\n  \"[mcp_servers.cera]\",\n]\n",
  ]) {
    await fs.writeFile(target.configPath, original);
    await linkAgent(target, CLI, { skipRules: true });
    const linked = await read();
    if (original.includes("\r\n")) assert.doesNotMatch(linked, /[^\r]\n/);
    await linkAgent(target, CLI, { skipRules: true });
    assert.equal(await read(), linked);
    await unlinkAgent(target);
    assert.equal(compact(await read()), compact(original));
  }
});

test("Codex unlink removes quoted and nested Cera tables but no lookalikes", async t => {
  const { home, env, target, read } = await setup(t, "codex");
  const linked = async () => (await inspectAgents(home, env)).find(a => a.id === "codex")!.linked;
  const keep = '[mcp_servers.cera-two]\ncommand = "a"\n\n# about other\n[mcp_servers.other]\ncommand = "b"\n';
  for (const cera of [
    '[mcp_servers."cera"]\ncommand = "x"\n',
    "[ mcp_servers . 'cera' ] # mine\ncommand = \"\"\"\n[features]\n\"\"\"\n",
    '[mcp_servers.cera]\ncommand = "x"\nargs = [\n  "mcp",\n]\n[mcp_servers.cera.env]\nA = "1"\n[mcp_servers.cera.tools.cera_map]\napproval_mode = "approve"\n',
  ]) {
    await fs.writeFile(target.configPath, cera + keep);
    assert.equal(await linked(), true, cera);
    await unlinkAgent(target);
    assert.equal(compact(await read()), compact(keep));
    assert.equal(await linked(), false);
  }
});

const runCli = async (home: string, env: Record<string, string>, ...args: string[]) => {
  const options = { env: { ...process.env, ...env, HOME: home, USERPROFILE: home, CERA_HOME: path.join(home, ".cera") } };
  try {
    return { code: 0, ...await promisify(execFile)(process.execPath, [CLI, ...args], options) };
  } catch (error) {
    return error as { code: number; stdout: string; stderr: string };
  }
};

test("an unreadable config is reported, kept as is and does not stop the other agents", async t => {
  const jsonc = '{\n  // mine\n  "mcpServers": { "cera": { "command": "x" } }\n}\n';
  const { home, env, target: cursor, read } = await setup(t, "cursor", jsonc);
  const windsurf = getAgentTargets(home, env).find(a => a.id === "windsurf")!;
  await fs.mkdir(path.dirname(windsurf.configPath), { recursive: true });
  await fs.mkdir(path.dirname(cursor.rulePath!), { recursive: true });
  const rule = "<!-- cera:start -->\nold\n<!-- cera:end -->\n";
  await fs.writeFile(cursor.rulePath!, rule);

  const status = (await inspectAgents(home, env)).find(a => a.id === "cursor")!;
  assert.equal(status.linked, false);
  assert.match(status.configError ?? "", /Invalid JSON/);
  assert.match((await runCli(home, env, "doctor")).stdout, /\[UNREADABLE\] Cursor/);

  const dryRun = await runCli(home, env, "init", "--dry-run");
  assert.equal(dryRun.code, 1, dryRun.stdout);
  await assert.rejects(fs.access(windsurf.configPath));

  const init = await runCli(home, env, "init", "--no-open");
  assert.equal(init.code, 1);
  assert.match(init.stderr, /Cursor.*Invalid JSON/);
  assert.match(init.stdout, /\[LINKED\]\s+Windsurf/);
  assert.match(init.stdout, /linked 1 agent\./);

  const unlink = await runCli(home, env, "unlink");
  assert.equal(unlink.code, 1);
  assert.match(unlink.stderr, /Cursor.*Invalid JSON/);
  assert.match(unlink.stdout, /\[UNLINKED\] Windsurf/);
  assert.equal(await read(), jsonc);
  assert.equal(await fs.readFile(cursor.rulePath!, "utf8"), rule);

  const probe = await verifyMcpConnection({ agentId: "cursor", cliEntryAbsPath: CLI, home, env });
  assert.equal(probe.ok, false);
  assert.match(probe.error ?? "", /Invalid JSON/);
});

test("damaged TOML and unexpected JSON shapes are unreadable rather than unlinked", async t => {
  for (const [id, config] of [
    ["codex", '[mcp_servers.cera]\ncommand = "x\n'], ["codex", 'mcp_servers = { cera = { command = "x" } }\n'],
    ["codex", 'mcp_servers.cera.command = "x"\n'], ["codex", '[mcp_servers]\ncera = { command = "x" }\n'],
    ["cursor", "[]"], ["cursor", "null"], ["cursor", '{"mcpServers":[]}'],
  ] as const) {
    const { home, env, target, read } = await setup(t, id, config);
    assert.ok((await inspectAgents(home, env)).find(a => a.id === id)!.configError, config);
    await assert.rejects(linkAgent(target, CLI, { skipRules: true }), /unchanged/);
    await assert.rejects(unlinkAgent(target), /unchanged/);
    assert.equal(await read(), config);
  }
  const { home, env } = await setup(t, "cursor", "");
  assert.ok((await inspectAgents(home, env)).every(a => !a.linked && !a.configError));
});

test("a shared rule stays while the other agent's config cannot be read", async t => {
  const { home, env, target: gemini } = await setup(t, "gemini-cli", "{}");
  const targets = getAgentTargets(home, env);
  const antigravity = targets.find(a => a.id === "antigravity")!;
  await linkAgent(gemini, CLI);
  await fs.mkdir(path.dirname(antigravity.configPath), { recursive: true });
  await fs.writeFile(antigravity.configPath, '{ /* mine */ "mcpServers": { "cera": {} } }');
  await unlinkAgent(gemini, { sharedTargets: targets });
  assert.match(await fs.readFile(gemini.rulePath!, "utf8"), /cera_map/);
});

test("linking keeps private file modes and writes through symbolic links", { skip: process.platform === "win32" }, async t => {
  const { home, target, read } = await setup(t, "claude-code");
  const real = path.join(home, "dotfiles", "claude.json");
  await fs.mkdir(path.dirname(real));
  await fs.writeFile(real, '{"token":"secret"}', { mode: 0o600 });
  await fs.symlink(path.join("dotfiles", "claude.json"), target.configPath);
  const check = async () => {
    assert.ok((await fs.lstat(target.configPath)).isSymbolicLink());
    assert.equal(((await fs.stat(real)).mode & 0o777).toString(8), "600");
    assert.deepEqual(await fs.readdir(path.dirname(real)), ["claude.json"]);
  };
  await linkAgent(target, CLI);
  await check();
  assert.match(await fs.readFile(real, "utf8"), /"cera"/);
  await unlinkAgent(target);
  await check();
  assert.doesNotMatch(await read(), /"cera"/);

  await fs.rm(real);
  await assert.rejects(linkAgent(target, CLI), /broken symbolic link/);
  assert.ok((await fs.lstat(target.configPath)).isSymbolicLink());
});

test("a rule block with a lost end marker cannot swallow the user's text", async t => {
  const { target } = await setup(t, "claude-code");
  const user = "# Mine\n<!-- cera:start -->\nold\n\n# Also mine\n";
  await fs.mkdir(path.dirname(target.rulePath!), { recursive: true });
  await fs.writeFile(target.rulePath!, user);
  await linkAgent(target, CLI);
  await linkAgent(target, CLI);
  assert.ok((await fs.readFile(target.rulePath!, "utf8")).startsWith(user));
  await unlinkAgent(target);
  assert.equal(await fs.readFile(target.rulePath!, "utf8"), user);
});

test("each change keeps a fresh backup beside the first original, never more than two", async t => {
  const original = '{"mcpServers":{"mine":{"command":"a"}}}';
  const { target, read } = await setup(t, "claude-code", original);
  await fs.chmod(target.configPath, 0o600);
  await fs.mkdir(path.dirname(target.rulePath!), { recursive: true });
  await fs.writeFile(target.rulePath!, "# Mine\n");
  const first = `${target.configPath}.cera.bak`;
  const latest = `${target.configPath}.cera.latest.bak`;
  await linkAgent(target, CLI);
  assert.equal(await fs.readFile(first, "utf8"), original);

  let edited = "";
  for (const change of [() => linkAgent(target, CLI, { lite: true }), () => unlinkAgent(target)]) {
    const config = JSON.parse(await read());
    config.edits = (config.edits ?? 0) + 1;
    edited = JSON.stringify(config);
    await fs.writeFile(target.configPath, edited);
    await change();
    assert.equal(await fs.readFile(latest, "utf8"), edited);
    assert.equal(await fs.readFile(first, "utf8"), original);
  }
  assert.match(await fs.readFile(`${target.rulePath}.cera.latest.bak`, "utf8"), /# Mine[\s\S]+cera_map/);
  if (process.platform !== "win32") assert.equal((await fs.stat(latest)).mode & 0o777, 0o600);

  await linkAgent(target, CLI);
  const before = await fs.readFile(latest, "utf8");
  await linkAgent(target, CLI); // Nothing changes, so the useful backup stays.
  assert.equal(await fs.readFile(latest, "utf8"), before);
  const names = (await fs.readdir(path.dirname(target.configPath))).filter(n => n.startsWith(".claude.json"));
  assert.deepEqual(names.sort(), [".claude.json", ".claude.json.cera.bak", ".claude.json.cera.latest.bak"]);
});

test("a config that Cera already changed is never saved as the original", async t => {
  const { target } = await setup(t, "cursor");
  await linkAgent(target, CLI);
  await linkAgent(target, CLI, { lite: true });
  await assert.rejects(fs.access(`${target.configPath}.cera.bak`));
  await fs.access(`${target.configPath}.cera.latest.bak`);
});

test("linking again keeps the paths of an encrypted home", async t => {
  const { target, read } = await setup(t, "cursor");
  await linkAgent(target, CLI);
  const config = JSON.parse(await read());
  config.mcpServers.cera.env = { CERA_HOME: "/vault", CERA_KEY_FILE: "/key" };
  await fs.writeFile(target.configPath, JSON.stringify(config));
  await linkAgent(target, CLI, { lite: true });
  const { cera } = JSON.parse(await read()).mcpServers;
  assert.deepEqual(cera.env, { CERA_HOME: "/vault", CERA_KEY_FILE: "/key" });
  assert.ok(cera.args.includes("--lite"));
});

test("a Codex config with a byte order mark can be linked and unlinked", async t => {
  const { target, read } = await setup(t, "codex", '\uFEFFmodel = "x"\n');
  await linkAgent(target, CLI, { skipRules: true });
  assert.match(await read(), /^\uFEFFmodel = "x"\n[\s\S]*\[mcp_servers\.cera\]/);
  await unlinkAgent(target);
  assert.equal(compact(await read()), 'model = "x"');
});

test("a lost encrypted home can be restored with its environment still set", async t => {
  const { home, env } = await setup(t, "cursor");
  const [plain, vault, key, copy, lost] = ["plain", "vault", "key", "copy", "lost"].map(name => path.join(home, name));
  await new CeraStore(plain, undefined).saveEntry({ tablet: "demo", text: "keep" });
  await new CeraStore(plain, undefined).backup(vault, false, key);
  await new CeraStore(vault, key).backup(copy);
  await fs.rm(vault, { recursive: true });
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [CLI, ...args],
    { env: { ...process.env, ...env, HOME: home, USERPROFILE: home, CERA_HOME: vault, CERA_KEY_FILE: key } });
  assert.match((await cli("restore", copy, lost)).stdout, /restore complete, tablets: 1/);
  assert.equal((await new CeraStore(lost, key).getTablet("demo"))?.entries[0].text, "keep");
});
