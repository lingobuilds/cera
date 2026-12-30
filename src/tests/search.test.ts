import { test, TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { CeraStore } from "../core/store.js";

async function sandbox(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-search-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  return {
    store,
    save: (tablet: string, text: string, extra = {}) => store.saveEntry({ tablet, text, agent: "codex", ...extra }),
    texts: async (q: string, opts = {}) => (await store.searchMemory(q, opts)).hits.map(h => h.text),
  };
}

test("inflected Turkish words find the note in both directions", async t => {
  const { save, texts } = await sandbox(t);
  const pay = "Ödeme sağlayıcısı iyzico", book = "Kitap modülü", customer = "Müşteri kaydı";
  await save("alpha", pay);
  await save("beta", book);
  await save("gamma", customer);
  await save("delta", "Rengi değişen ağaçlar");
  for (const [q, expected] of [
    ["ödemeyi", pay], ["ödemenin", pay], ["sağlayıcıdan", pay], ["kitabı", book], ["kitaplar", book],
    ["modülünde", book], ["müşteriler", customer], ["müşterilerimizin", customer],
    ["renk", "Rengi değişen ağaçlar"], ["ağacı", "Rengi değişen ağaçlar"],
  ] as const) {
    assert.deepEqual(await texts(q), [expected], q);
  }
});

test("an exact word outranks an inflected match", async t => {
  const { save, texts } = await sandbox(t);
  await save("alpha", "Kitabı rafa koy");
  await save("beta", "Kitap rafta");
  assert.equal((await texts("kitabı"))[0], "Kitabı rafa koy");
  await save("gamma", "Kitabı geri al");
  await save("delta", "Kitap yeni geldi");
  assert.deepEqual((await texts("kitabı")).slice(2).sort(), ["Kitap rafta", "Kitap yeni geldi"]);
});

test("short or unrelated roots do not match through suffixes", async t => {
  const { save, texts } = await sandbox(t);
  await save("alpha", "Dönüşüm tamamlandı");
  await save("beta", "Kar yağdı");
  await save("gamma", "POST isteği");
  await save("delta", "Para transferi");
  await save("epsilon", "Import order");
  for (const q of ["iade", "refund", "kara", "karı", "posta", "paralel", "important"]) {
    assert.deepEqual(await texts(q), [], q);
  }
});

test("an inflected query reaches synonyms", async t => {
  const { save, texts } = await sandbox(t);
  await save("alpha", "Payment screen");
  assert.deepEqual(await texts("ödemeyi"), ["Payment screen"]);
});

test("filler words do not tie new notes with the right answer", async t => {
  const { save, store, texts } = await sandbox(t);
  const answer = "Ödeme sağlayıcısı iyzico seçildi";
  await save("alpha", answer, { kind: "decision" });
  for (let i = 0; i < 9; i++) await save("beta", `Ekran ${i} hazır ve yayında`);
  const q = "hangi ödeme sağlayıcısını kullanıyoruz ve neden";
  assert.deepEqual(await texts(q), [answer]);
  const { hits } = await store.searchMemory("ve");
  assert.ok(hits.length > 0, "a query of filler words alone still searches");
});

test("a rare word outweighs a common one", async t => {
  const { save, texts } = await sandbox(t);
  await save("alpha", "Zebra yazıcısı bağlandı");
  for (let i = 0; i < 9; i++) await save("beta", `Ekran ${i} hazır`);
  assert.equal((await texts("ekran zebra"))[0], "Zebra yazıcısı bağlandı");
});

test("agent and kind names do not count as note text, but still list their notes", async t => {
  const { save, store, texts } = await sandbox(t);
  await save("alpha", "Opaque pagination tokens", { agent: "codex", kind: "decision" });
  await save("beta", "Colour palette", { agent: "cursor" });
  await save("beta", "Footer links", { agent: "cursor" });
  assert.deepEqual(await texts("cursor pagination"), ["Opaque pagination tokens"]);
  assert.deepEqual((await texts("cursor")).sort(), ["Colour palette", "Footer links"]);
  assert.deepEqual(await texts("codex decision"), ["Opaque pagination tokens"]);
  await save("alpha", "The cursor blinks", { agent: "codex" });
  assert.equal((await texts("cursor"))[0], "The cursor blinks");
  await store.addHandoff({ tablet: "beta", task: "Check colours", from: "claude-code", to: "antigravity" });
  for (const q of ["claude", "claude-code", "antigravity"]) assert.equal((await texts(q)).length, 1, q);
});

test("words beyond the displayed part of a long query still count", async t => {
  const { save, store } = await sandbox(t);
  await save("alpha", "Zebra yazıcısı bağlandı");
  const q = "lorem ".repeat(30) + "zebra";
  const { hits, wire, query } = await store.searchMemory(q);
  assert.deepEqual(hits.map(h => h.text), ["Zebra yazıcısı bağlandı"]);
  assert.ok(query.length <= 120 && wire.split("\n")[0].length < 160, "the echoed query stays short");
  assert.equal((await store.searchMemory("x".repeat(200_000) + " zebra")).hits.length, 0);
});

test("a brief says how many preferences it leaves out and how to read them", async t => {
  const { save, store } = await sandbox(t);
  await save("app", "Started");
  for (let i = 1; i <= 4; i++) await save("profile", `Tercih ${i}`);
  assert.doesNotMatch(await store.resumeTablet("app"), /more/);
  for (let i = 5; i <= 7; i++) await save("profile", `Tercih ${i}`);
  assert.match(await store.resumeTablet("app"), /Tercih 7 .*\+3 more: cera_map\(q:"profile"\)/);
  const listed = await store.searchMemory("profile");
  for (let i = 1; i <= 7; i++) assert.ok(listed.wire.includes(`Tercih ${i}`), "the hint lists every preference");
  await save("profile", "Uzun tercih " + "kelime ".repeat(40));
  assert.match(await store.resumeTablet("app"), /\+8 more/, "a cut preference counts as left out");
});
