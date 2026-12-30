import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { recoverOverflow } from "../core/history.js";
import { CeraStore } from "../core/store.js";

test("invalid IDs never address general and long IDs round-trip through the filename", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-id-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  await store.saveEntry({ tablet: "general", text: "keep" });
  for (const tablet of ["", "  ", "!!!"]) {
    await assert.rejects(store.saveEntry({ tablet, text: "wrong" }), /tablet ID/);
    await assert.rejects(store.deleteTablet(tablet), /tablet ID/);
  }
  await assert.rejects(store.deleteTablet("general!"), /exact tablet ID/);
  assert.equal((await store.getTablet("general"))?.rev, 1);
  const id = "a".repeat(47);
  const saved = await store.saveEntry({ tablet: id + " test", text: "long" });
  assert.equal(saved.tablet.id, id);
  assert.equal((await store.getTablet(id))?.entries[0].text, "long");
  const file = path.join(store.tabletsDir, id + ".md");
  const raw = await fs.readFile(file, "utf8");
  // Simulate a legacy file written before full-file checksums.
  await fs.writeFile(file, raw.replace(/  "fileDigest": "[a-f0-9]+",\n/, "").replace(`"id": "${id}"`, `"id": "${id}-"`));
  assert.equal((await store.getTablet(id))?.id, id);
  assert.equal((await store.listTablets()).length, 2);
});

test("archive and activity tails keep Unicode and ordering across chunk boundaries", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-tail-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  await store.saveEntry({ tablet: "demo", text: "Ready" });
  const file = path.join(store.archiveDir, "demo.jsonl");
  const rows = Array.from({ length: 180 }, (_, i) => ({ text: i + "İçerik 🧭".repeat(18) }));
  const raw = rows.map(r => JSON.stringify(r)).join("\r\n");
  await fs.writeFile(file, raw);
  assert.deepEqual(await store.readArchive("demo", 40), rows.slice(-40));
  assert.deepEqual(await store.readArchive("demo", 200), rows);
  assert.deepEqual(await store.readArchive("demo", 0), []);
  assert.equal((await store.getTablet("demo"))?.archivedCount, 180);
  await fs.appendFile(file, '\n{"text":"More"}\n');
  assert.equal((await store.getTablet("demo"))?.archivedCount, 181);
  await fs.writeFile(store.activityPath, raw + '\n{"text":');
  assert.deepEqual(await store.getActivity(3), rows.slice(-3).reverse());
  await store.getMap();
  assert.equal((await store.getActivity(1))[0].action, "map");
});

test("retrying a spill skips a previously appended entry and keeps an unterminated last line", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-spill-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const save = (i: number) => store.saveEntry({ tablet: "demo", text: String(i).repeat(220), summary: "S" });
  for (let i = 1; i <= 6; i++) await save(i);
  const before = await store.getTablet("demo");
  const file = path.join(store.archiveDir, "demo.jsonl");
  await fs.writeFile(file, JSON.stringify(before!.entries[0]));
  await save(7);
  await save(8);
  await fs.appendFile(file, '{"id":');
  await save(9);
  const archived = await store.readArchive("demo");
  assert.deepEqual(archived, before!.entries.slice(0, 3));
  assert.equal((await store.getTablet("demo"))?.archivedCount, 3);
});

test("interrupted archival rolls back before the first search and a different retry", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-interrupted-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const tablet = "demo";
  const first = await store.saveEntry({ tablet, text: "İlk kayıt 🧭", summary: "S" });
  const second = await store.saveEntry({ tablet, text: "İkinci kayıt" });
  const file = path.join(store.archiveDir, "demo.jsonl");
  const prior = JSON.stringify({ text: "Önceki 🧭" });
  await fs.writeFile(file, prior);
  // Exit without finally blocks, leaving the actual process lock behind.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs/promises";
    import { CeraStore } from "${new URL("../core/store.js", import.meta.url).href}";
    const rename = fs.rename;
    fs.rename = (from, to) => {
      if (to.endsWith("demo.md")) process.exit(77);
      return rename(from, to);
    };
    await new CeraStore(process.argv[1]).saveEntry({
      tablet: "demo", text: "not committed", resolveIds: process.argv.slice(2),
    });
  `, dir, first.entry.id, second.entry.id], { encoding: "utf8" });
  assert.equal(child.status, 77, child.stderr);
  assert.match(await fs.readFile(file, "utf8"), /İkinci kayıt/);

  const restarted = new CeraStore(dir);
  const result = await restarted.searchMemory("kayıt");
  assert.deepEqual(result.hits.map(hit => hit.source), ["entry", "entry"]);
  assert.equal(await fs.readFile(file, "utf8"), prior);
  assert.equal((await restarted.getTablet(tablet))?.archivedCount, 1);
  await restarted.saveEntry({ tablet, text: "retry", resolveIds: [first.entry.id] });
  assert.deepEqual(await restarted.readArchive(tablet), [JSON.parse(prior), first.entry]);
  assert.deepEqual((await restarted.getTablet(tablet))?.entries.map(e => e.text), ["İkinci kayıt", "retry"]);
});

test("a failed first batch leaves no orphaned records after recovery", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-batch-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const rename = fs.rename;
  const failure = t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (to.endsWith("demo.md")) throw new Error("interrupted rename");
    return rename(from, to);
  });
  const text = Array.from({ length: 16 }, (_, i) => i + "x".repeat(200));
  await assert.rejects(store.saveEntry({ tablet: "demo", text }), /interrupted rename/);
  failure.mock.restore();
  const restarted = new CeraStore(dir);
  assert.deepEqual(await restarted.readArchive("demo"), []);
  const saved = await restarted.saveEntry({ tablet: "demo", text });
  assert.equal(saved.tablet.archivedCount + saved.tablet.entries.length, text.length);
});

test("a committed spill survives interrupted cleanup and concurrent readers", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-committed-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const tablet = "demo";
  const first = await store.saveEntry({ tablet, text: "keep once", summary: "S" });
  const pending = path.join(store.archiveDir, "demo.jsonl.pending");
  const unlink = fs.unlink;
  const failure = t.mock.method(fs, "unlink", async (file: string) => {
    if (file === pending) throw new Error("interrupted after rename");
    return unlink(file);
  });
  await store.saveEntry({ tablet, text: "new", resolveIds: [first.entry.id] });
  failure.mock.restore();
  await fs.access(pending);
  const [archive, view] = await Promise.all([
    new CeraStore(dir).readArchive(tablet), new CeraStore(dir).getTabletWithArchive(tablet, 30),
  ]);
  assert.deepEqual(archive, [first.entry]);
  assert.deepEqual(view?.archive, archive);
  assert.deepEqual(view?.tablet.entries.map(e => e.text), ["new"]);
  assert.equal(view?.tablet.archivedCount, 1);
  await assert.rejects(fs.access(pending), { code: "ENOENT" });
});

test("a malformed or mismatched tablet cannot overwrite itself or another tablet", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-meta-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  await store.saveEntry({ tablet: "other", text: "keep" });
  const file = path.join(store.tabletsDir, "broken.md");
  for (const meta of ["{", '{"id":"other"}']) {
    const raw = "---\n" + meta + "\n---\n# Broken";
    await fs.writeFile(file, raw);
    await assert.rejects(store.saveEntry({ tablet: "broken", text: "change" }), /broken/);
    assert.equal(await fs.readFile(file, "utf8"), raw);
    assert.equal((await store.getTablet("other"))?.rev, 1);
  }
});

test("unrelated Markdown, damaged rows and truncated tablets cannot be silently replaced", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-rows-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const file = path.join(store.tabletsDir, "demo.md");
  await store.saveEntry({ tablet: "demo", title: "Two\nlines", text: "keep" });
  await store.addHandoff({ tablet: "demo", from: "a", to: "b", task: "check" });
  const md = await fs.readFile(file, "utf8");
  await fs.writeFile(file, "\uFEFF" + md);
  assert.equal((await store.getTablet("demo"))?.title, "Two lines");
  for (const raw of ["", "# Personal note", md.split("## Handoffs")[0],
    md.replace("Two lines", "Changed"), md.replace("check", "other"), md.replace("|fact|", "|unknown|"), md.replace("a->b", "a b")]) {
    await fs.writeFile(file, raw);
    await assert.rejects(store.openTablet("demo"), /demo/);
    await assert.rejects(store.saveEntry({ tablet: "demo", text: "add" }), /demo/);
    await assert.rejects(store.deleteTablet("demo"), /demo/);
    assert.equal(await fs.readFile(file, "utf8"), raw);
  }
  await assert.rejects(store.saveEntry({ tablet: "new", kind: "typo" as "fact", text: "bad" }), /kind/);
  assert.equal(await store.getTablet("new"), null);
});

test("damaged counters stay intact and a failed activity log cannot turn a committed save into a failure", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-metrics-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  for (const raw of ['{"totalCalls":42,', '{"byAgent":{}}']) {
    await fs.writeFile(store.statsPath, raw);
    await store.saveEntry({ tablet: "demo", text: "keep" });
    assert.match((await store.getStats()).warning ?? "", /stats.json/);
    assert.equal(await fs.readFile(store.statsPath, "utf8"), raw);
  }
  assert.equal((await store.getActivity()).length, 2);
  await fs.rename(store.activityPath, store.activityPath + ".old");
  await fs.mkdir(store.activityPath);
  await fs.rename(store.statsPath, store.statsPath + ".old");
  assert.equal((await store.saveEntry({ tablet: "demo", text: "once" })).tablet.rev, 3);
  assert.equal((await store.getTablet("demo"))?.entries.length, 3);
});

test("Unicode names preserve distinct tablets and canonical spelling", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-names-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  for (const name of ["Çağrı", "Ağrı", "Ödeme", "odeme", "東京", "a-r"]) {
    const { tablet } = await store.saveEntry({ tablet: name, text: name });
    assert.equal(tablet.rev, 1);
    assert.equal((await store.getTablet(name.normalize("NFD")))?.id, tablet.id);
    assert.equal((await store.getTablet(tablet.id))?.entries[0].text, name);
  }
  assert.equal((await store.listTablets()).length, 6);
});

test("backup and restore preserve archives, reject overwrites and report damage", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-backup-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = new CeraStore(path.join(dir, "home"));
  const copy = new CeraStore(path.join(dir, "copy"));
  const restored = new CeraStore(path.join(dir, "restored"));
  const first = await source.saveEntry({ tablet: "demo", text: "first" });
  await source.saveEntry({ tablet: "demo", text: "second", resolveIds: [first.entry.id] });
  await source.backup(copy.rootDir);
  await copy.backup(restored.rootDir, true);
  assert.equal((await restored.readArchive("demo"))[0].text, "first");
  assert.equal((await restored.getTablet("demo"))?.entries[0].text, "second");
  await assert.rejects(copy.backup(source.rootDir, true), /EEXIST/);
  await fs.appendFile(path.join(copy.archiveDir, "demo.jsonl"), "broken");
  await assert.rejects(copy.backup(path.join(dir, "other"), true), /Invalid JSON/);
});

test("cached searches detect same-size edits and other writers", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-cache-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const a = await store.saveEntry({ tablet: "demo", text: "winter" });
  const b = await store.saveEntry({ tablet: "demo", text: "summer", resolveIds: [a.entry.id] });
  assert.equal((await store.searchMemory("winter")).hits[0].source, "archive");
  await new CeraStore(dir).saveEntry({ tablet: "demo", text: "fall", resolveIds: [b.entry.id] });
  assert.equal((await store.searchMemory("summer")).hits[0].source, "archive");
  const file = path.join(store.archiveDir, "demo.jsonl");
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("summer", "spring"));
  // Global search names the damaged tablet and goes on. Asking for that tablet still fails.
  const found = await store.searchMemory("spring");
  assert.deepEqual(found.hits, []);
  assert.match(found.wire, /UNREADABLE.*demo/);
  await assert.rejects(store.searchMemory("spring", { tablet: "demo" }), /integrity/);
});

test("activity rotation retains recent history and caps new agent buckets", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-log-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  await store.saveEntry({ tablet: "one", text: "start", agent: "first" });
  const stats = await store.getStats();
  for (let i = 1; i < 256; i++) stats.byAgent["demo" + i] = stats.byAgent.first;
  await fs.writeFile(store.statsPath, JSON.stringify(stats));
  await fs.appendFile(store.activityPath, "\n".repeat(4 * 1024 * 1024) + '{"agent":"old"}\n');
  await store.saveEntry({ tablet: "one", text: "next", agent: "new" });
  assert.deepEqual((await store.getActivity(2)).map(e => e.agent), ["new", "old"]);
  assert.equal((await store.getStats()).byAgent["(other)"].writes, 1);
});

test("encrypted homes protect live records and preserve ciphertext through backup and restore", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-vault-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const key = path.join(dir, "private.key");
  const source = new CeraStore(path.join(dir, "source"));
  const dest = path.join(dir, "vault");
  const tablet = "project";
  const first = await source.saveEntry({ tablet, text: "confidential archive" });
  await source.saveEntry({ tablet, text: "confidential note", resolveIds: [first.entry.id] });
  await source.addHandoff({ tablet, from: "demo", to: "other", task: "confidential task" });
  await assert.rejects(source.backup(dest, false, path.join(source.rootDir, "key")), /outside/);
  assert.equal(await source.backup(dest, false, key), 1);
  assert.throws(() => new CeraStore(dest, ""), /CERA_KEY_FILE/);
  const wrong = path.join(dir, "wrong.key");
  await fs.writeFile(wrong, Buffer.alloc(32));
  assert.throws(() => new CeraStore(dest, wrong), /authentication/);
  const vault = new CeraStore(dest, key);
  assert.equal((await vault.readArchive(tablet))[0].text, first.entry.text);
  const latest = await vault.saveEntry({ tablet, agent: "confidential", text: "confidential update" });
  await vault.saveEntry({ tablet, text: "confidential final", resolveIds: [latest.entry.id] });
  assert.ok((await vault.searchMemory("confidential")).hits.some(h => h.source === "archive"));
  assert.equal((await vault.getStats()).byAgent.confidential.writes, 1);
  assert.ok((await vault.getActivity()).some(e => e.agent === "confidential"));
  const copy = path.join(dir, "backup");
  await vault.backup(copy);
  const restored = path.join(dir, "restored");
  await new CeraStore(copy, key).backup(restored, true);
  const data = await new CeraStore(restored, key).getTabletWithArchive(tablet, Infinity);
  assert.equal(data?.tablet.handoffs[0].task, "confidential task");
  assert.equal(data?.archive.length, 2);
  for (const root of [dest, copy, restored]) {
    for (const file of await fs.readdir(root, { recursive: true })) {
      const name = path.join(root, file);
      if ((await fs.stat(name)).isFile()) assert.ok(!(await fs.readFile(name, "utf8")).includes("confidential"));
    }
  }
  assert.equal((await source.getTablet(tablet))?.entries.length, 1);
  const file = path.join(dest, "archive", "project.jsonl");
  await fs.appendFile(file, '{"text":"unexpected plaintext"}\n');
  await assert.rejects(vault.readArchive(tablet), /authentication/);
});

test("a restarted keyword search reads only candidate blocks and rebuilds a broken index", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-index-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const writer = new CeraStore(dir);
  const text = Array.from({ length: 120 }, (_, i) =>
    (i === 44 ? "Ödeme [[x]] zqxneedle " : "sıradan ") + i + " 🧭".repeat(60));
  const saved = await writer.saveEntry({ tablet: "demo", text });
  await writer.saveEntry({ tablet: "unrelated", text: "another project" });
  const archive = path.join(writer.archiveDir, "demo.jsonl");
  const size = (await fs.stat(archive)).size;
  await writer.searchMemory("sıradan");
  const index = path.join(dir, ".search", "demo.v1.idx");
  await fs.access(index);
  const open = fs.open;
  let bytes = 0;
  const spy = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === archive) {
      const read = handle.read.bind(handle);
      t.mock.method(handle, "read", async (buffer: Buffer, offset: number, length: number, pos: number) => {
        const result = await read(buffer, offset, length, pos);
        bytes += result.bytesRead;
        return result;
      });
    }
    return handle;
  });
  const reader = new CeraStore(dir);
  assert.equal((await reader.searchMemory("missingtext")).hits.length, 0);
  assert.equal(bytes, 0);
  assert.equal((await reader.searchMemory("zqxneedle")).hits[0].text, text[44]);
  assert.ok(bytes > 0 && bytes < size / 2);
  t.diagnostic("archive bytes read " + bytes + " of " + size);
  spy.mock.restore();
  for (const q of ["payment", "[[x]]", "demo#" + saved.batch![44].id, "deme"]) {
    assert.ok((await reader.searchMemory(q)).hits.some(h => h.text === text[44]), q);
  }
  await fs.writeFile(index, "damaged");
  assert.equal((await reader.searchMemory("zqxneedle")).hits[0].text, text[44]);
  await writer.deleteTablet("demo");
  await assert.rejects(fs.access(index), /ENOENT/);
});

test("backup and restore distinguish damaged archive bytes from a literal replacement character", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-backup-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(path.join(dir, "home"));
  const { entry } = await store.saveEntry({ tablet: "db", text: "Old" });
  await store.saveEntry({ tablet: "db", text: "Current", resolveIds: [entry.id] });
  const archive = path.join("archive", "db.jsonl");
  const legacy = JSON.stringify({ ...entry, text: "Old \ufffd" });
  await fs.writeFile(path.join(store.rootDir, archive), legacy);
  const backup = path.join(dir, "backup");
  await store.backup(backup);

  // Both inputs decode to the same string under permissive UTF-8 decoding.
  const damaged = Buffer.from(legacy.replace("\ufffd", "!"));
  damaged[damaged.indexOf("!")] = 0xff;
  await fs.writeFile(path.join(backup, archive), damaged);
  await assert.rejects(new CeraStore(backup).backup(path.join(dir, "restore"), true), /invalid UTF-8/i);
  await fs.writeFile(path.join(store.rootDir, archive), damaged);
  await assert.rejects(store.backup(path.join(dir, "second")), /invalid UTF-8/i);
});

test("save refuses invalid UTF-8 in a legacy Markdown tablet", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-legacy-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  await store.saveEntry({ tablet: "demo", text: "Çağrı" });
  const file = path.join(store.tabletsDir, "demo.md");
  const raw = await fs.readFile(file, "utf8");
  const legacy = Buffer.from(raw.replace(/^  "(?:file|note)Digest": "[^"]+",\n/gm, ""));
  await fs.writeFile(file, legacy);
  assert.equal((await store.getTablet("demo"))?.entries[0].text, "Çağrı");
  legacy[legacy.lastIndexOf("Çağrı")] = 0xff;
  await fs.writeFile(file, legacy);
  await assert.rejects(store.saveEntry({ tablet: "demo", text: "next" }), /Invalid UTF-8.*demo\.md/);
  assert.deepEqual(await fs.readFile(file), legacy);
});

test("overflow recovery preserves the archive and journal on invalid UTF-8 in pending data", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-pending-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "demo.jsonl");
  const prefix = '{"text":"keep"}\n';
  const data = '{"text":"café"}\n';
  const journal = Buffer.from(JSON.stringify({ size: prefix.length, data, targetRev: 2 }));
  const damaged = Buffer.from(journal);
  damaged[damaged.indexOf("é")] = 0xff;
  const partial = prefix + '{"text":"caf';
  await fs.writeFile(file, partial);
  await fs.writeFile(file + ".pending", damaged);

  await assert.rejects(recoverOverflow(file, async () => 1), /Invalid UTF-8/);
  assert.equal(await fs.readFile(file, "utf8"), partial);
  assert.deepEqual(await fs.readFile(file + ".pending"), damaged);

  // A valid journal can still roll back a write interrupted mid-character.
  await fs.writeFile(file + ".pending", journal);
  await fs.appendFile(file, Buffer.from("é").subarray(0, 1));
  await recoverOverflow(file, async () => 1);
  assert.equal(await fs.readFile(file, "utf8"), prefix);
  await assert.rejects(fs.access(file + ".pending"), { code: "ENOENT" });
});
