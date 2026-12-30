import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseTabletMarkdown, renderMapWire, serializeTabletMarkdown } from "../core/format.js";
import { recoverOverflow } from "../core/history.js";
import { withFileLock } from "../core/lock.js";
import { CeraStore } from "../core/store.js";
import { startUiServer } from "../ui/server.js";

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));
const execFileAsync = promisify(execFile);

async function tempDir(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-damage-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("non-object archive lines such as JSON arrays do not crash openTablet or inflate archivedCount", async t => {
  const store = new CeraStore(await tempDir(t));
  const first = await store.saveEntry({ tablet: "demo", text: "real archived note" });
  await store.saveEntry({ tablet: "demo", text: "active note", resolveIds: [first.entry.id] });

  const archiveFile = path.join(store.archiveDir, "demo.jsonl");
  await fs.appendFile(archiveFile, "null\n[]\n123\n\"str\"\n");

  const opened = await store.openTablet("demo", { includeArchive: true });
  assert.ok(opened);
  assert.match(opened.wire, /real archived note/);
  assert.equal(opened.tablet.archivedCount, 1);
  assert.equal((await store.readArchive("demo", 10)).length, 1);
});

test("searchMemory does not crash on archive JSON rows with non-string id/kind/agent/at", async t => {
  const store = new CeraStore(await tempDir(t));
  const first = await store.saveEntry({ tablet: "demo", text: "good archive keyword", agent: "codex" });
  await store.saveEntry({ tablet: "demo", text: "active note", resolveIds: [first.entry.id], agent: "codex" });

  await fs.appendFile(
    path.join(store.archiveDir, "demo.jsonl"),
    [
      JSON.stringify({ id: 123, kind: 456, agent: true, at: 999, text: "weird keyword row" }),
      JSON.stringify({ id: 124, kind: null, agent: null, at: 998, text: "weird keyword row" }),
      JSON.stringify({ text: "bare keyword without metadata" }),
    ].join("\n") + "\n"
  );

  // Cold build + warm search must both succeed without TypeError in hits.sort or renderSearchWire.
  const r1 = await store.searchMemory("weird", { recordUsage: false });
  assert.equal(r1.hits.length, 2);
  assert.match(r1.wire, /weird keyword row/);
  const r2 = await store.searchMemory("bare", { recordUsage: false });
  assert.equal(r2.hits.length, 1);
  assert.match(r2.wire, /bare keyword without metadata/);
});

test("activity ignores rows with invalid field types", async t => {
  const dir = await tempDir(t);
  const store = new CeraStore(path.join(dir, ".cera"));
  await store.saveEntry({ tablet: "demo", text: "hello", agent: "codex" });
  await fs.appendFile(
    store.activityPath,
    JSON.stringify({ at: 123, agent: null, action: 999, detail: {} }) + "\n"
  );

  const activity = await store.getActivity(20);
  assert.ok(activity.length >= 1);
  assert.ok(
    activity.every(
      e => typeof e.at === "string" && typeof e.agent === "string" &&
        typeof e.action === "string" && typeof e.detail === "string"
    ),
    `malformed activity row leaked: ${JSON.stringify(activity)}`
  );
});

test("invalid activity rows do not hide recent events across log rotation", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "demo", text: "first", agent: "codex" });
  const invalid = JSON.stringify({ agent: 42 }) + "\n";
  await fs.appendFile(store.activityPath, invalid);
  await fs.rename(store.activityPath, store.activityPath + ".previous");
  await store.saveEntry({ tablet: "demo", text: "second", agent: "cursor" });
  await fs.appendFile(store.activityPath, invalid);
  assert.deepEqual((await store.getActivity(2)).map(row => row.agent), ["cursor", "codex"]);
});

test("encrypted home without cera-vault.json is still blocked when ciphertext remains in rotated logs or search index", async t => {
  const dir = await tempDir(t);
  const plain = path.join(dir, "plain");
  const enc = path.join(dir, "enc");
  const key = path.join(dir, "vault.key");
  const ps = new CeraStore(plain);
  await ps.saveEntry({ tablet: "secret", text: "classified", agent: "codex" });
  await ps.backup(enc, false, key);
  const es = new CeraStore(enc, key);
  await es.searchMemory("classified"); // writes encrypted .search/secret.v1.idx

  await fs.rm(path.join(enc, "cera-vault.json"));
  await fs.rm(path.join(enc, "tablets"), { recursive: true, force: true });
  await fs.rm(path.join(enc, "archive"), { recursive: true, force: true });
  await fs.rm(path.join(enc, "stats.json"), { force: true });
  await fs.rename(path.join(enc, "activity.jsonl"), path.join(enc, "activity.jsonl.previous"));

  // Must refuse to open as plaintext when activity.jsonl.previous holds ciphertext.
  assert.throws(() => new CeraStore(enc, ""), /Encrypted home without cera-vault\.json/);

  // Must also refuse when only .search/*.v1.idx holds ciphertext.
  await fs.rm(path.join(enc, "activity.jsonl.previous"));
  assert.throws(() => new CeraStore(enc, ""), /Encrypted home without cera-vault\.json/);
});

test("corrupted partial lock starting with a live PID recovers once past stale grace period", async t => {
  const dir = await tempDir(t);
  const lock = path.join(dir, "tablet.lock");
  const old = new Date(Date.now() - 86_400_000);
  await fs.writeFile(lock, `${process.pid}-partial`);
  await fs.utimes(lock, old, old);

  const started = Date.now();
  const entered = await withFileLock(lock, async () => "recovered");
  assert.equal(entered, "recovered");
  assert.ok(Date.now() - started < 2000, "stale corrupt lock should recover promptly");
});

test("torn final line in encrypted activity.jsonl does not crash getActivity or console /api/state while archives stay strict", async t => {
  const dir = await tempDir(t);
  const plainDir = path.join(dir, "plain");
  const encDir = path.join(dir, "enc");
  const keyFile = path.join(dir, "cera.key");
  const plain = new CeraStore(plainDir, undefined);
  const first = await plain.saveEntry({ tablet: "demo", text: "archived secret", agent: "codex" });
  await plain.saveEntry({ tablet: "demo", text: "active secret", resolveIds: [first.entry.id], agent: "codex" });
  await plain.backup(encDir, false, keyFile);

  const enc = new CeraStore(encDir, keyFile);
  await enc.saveEntry({ tablet: "demo", text: "logged event", agent: "codex" });
  // Simulate a crash mid-append leaving a truncated ciphertext line in activity.jsonl.
  await fs.appendFile(enc.activityPath, '"cera:v1:truncated-incomplete-row');

  const events = await enc.getActivity(20);
  assert.equal(events.length, 1);
  assert.equal(events[0].action, "save");

  const ui = await startUiServer({ store: enc, cliEntryAbsPath: CLI, port: 0, agentHome: dir, agentEnv: {} });
  t.after(() => ui.close());
  const stateRes = await fetch(`${ui.url}/api/state`, { headers: ui.headers });
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json() as { activity: { action: string }[] };
  assert.equal(state.activity.length, 1);

  // Encrypted archives must still fail strictly on corrupted ciphertext.
  const archPath = path.join(enc.archiveDir, "demo.jsonl");
  await fs.appendFile(archPath, '"cera:v1:tampered-row"\n');
  await assert.rejects(enc.openTablet("demo", { includeArchive: true }), /vault authentication failed/i);
});

test("recoverOverflow rejects malformed JSON, non-object, empty data, and impossible targetRev journals while keeping files intact", async t => {
  const dir = await tempDir(t);
  const archive = path.join(dir, "demo.jsonl");
  const pending = archive + ".pending";
  const row = JSON.stringify({ id: "abcdef123456", kind: "fact", text: "keep", agent: "codex", at: "2026-01-01T00:00:00.000Z" }) + "\n";
  await fs.writeFile(archive, row);
  const size = Buffer.byteLength(row);

  const badJournals: { label: string; content: string; rev: number | undefined }[] = [
    { label: "null JSON", content: "null", rev: 1 },
    { label: "truncated JSON", content: "{\"size\":", rev: 1 },
    { label: "empty data at matching rev", content: JSON.stringify({ size, data: "", targetRev: 1, revisions: 1 }), rev: 1 },
    { label: "zero targetRev", content: JSON.stringify({ size, data: "", targetRev: 0, revisions: 1 }), rev: undefined },
    { label: "targetRev smaller than revisions", content: JSON.stringify({ size, data: "x\n", targetRev: 1, revisions: 2 }), rev: 1 },
    { label: "revisions over max", content: JSON.stringify({ size, data: "x\n", targetRev: 200, revisions: 129 }), rev: 200 },
  ];

  for (const tc of badJournals) {
    await fs.writeFile(pending, tc.content);
    await assert.rejects(
      recoverOverflow(archive, async () => tc.rev),
      /Cannot safely recover archive/,
      `expected safe conflict error for ${tc.label}`
    );
    assert.equal(await fs.readFile(archive, "utf8"), row, `archive must remain intact for ${tc.label}`);
    assert.equal(await fs.readFile(pending, "utf8"), tc.content, `pending journal must remain intact for ${tc.label}`);
  }
});

test("restore works from a read-only backup and backup accepts legacy 48-char trailing-hyphen IDs", { skip: process.platform === "win32" }, async t => {
  const dir = await tempDir(t);
  const source = new CeraStore(path.join(dir, "source"));
  const backup = path.join(dir, "backup");
  const restored = path.join(dir, "restored");

  // Simulate legacy 0.1.0 48-char trailing-hyphen metadata ID (same pattern as history.test.ts).
  const id = "a".repeat(47);
  await source.saveEntry({ tablet: id, text: "legacy note" });
  const mdPath = path.join(source.tabletsDir, `${id}.md`);
  const raw = await fs.readFile(mdPath, "utf8");
  await fs.writeFile(
    mdPath,
    raw.replace(/  "fileDigest": "[a-f0-9]+",\n/, "").replace(`"id": "${id}"`, `"id": "${id}-"`)
  );

  assert.equal(await source.backup(backup), 1);

  // Make the entire backup read-only (like a mounted snapshot or write-protected media).
  const chmodTree = async (root: string, fileMode: number, dirMode: number) => {
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) await chmodTree(full, fileMode, dirMode);
      else await fs.chmod(full, fileMode);
    }
    await fs.chmod(root, dirMode);
  };
  await chmodTree(backup, 0o444, 0o555);
  const locks = async () => (await fs.stat(path.join(backup, ".locks"))).mtimeMs;
  const before = await locks();
  try {
    assert.equal(await new CeraStore(backup).backup(restored, true), 1);
    assert.equal(await locks(), before); // Permissions alone prove nothing for root.
    assert.equal((await new CeraStore(restored).getTablet(id))?.entries[0].text, "legacy note");
  } finally {
    await chmodTree(backup, 0o644, 0o755);
  }
});

test("failed cera encrypt cleans up the newly created empty destination directory", async t => {
  const dir = await tempDir(t);
  const src = new CeraStore(path.join(dir, "src"));
  await src.saveEntry({ tablet: "demo", text: "secret", agent: "codex" });

  const existingKey = path.join(dir, "existing.key");
  await fs.writeFile(existingKey, "already-here");
  const encDest = path.join(dir, "enc-dest");

  await assert.rejects(src.backup(encDest, false, existingKey), { code: "EEXIST" });
  await assert.rejects(fs.access(encDest), { code: "ENOENT" }, "empty destination dir must not be left behind");

  // Retrying with the same destination and a fresh key path must now succeed.
  const freshKey = path.join(dir, "fresh.key");
  assert.equal(await src.backup(encDest, false, freshKey), 1);
});

test("renderMapWire clamps multiline fallback note text when tablet summary is empty", async t => {
  const store = new CeraStore(await tempDir(t));
  const longNote = Array.from({ length: 8 }, (_, i) => `Line ${i}: ` + "x".repeat(120)).join("\n");
  await store.saveEntry({ tablet: "huge", text: longNote, kind: "fact", agent: "codex" });
  const nx = await store.saveEntry({ tablet: "huge", text: "finish this step", kind: "next", agent: "codex" });
  await store.updateTabletState("huge", { resolveNext: nx.entry.id });

  const map = await store.getMap();
  assert.ok(map.wire.length <= 960, `expected bounded map wire, got ${map.wire.length} chars`);
  const projectLines = map.wire.split("\n").filter(l => l.startsWith("- huge "));
  assert.equal(projectLines.length, 1);
  assert.ok(map.wire.split("\n").length <= 3, `expected single-line project entry, got:\n${map.wire}`);
});

test("parseTabletMarkdown ignores malformed legacy activeAgent and restore rejects null manifest items cleanly", async t => {
  const dir = await tempDir(t);
  const store = new CeraStore(path.join(dir, "home"));
  await store.saveEntry({ tablet: "legacy", text: "valid note", agent: "codex" });
  const mdPath = path.join(store.tabletsDir, "legacy.md");
  const raw = await fs.readFile(mdPath, "utf8");
  // Simulate legacy tablet (no fileDigest) with array activeAgent.
  const mutated = raw
    .replace(/  "fileDigest": "[a-f0-9]+",\n/, "")
    .replace(/"activeAgent": \{[\s\S]*?\}/, '"activeAgent": []');
  await fs.writeFile(mdPath, mutated);

  const opened = await store.openTablet("legacy");
  assert.ok(opened);
  assert.equal(opened.tablet.activeAgent, null);
  assert.doesNotMatch(opened.wire, /ACTIVE:\s*undefined/);

  // Malformed backup manifest with null entry in files must produce a clear manifest error, not TypeError.
  const badBackup = path.join(dir, "bad-backup");
  await fs.mkdir(path.join(badBackup, "tablets"), { recursive: true });
  await fs.writeFile(path.join(badBackup, "cera-backup.json"), JSON.stringify({ version: 1, files: [null] }));
  await assert.rejects(
    new CeraStore(badBackup).backup(path.join(dir, "restored"), true),
    /Invalid backup/
  );
});

test("openTablet with archive does not crash on JSON object rows with non-string at or text", async t => {
  const dir = await tempDir(t);
  const store = new CeraStore(dir);
  const first = await store.saveEntry({ tablet: "demo", text: "good archived note" });
  await store.saveEntry({ tablet: "demo", text: "active note", resolveIds: [first.entry.id] });

  const archiveFile = path.join(store.archiveDir, "demo.jsonl");
  await fs.appendFile(archiveFile, '{"at":12345,"text":67890}\n{}\n');

  const opened = await store.openTablet("demo", { includeArchive: true });
  assert.ok(opened);
  assert.match(opened.wire, /good archived note/);
});
