import { test, TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CeraStore } from "../core/store.js";
import { stateDigest } from "../core/merge.js";
import { localPeer, sshPeer, syncHomes, SyncPeer } from "../core/sync.js";

async function pair(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-sync-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const [pc, vds] = [new CeraStore(path.join(dir, "pc")), new CeraStore(path.join(dir, "vds"))];
  return { dir, pc, vds, sync: (opts = {}) => syncHomes(pc, localPeer(vds), opts) };
}
const states = async (s: CeraStore) => (await s.syncSnapshot()).map(x => x.tablet.id + " " + stateDigest(x)).sort();
const texts = async (s: CeraStore, id: string) => {
  const found = await s.getTabletWithArchive(id, Infinity);
  return found ? [...found.tablet.entries, ...found.archive].map(e => e.text).sort() : null;
};
const same = async (a: CeraStore, b: CeraStore) => assert.deepEqual(await states(a), await states(b));

test("a first sync joins both homes and a repeat changes nothing", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "ortak", text: "PC notu", agent: "claude" });
  await vds.saveEntry({ tablet: "ortak", text: "VDS notu\nikinci satır", agent: "codex", tags: ["x"] });
  await pc.saveEntry({ tablet: "Çağrı", text: ["bir", "iki", "üç"] });
  await vds.saveEntry({ tablet: "yalnız-vds", text: "uzak" });
  const dry = await sync({ dryRun: true });
  assert.equal(dry.here.created.length, 1);
  assert.equal((await vds.listTablets()).length, 2);
  await assert.rejects(fs.stat(path.join(pc.rootDir, "sync")), /ENOENT/);
  const report = await sync();
  assert.ok(report.backupHere && report.backupThere);
  await same(pc, vds);
  assert.deepEqual(await texts(pc, "ortak"), ["PC notu", "VDS notu\nikinci satır"]);
  assert.deepEqual((await vds.getTablet("Çağrı"))!.entries.map(e => e.text), ["bir", "iki", "üç"]);
  const files = await fs.readFile(path.join(pc.tabletsDir, "ortak.md"), "utf8");
  const again = await sync();
  assert.deepEqual([again.here, again.there], [{ created: [], deleted: [], updated: [] }, { created: [], deleted: [], updated: [] }]);
  assert.equal(again.backupHere, null);
  assert.equal(await fs.readFile(path.join(pc.tabletsDir, "ortak.md"), "utf8"), files);
});

test("agents see notes that arrived by sync as new", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "p", text: "ilk", agent: "claude" });
  await sync();
  const seen = (await pc.getTablet("p"))!.rev;
  await vds.saveEntry({ tablet: "p", text: "uzaktan", agent: "codex" });
  await sync();
  const saved = await pc.saveEntry({ tablet: "p", text: "devam", agent: "claude", expectedRev: seen });
  assert.deepEqual(saved.concurrentUpdates.map(e => e.text), ["uzaktan"]);
});

test("resolved notes, task states and one-sided edits carry over", async t => {
  const { pc, vds, sync } = await pair(t);
  const old = await pc.saveEntry({ tablet: "p", text: "eski karar", kind: "decision", agent: "a" });
  const one = await pc.addHandoff({ tablet: "p", from: "a", to: "any", task: "ortak iş" });
  const two = await pc.addHandoff({ tablet: "p", from: "a", to: "any", task: "biten iş" });
  await sync();
  await pc.saveEntry({ tablet: "p", text: "yeni karar", kind: "decision", agent: "a", resolveIds: [old.entry.id] });
  await pc.setHandoffProgress({ tablet: "p", handoffId: one.handoff.id, agent: "a", stage: "working" });
  await new Promise(r => setTimeout(r, 5));
  await vds.saveEntry({ tablet: "p", text: "sonradan sıradan not", agent: "b" });
  await vds.setHandoffProgress({ tablet: "p", handoffId: one.handoff.id, agent: "b", stage: "working" });
  await vds.completeHandoff({ tablet: "p", handoffId: two.handoff.id, agent: "b" });
  const report = await sync();
  await same(pc, vds);
  const view = (await vds.getTablet("p"))!;
  assert.equal(view.summary, "yeni karar"); // The later write on the VDS did not touch the summary.
  assert.ok(!view.entries.some(e => e.text === "eski karar"));
  assert.equal(view.handoffs.find(h => h.id === one.handoff.id)?.progress?.owner, "a");
  assert.equal(view.handoffs.find(h => h.id === two.handoff.id)?.status, "done");
  assert.equal(report.conflicts.length, 1);
  assert.match(report.conflicts[0], /claimed on both/);
});

test("a finished task that was dropped from the list does not reopen", async t => {
  const { pc, vds, sync } = await pair(t);
  const first = await pc.addHandoff({ tablet: "p", from: "a", to: "any", task: "ilk iş" });
  await sync();
  await pc.completeHandoff({ tablet: "p", handoffId: first.handoff.id });
  for (let i = 0; i < 11; i++) {
    const { handoff } = await pc.addHandoff({ tablet: "p", from: "a", to: "any", task: "iş " + i });
    await new Promise(r => setTimeout(r, 2));
    await pc.completeHandoff({ tablet: "p", handoffId: handoff.id });
  }
  await vds.saveEntry({ tablet: "p", text: "iki taraf da değişti" });
  await sync();
  await same(pc, vds);
  assert.ok(!(await pc.getTablet("p"))!.handoffs.some(h => h.id === first.handoff.id));
});

test("deletions follow only an unchanged tablet, and leave no text in the agreement", async t => {
  const { pc, vds, sync } = await pair(t);
  for (const id of ["sil", "degisen", "a", "b", "c"]) await pc.saveEntry({ tablet: id, text: "gizli-" + id });
  await sync();
  await pc.deleteTablet("sil");
  await pc.deleteTablet("degisen");
  await vds.saveEntry({ tablet: "degisen", text: "yeni bilgi" });
  const report = await sync();
  await same(pc, vds);
  assert.equal(await vds.getTablet("sil"), null);
  assert.deepEqual(await texts(pc, "degisen"), ["gizli-degisen", "yeni bilgi"]);
  assert.match(report.conflicts.join(), /degisen was deleted/);
  for (const s of [pc, vds]) for (const f of await fs.readdir(path.join(s.rootDir, "sync"))) {
    if (f.startsWith("base-")) assert.doesNotMatch(await fs.readFile(path.join(s.rootDir, "sync", f), "utf8"), /gizli/);
  }
});

test("a tablet created again under the same name does not get its old notes back", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "p", text: "eski" });
  await sync();
  await pc.deleteTablet("p");
  await new Promise(r => setTimeout(r, 5));
  await pc.saveEntry({ tablet: "p", text: "yeni" });
  await sync();
  await same(pc, vds);
  assert.deepEqual(await texts(vds, "p"), ["yeni"]);
});

test("an emptied home cannot wipe the other one without permission", async t => {
  const { pc, vds, sync } = await pair(t);
  for (const id of ["a", "b", "c"]) await pc.saveEntry({ tablet: id, text: id });
  await sync();
  for (const id of ["a", "b", "c"]) await vds.deleteTablet(id);
  await assert.rejects(sync(), /would delete 3 of 3 tablets on this device/);
  assert.equal((await pc.listTablets()).length, 3);
  await sync({ allowDeletes: true });
  assert.equal((await pc.listTablets()).length, 0);
});

test("an interrupted sync loses nothing and the next one completes it", async t => {
  const { pc, vds } = await pair(t);
  await pc.saveEntry({ tablet: "a", text: "a" });
  await syncHomes(pc, localPeer(vds));
  await vds.saveEntry({ tablet: "yeni", text: "vds" });
  await pc.saveEntry({ tablet: "a", text: "a2" });
  const real = localPeer(vds);
  const lostReply: SyncPeer = { export: real.export, apply: async r => { await real.apply(r); throw new Error("connection lost"); } };
  await assert.rejects(syncHomes(pc, lostReply), /connection lost/);
  // The VDS already recorded an agreement this device never confirmed. Its tablet must not look deleted here.
  await syncHomes(vds, localPeer(pc));
  await same(pc, vds);
  assert.deepEqual(await texts(pc, "yeni"), ["vds"]);
  assert.deepEqual(await texts(vds, "a"), ["a", "a2"]);
});

test("notes saved while a sync runs survive on both sides", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "p", text: "temel" });
  await pc.saveEntry({ tablet: "sil", text: "x" });
  await pc.saveEntry({ tablet: "dolgu", text: "x" });
  await sync();
  await pc.saveEntry({ tablet: "p", text: "pc" });
  await pc.deleteTablet("sil");
  const real = localPeer(vds);
  await syncHomes(pc, { export: real.export, apply: async r => {
    await vds.saveEntry({ tablet: "p", text: "arada vds" });
    await vds.saveEntry({ tablet: "sil", text: "arada" });
    const done = await real.apply(r);
    await pc.saveEntry({ tablet: "p", text: "arada pc" });
    return done;
  } });
  await sync();
  await same(pc, vds);
  assert.deepEqual(await texts(pc, "p"), ["arada pc", "arada vds", "pc", "temel"]);
  assert.deepEqual(await texts(pc, "sil"), ["arada", "x"]);
});

test("damaged, encrypted, copied and invalid homes are refused before any change", async t => {
  const { dir, pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "a", text: "a" });
  await vds.saveEntry({ tablet: "b", text: "saglam metin" });
  const file = path.join(vds.tabletsDir, "b.md");
  const good = await fs.readFile(file, "utf8");
  await fs.writeFile(file, good.replaceAll("saglam metin", "bozuk"));
  await assert.rejects(sync(), /integrity/);
  assert.equal((await pc.listTablets()).length, 1);
  await fs.writeFile(file, good);
  await sync();
  await fs.cp(pc.rootDir, path.join(dir, "kopya"), { recursive: true });
  await assert.rejects(syncHomes(pc, localPeer(new CeraStore(path.join(dir, "kopya")))), /same sync ID/);
  await pc.backup(path.join(dir, "enc"), false, path.join(dir, "key"));
  await assert.rejects(syncHomes(pc, localPeer(new CeraStore(path.join(dir, "enc"), path.join(dir, "key")))), /encrypted/);
  const real = localPeer(vds);
  for (const break_ of [(x: any) => { x.tablet.id = "../../kacak"; }, (x: any) => { x.tablet.entries[0].agent = "a|b"; },
    (x: any) => { x.tablet.entries[0].at = "dün"; }, (x: any) => { x.tablet.title = "a\n## Entries"; }]) {
    await assert.rejects(syncHomes(pc, { ...real, export: async p => {
      const e = structuredClone(await real.export(p));
      break_(e.tablets[0]);
      return e;
    } }), /invalid tablet/);
  }
  assert.throws(() => sshPeer("-oProxyCommand=x"), /Expected an SSH host/);
});

test("random writes on both homes always converge without losing a note", async t => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const { pc, vds } = await pair(t);
  const homes = [pc, vds];
  const saved = new Map<string, Set<string>>([["a", new Set()], ["b", new Set()], ["c", new Set()]]);
  for (let round = 0; round < 12; round++) {
    for (let i = 0; i < 8; i++) {
      const [s, id] = [homes[random(2)], ["a", "b", "c"][random(3)]];
      const view = await s.getTablet(id);
      const open = view?.handoffs.filter(h => h.status === "open") ?? [];
      const action = random(6);
      if (action < 3 || !view) {
        const text = `not ${round}.${i} ` + "z".repeat(random(400));
        const resolveIds = view?.entries.length && random(3) === 0 ? [view.entries[0].id] : undefined;
        await s.saveEntry({ tablet: id, text, kind: random(2) ? "decision" : "fact", agent: "x" + random(3), resolveIds });
        saved.get(id)!.add(text.trim());
      } else if (action === 3) await s.addHandoff({ tablet: id, from: "x", to: "any", task: "iş " + round + i });
      else if (action === 4 && open.length) await s.completeHandoff({ tablet: id, handoffId: open[0].id });
      else await s.updateTabletState(id, random(2) ? { title: "Başlık " + i } : { pinned: Boolean(random(2)) });
    }
    const first = random(2);
    await syncHomes(homes[first], localPeer(homes[1 - first]));
    await same(pc, vds);
    for (const [id, notes] of saved) assert.deepEqual(await texts(pc, id) ?? [], [...notes].sort());
  }
});

test("cera sync works through ssh, ignores login output and explains an old remote", { skip: process.platform === "win32" }, async t => {
  const { dir, pc, vds } = await pair(t);
  await pc.saveEntry({ tablet: "a", text: "pc's \"not\"" });
  await vds.saveEntry({ tablet: "b", text: "vds" });
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const bin = path.join(dir, "bin");
  await fs.mkdir(bin);
  // Stands in for ssh: prints a login banner and runs the remote command line in a shell with the other home.
  await fs.writeFile(path.join(bin, "ssh"), `#!/bin/sh\n[ "$1 $2 $3" = "-T -- vds" ] || exit 9\necho Welcome\nexport CERA_HOME='${vds.rootDir}'\nexec sh -c "$4"\n`, { mode: 0o755 });
  await fs.writeFile(path.join(bin, "cera dir"), `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`, { mode: 0o755 });
  await fs.writeFile(path.join(bin, "old"), `#!/bin/sh\necho "cera error: Unknown command 'sync-peer'. Run 'cera help'." >&2\nexit 1\n`, { mode: 0o755 });
  const env = { ...process.env, CERA_HOME: pc.rootDir, HOME: dir, PATH: bin + path.delimiter + process.env.PATH };
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, "sync", ...args], { env });
  const { stdout } = await run("vds", "--remote-cera", path.join(bin, "cera dir"));
  assert.match(stdout, /SYNCED[\s\S]*\+ b \(new\)[\s\S]*vds:[\s\S]*\+ a \(new\)/);
  await same(pc, vds);
  await assert.rejects(run("vds", "--remote-cera", path.join(bin, "old")), /too old for sync/);
  await assert.rejects(run("vds", "--remote-cera", path.join(bin, "yok")), /not found on vds/);
  await assert.rejects(run("vds", "--dryrun"), /Unknown option '--dryrun' for cera sync/);
});
