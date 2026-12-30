import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CeraStore } from "../core/store.js";

test("an index that grows with the archive finds the same notes as a fresh one", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "cera-index-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const store = new CeraStore(home);
  const find = async (q: string) => (await store.searchMemory(q, { recordUsage: false, limit: 20 })).hits.map(h => h.entryId).sort();
  const index = path.join(home, ".search");
  for (let i = 0; i < 9; i++) {
    await store.saveEntry({ tablet: "demo", text: Array.from({ length: 11 }, (_, k) => `word${i}x${k} ` + "filler text ".repeat(9)) });
    const grown = [await find("word0x3"), await find(`word${i}x10`), await find("word" + i)];
    await fs.rm(index, { recursive: true, force: true });
    assert.deepEqual([await find("word0x3"), await find(`word${i}x10`), await find("word" + i)], grown);
    assert.equal(grown[0].length, 1);
  }
  // Editing an indexed row in place and appending must not keep the old words.
  const archive = path.join(store.archiveDir, "demo.jsonl");
  const { noteDigest: _n, rowDigest: _r, ...row } = JSON.parse((await fs.readFile(archive, "utf8")).split("\n")[0]);
  const rest = (await fs.readFile(archive, "utf8")).split("\n").slice(1).join("\n");
  await fs.writeFile(archive, JSON.stringify({ ...row, text: "replacement" }) + "\n" + rest + JSON.stringify({ ...row, id: "abcdef123456", text: "appended" }) + "\n");
  assert.equal((await find("replacement")).length, 1);
  assert.deepEqual(await find("appended"), ["abcdef123456"]);
});
