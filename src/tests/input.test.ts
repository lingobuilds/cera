import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CeraStore } from "../core/store.js";
import { inspectAgents } from "../integrator/agents.js";
import { startUiServer } from "../ui/server.js";

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));
const execFileAsync = promisify(execFile);

async function tempDir(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-input-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("CLI boolean flags before positional args work, doctor lists unreadable tablets, and save reports unresolved IDs", { skip: process.platform === "win32" }, async t => {
  const dir = await tempDir(t);
  const home = path.join(dir, ".cera");
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, CERA_HOME: home };
  const run = (...args: string[]) => execFileAsync(process.execPath, [CLI, ...args], { env });

  const store = new CeraStore(home);
  const first = await store.saveEntry({ tablet: "demo", text: "archived note" });
  await store.saveEntry({ tablet: "demo", text: "active note", resolveIds: [first.entry.id] });

  // Boolean flag before positional argument must not swallow the tablet ID.
  const opened = await run("open", "--archive", "demo");
  assert.match(opened.stdout, /TABLET demo/);
  assert.match(opened.stdout, /archived note/);

  // `cera save --resolve` must report unmatched IDs just like MCP `cera_save`.
  const saved = await run("save", "demo", "new note", "--resolve", "deadbeefcafe");
  assert.match(saved.stdout, /NOT RESOLVED[^]*deadbeefcafe/);

  // `cera doctor` must report unreadable tablets instead of hiding them.
  const damagedPath = path.join(store.tabletsDir, "damaged.md");
  await fs.writeFile(damagedPath, "");
  const doc = await run("doctor");
  assert.match(doc.stdout, /UNREADABLE.*damaged/);
  await fs.unlink(damagedPath);

  const vds = new CeraStore(path.join(dir, "vds"));
  await vds.saveEntry({ tablet: "remote", text: "from remote" });
  const bin = path.join(dir, "bin");
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, "ssh"),
    `#!/bin/sh\nexport CERA_HOME='${vds.rootDir}'\nexec sh -c "$4"\n`,
    { mode: 0o755 }
  );
  await fs.writeFile(
    path.join(bin, "cera"),
    `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`,
    { mode: 0o755 }
  );
  const syncEnv = { ...env, PATH: bin + path.delimiter + process.env.PATH };
  const dry = await execFileAsync(process.execPath, [CLI, "sync", "--dry-run", "vds"], { env: syncEnv });
  assert.match(dry.stdout, /DRY RUN/);
  assert.match(dry.stdout, /\+ remote \(new\)/);
});

test("CLI rejects unknown options, extra arguments and bad numbers before it acts", async t => {
  const home = await tempDir(t);
  const run = (...args: string[]) => execFileAsync(process.execPath, [CLI, ...args], { env: { ...process.env, CERA_HOME: home } });
  await new CeraStore(home).saveEntry({ tablet: "demo", text: "seed" });
  await assert.rejects(run("save", "demo", "text", "--knd", "decision"), /Unknown option '--knd' for cera save/);
  await assert.rejects(run("map", "demo"), /Unexpected argument 'demo'/);
  for (const page of ["0", "x", "1.5"]) await assert.rejects(run("map", "--page", page), /Invalid --page/);
  await assert.rejects(run("ui", "--no-open", "--port", "99999"), /Invalid --port/);
  const { handoff } = await new CeraStore(home).addHandoff({ tablet: "demo", from: "codex", to: "cli", task: "x" });
  assert.match((await run("done", "demo#" + handoff.id)).stdout, /^DONE handoff #\w+ on demo/);
  assert.equal((await new CeraStore(home).getTablet("demo"))?.entries.length, 1);
});

test("CLI rejects missing values on --resolve and rejects --archive=false/--cold=false", async t => {
  const dir = await tempDir(t);
  const home = path.join(dir, ".cera");
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, CERA_HOME: home };
  const run = (...args: string[]) => execFileAsync(process.execPath, [CLI, ...args], { env });

  const store = new CeraStore(home);
  await store.saveEntry({ tablet: "demo", text: "seed note" });

  await assert.rejects(run("save", "demo", "new note", "--resolve"), /--resolve/);
  await assert.rejects(run("open", "--archive=false", "demo"), /--archive/);
  await assert.rejects(run("map", "--cold=false"), /--cold/);
});

test("CLI rejects comma-only --resolve and incompatible --tablet flags on map", async t => {
  const dir = await tempDir(t);
  const home = path.join(dir, ".cera");
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, CERA_HOME: home };
  const run = (...args: string[]) => execFileAsync(process.execPath, [CLI, ...args], { env });

  const store = new CeraStore(home);
  await store.saveEntry({ tablet: "demo", text: "seed note" });

  await assert.rejects(run("save", "demo", "new note", "--resolve", ","), /--resolve/);
  await assert.rejects(run("map", "--tablet", "demo", "--cold"), /--cold/);
  await assert.rejects(run("map", "--tablet", "demo", "--page", "2"), /--page/);
});

test("Turkish non-ASCII tablet exact reference lookup, and case-insensitive local refs work", async t => {
  const store = new CeraStore(await tempDir(t));
  const secretLong = "Ödeme anahtarı " + "detay ".repeat(40) + "GIZLI-SON-TOKEN";
  const saved = await store.saveEntry({ tablet: "Ödeme", text: secretLong, agent: "codex" });

  // Unscoped and scoped exact reference lookup using the Turkish tablet name must return full untruncated text.
  const globalRef = await store.searchMemory(`Ödeme#${saved.entry.id}`, { agent: "codex" });
  assert.equal(globalRef.hits.length, 1, `expected 1 hit for Ödeme#${saved.entry.id}`);
  assert.ok(globalRef.wire.includes("GIZLI-SON-TOKEN"), `expected untruncated note, got: ${globalRef.wire}`);

  const scopedRef = await store.searchMemory(`Ödeme#${saved.entry.id}`, { tablet: "Ödeme", recordUsage: false });
  assert.equal(scopedRef.hits.length, 1);
  assert.ok(scopedRef.wire.includes("GIZLI-SON-TOKEN"));

  // Case-insensitive / Turkish-equivalent prefixes in resolveIds, handoffs, and forgetNote must work; other tablets rejected.
  const nextNote = await store.saveEntry({ tablet: "Ödeme", text: "step one", kind: "next", agent: "codex" });
  const resolved = await store.saveEntry({
    tablet: "Ödeme", text: "step two", kind: "next", agent: "codex",
    resolveIds: [`ödeme#${nextNote.entry.id}`, `Ağrı#${nextNote.entry.id}`],
  });
  assert.equal(resolved.resolvedCount, 1);
  assert.deepEqual(resolved.unresolvedIds, [`Ağrı#${nextNote.entry.id}`]);

  const apiNote = await store.saveEntry({ tablet: "api", text: "old api step", kind: "next", agent: "codex" });
  const apiRes = await store.saveEntry({
    tablet: "api", text: "new api step", kind: "next", agent: "codex", resolveIds: [`API#${apiNote.entry.id}`],
  });
  assert.equal(apiRes.resolvedCount, 1);

  const ho = await store.addHandoff({ tablet: "Ödeme", from: "claude", to: "codex", task: "check billing" });
  const done = await store.completeHandoff({ tablet: "Ödeme", handoffId: `ödeme#${ho.handoff.id}`, agent: "codex" });
  assert.equal(done?.handoffs.find(h => h.id === ho.handoff.id)?.status, "done");
});

test("CLI help/init/unlink work on encrypted homes without CERA_KEY_FILE and -h in save text is not hijacked", async t => {
  const dir = await tempDir(t);
  const plain = path.join(dir, "plain");
  const enc = path.join(dir, "enc");
  const key = path.join(dir, "cera.key");
  const ps = new CeraStore(plain);
  await ps.saveEntry({ tablet: "sec", text: "secret", agent: "codex" });
  await ps.backup(enc, false, key);

  const encEnv = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, CERA_HOME: enc, CERA_KEY_FILE: "" };
  const helpOut = await execFileAsync(process.execPath, [CLI, "help"], { env: encEnv });
  assert.match(helpOut.stdout, /cera — warm memory tablets/);

  const initOut = await execFileAsync(process.execPath, [CLI, "init", "--agents", "cursor", "--no-open", "--no-rules"], { env: encEnv });
  assert.match(initOut.stdout, /\[LINKED\]/);

  const unlinkOut = await execFileAsync(process.execPath, [CLI, "unlink", "--agents", "cursor"], { env: encEnv });
  assert.match(unlinkOut.stdout, /\[UNLINKED\]/);

  // `-h` inside note text (or after `--`) must save the note rather than printing help.
  const cliHome = path.join(dir, "cli-home");
  const cliEnv = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, CERA_HOME: cliHome, CERA_KEY_FILE: "" };
  const s1 = await execFileAsync(process.execPath, [CLI, "save", "demo", "--", "-h", "prints", "help"], { env: cliEnv });
  assert.match(s1.stdout, /SAVED demo/);
  const s2 = await execFileAsync(process.execPath, [CLI, "save", "demo", "Use", "-h", "for", "help"], { env: cliEnv });
  assert.match(s2.stdout, /SAVED demo/);
  const demo = await new CeraStore(cliHome).getTablet("demo");
  assert.deepEqual(demo?.entries.map(e => e.text), ["-h prints help", "Use -h for help"]);

  // Explicit `cera -h` and `cera save -h` still show help.
  const h1 = await execFileAsync(process.execPath, [CLI, "-h"], { env: cliEnv });
  assert.match(h1.stdout, /Commands:/);
  const h2 = await execFileAsync(process.execPath, [CLI, "save", "-h"], { env: cliEnv });
  assert.match(h2.stdout, /Commands:/);
});

test("handoff claim/complete accept printed #id and tablet#id forms", async t => {
  const store = new CeraStore(await tempDir(t));
  const h1 = await store.addHandoff({ tablet: "demo", from: "claude", to: "codex", task: "ship feature" });
  const h2 = await store.addHandoff({ tablet: "İstanbul", from: "claude", to: "codex", task: "turkish task" });

  // Claim with #id and complete with tablet#id; cross-tablet reference must still be rejected.
  await assert.rejects(
    store.setHandoffProgress({ tablet: "demo", handoffId: `other#${h1.handoff.id}`, agent: "codex", stage: "working" }),
    /No such open task/
  );
  const claimed = await store.setHandoffProgress({
    tablet: "demo", handoffId: `#${h1.handoff.id}`, agent: "codex", stage: "working",
  });
  assert.equal(claimed.handoffs[0].progress?.stage, "working");
  const done1 = await store.completeHandoff({ tablet: "demo", handoffId: `demo#${h1.handoff.id}`, agent: "codex" });
  assert.equal(done1?.handoffs.find(h => h.id === h1.handoff.id)?.status, "done");

  assert.equal(await store.completeHandoff({ tablet: "İstanbul", handoffId: `other#${h2.handoff.id}`, agent: "codex" }), null);
  const done2 = await store.completeHandoff({ tablet: "İstanbul", handoffId: `İstanbul#${h2.handoff.id}`, agent: "codex" });
  assert.equal(done2?.handoffs.find(h => h.id === h2.handoff.id)?.status, "done");
});

test("CLI done prints a reusable task ID for a qualified reference", async t => {
  const home = await tempDir(t);
  const { handoff } = await new CeraStore(home).addHandoff({ tablet: "demo", from: "codex", to: "cli", task: "test" });
  const { stdout } = await execFileAsync(process.execPath, [CLI, "done", "demo", "demo#" + handoff.id], {
    env: { ...process.env, CERA_HOME: home },
  });
  assert.equal(stdout.trim(), `DONE handoff #${handoff.id} on demo`);
});

test("Turkish dotted-I exact reference lookup returns the complete note beyond 160 chars", async t => {
  const store = new CeraStore(await tempDir(t));
  const fullText = "Başlangıç " + "detay ".repeat(40) + "SON-KELIME";
  const saved = await store.saveEntry({ tablet: "İstanbul", text: fullText, agent: "codex" });
  const res = await store.searchMemory(`İstanbul#${saved.entry.id}`, { recordUsage: false });
  assert.equal(res.hits.length, 1);
  assert.ok(res.wire.includes("SON-KELIME"), `expected complete note in wire, got: ${res.wire}`);
});

test("searchMemory resolves NFD-decomposed Turkish tablet#id references to the full note", async t => {
  const store = new CeraStore(await tempDir(t));
  const longNote = "Ödeme detayları " + "bilgi ".repeat(40) + "NFD-SON-PARCA";
  const saved = await store.saveEntry({ tablet: "Ödeme", text: longNote, agent: "codex" });
  const istanbul = await store.saveEntry({ tablet: "İstanbul", text: "Boğaz " + "not ".repeat(45) + "IST-SON", agent: "codex" });

  const nfdOdemeRef = `${"Ödeme".normalize("NFD")}#${saved.entry.id}`;
  const nfdIstRef = `${"İstanbul".normalize("NFD")}#${istanbul.entry.id}`;
  assert.notEqual(nfdOdemeRef, `Ödeme#${saved.entry.id}`);

  const foundOdeme = await store.searchMemory(nfdOdemeRef, { recordUsage: false });
  assert.equal(foundOdeme.hits.length, 1);
  assert.ok(foundOdeme.wire.includes("NFD-SON-PARCA"), `expected untruncated note, got: ${foundOdeme.wire}`);

  const foundScoped = await store.searchMemory(nfdOdemeRef, { tablet: "Ödeme", recordUsage: false });
  assert.equal(foundScoped.hits.length, 1);
  assert.ok(foundScoped.wire.includes("NFD-SON-PARCA"));

  const foundIst = await store.searchMemory(nfdIstRef, { recordUsage: false });
  assert.equal(foundIst.hits.length, 1);
  assert.ok(foundIst.wire.includes("IST-SON"));
});

test("console POST rejects non-object JSON", async t => {
  const dir = await tempDir(t);
  const store = new CeraStore(path.join(dir, ".cera"));

  const ui = await startUiServer({ store, cliEntryAbsPath: CLI, port: 0, agentHome: dir, agentEnv: {} });
  t.after(() => ui.close());
  for (const [endpoint, body] of [
    ["/api/save", "null"],
    ["/api/save", "[]"],
    ["/api/handoff", "null"],
    ["/api/tablet/state", "null"],
    ["/api/agents/toggle", "null"],
  ] as const) {
    const res = await fetch(`${ui.url}${endpoint}`, { method: "POST", headers: ui.headers, body });
    assert.equal(res.status, 400, `${endpoint} ${body}`);
    const payload = (await res.json()) as { error?: string };
    assert.match(payload.error ?? "", /Expected a JSON object/, `${endpoint} ${body}: ${payload.error}`);
  }
});

test("console API rejects non-string/non-boolean coercions and CLI ignores Object.prototype in unknown command hints", async t => {
  const dir = await tempDir(t);
  const store = new CeraStore(path.join(dir, "home"));
  await store.saveEntry({ tablet: "sealed-proj", text: "hello", agent: "codex" });
  await store.updateTabletState("sealed-proj", { sealed: true });

  const ui = await startUiServer({ store, cliEntryAbsPath: CLI, port: 0, agentHome: dir, agentEnv: {} });
  t.after(() => ui.close());

  const badSave = await fetch(`${ui.url}/api/save`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ tablet: { bad: 1 }, text: ["a", "b"] }),
  });
  assert.equal(badSave.status, 400);
  assert.equal(await store.getTablet("object-object"), null);

  const badHandoff = await fetch(`${ui.url}/api/handoff`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ tablet: { bad: 1 }, task: "do thing" }),
  });
  assert.equal(badHandoff.status, 400);

  const badState = await fetch(`${ui.url}/api/tablet/state`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ id: "sealed-proj", reheat: "false" }),
  });
  assert.equal(badState.status, 400);
  assert.equal((await store.getTablet("sealed-proj"))?.sealed, true, "reheat:'false' must not unseal tablet");

  await assert.rejects(
    execFileAsync(process.execPath, [CLI, "constructor"], { env: { ...process.env, CERA_HOME: store.rootDir } }),
    (err: { stderr?: string }) => {
      assert.match(err.stderr ?? "", /Unknown command 'constructor'/);
      assert.doesNotMatch(err.stderr ?? "", /function Object/);
      return true;
    }
  );
});

test("console agent endpoints reject type coercions and CLI rejects --__proto__", async t => {
  const dir = await tempDir(t);
  const home = path.join(dir, "home");
  const store = new CeraStore(home);
  await store.saveEntry({ tablet: "demo", text: "keep", agent: "codex" });

  // 1. Console /api/agents/toggle and /api/agents/verify must reject non-boolean/non-string inputs.
  const ui = await startUiServer({ store, cliEntryAbsPath: CLI, port: 0, agentHome: dir, agentEnv: {} });
  t.after(() => ui.close());

  const badToggleStr = await fetch(`${ui.url}/api/agents/toggle`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ id: "codex", enable: "false" }),
  });
  assert.equal(badToggleStr.status, 400);
  assert.equal((await inspectAgents(dir, {})).find(a => a.id === "codex")?.linked, false, "enable:'false' must not link codex");

  const badToggleMissing = await fetch(`${ui.url}/api/agents/toggle`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ id: "codex" }),
  });
  assert.equal(badToggleMissing.status, 400);

  const badVerify = await fetch(`${ui.url}/api/agents/verify`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ id: 123 }),
  });
  assert.equal(badVerify.status, 400);

  // 2. CLI must reject unknown --__proto__ flag instead of silently ignoring it on a plain object.
  await assert.rejects(
    execFileAsync(process.execPath, [CLI, "doctor", "--__proto__"], { env: { ...process.env, CERA_HOME: home } }),
    /Unknown option '--__proto__'/
  );
  await assert.rejects(
    execFileAsync(process.execPath, [CLI, "map", "--__proto__", "foo"], { env: { ...process.env, CERA_HOME: home } }),
    /Unknown option '--__proto__'/
  );
});

test("console POST /api/save respects explicit slot: null instead of auto-mounting", async t => {
  const dir = await tempDir(t);
  const store = new CeraStore(path.join(dir, "home"));
  const ui = await startUiServer({ store, cliEntryAbsPath: CLI, port: 0, agentHome: dir, agentEnv: {} });
  t.after(() => ui.close());

  const createRes = await fetch(`${ui.url}/api/save`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ tablet: "shelf-proj", text: "stay on shelf", slot: null }),
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json() as { tablet: { slot: number | null } };
  assert.equal(created.tablet.slot, null, "explicit slot:null on create must keep tablet on shelf");

  const mounted = await store.saveEntry({ tablet: "mounted-proj", text: "auto slot" });
  assert.equal(mounted.tablet.slot, 1);
  const ejectRes = await fetch(`${ui.url}/api/save`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ tablet: "mounted-proj", text: "move to shelf", slot: null }),
  });
  assert.equal(ejectRes.status, 200);
  const ejected = await ejectRes.json() as { tablet: { slot: number | null } };
  assert.equal(ejected.tablet.slot, null, "explicit slot:null on update must eject tablet to shelf");
});

test("searchMemory does not hijack URLs, file paths, or CSS colors with #hex fragments as tablet references", async t => {
  const dir = await tempDir(t);
  const store = new CeraStore(dir);
  await store.saveEntry({
    tablet: "design",
    text: "Primary accent color:#ff00aa and spec docs/spec.md#a1b2c3 https://github.com/org/repo/pull/7#deadbeef0123",
    agent: "codex",
  });

  const byUrl = await store.searchMemory("https://github.com/org/repo/pull/7#deadbeef0123");
  assert.equal(byUrl.hits.length, 1, "URL with 12-hex fragment must match via normal search");

  const byColor = await store.searchMemory("color:#ff00aa");
  assert.equal(byColor.hits.length, 1, "CSS color:#hex6 must match via normal search");

  const byPath = await store.searchMemory("docs/spec.md#a1b2c3");
  assert.equal(byPath.hits.length, 1, "file path with #hex6 must match via normal search");
});
