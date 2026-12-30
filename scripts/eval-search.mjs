// Search quality check. Run after npm run build:
//   node scripts/eval-search.mjs [tune|holdout] [path/to/dist] [--verbose]
// Queries alternate between the two halves. Tune against "tune" only and keep "holdout" for a final check.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2).filter(a => a !== "--verbose");
const verbose = process.argv.includes("--verbose");
const half = args[0] ?? "tune";
if (!["tune", "holdout"].includes(half)) throw new Error("Choose tune or holdout.");
const dist = args[1] ? path.resolve(args[1]) : fileURLToPath(new URL("../dist", import.meta.url));
const { CeraStore } = await import(pathToFileURL(path.join(dist, "core", "store.js")).href);

// [key, tablet, kind, agent, text]
const notes = [
  ["pay-provider", "magaza", "decision", "codex", "Ödeme sağlayıcısı iyzico seçildi, komisyon oranı daha düşük."],
  ["ship", "magaza", "fact", "cursor", "Kargo firması Yurtiçi, teslimat iki iş günü sürüyor."],
  ["coupon", "magaza", "fact", "claude-code", "İndirim kuponu sepette yalnız bir kez kullanılabiliyor."],
  ["stock", "magaza", "gotcha", "codex", "Stok sayacı eşzamanlı siparişte eksiye düşebiliyor."],
  ["refund", "magaza", "decision", "cursor", "İade süresi on dört gün, kargo ücreti müşteriden alınır."],
  ["invoice", "magaza", "next", "codex", "Fatura PDF şablonuna vergi numarası eklenecek."],
  ["book", "kutuphane", "fact", "cursor", "Kitap modülü barkod okuyucu ile çalışıyor."],
  ["member", "kutuphane", "fact", "codex", "Üye kartı kaybolursa yenisi ücretsiz basılır."],
  ["loan", "kutuphane", "decision", "claude-code", "Ödünç verme süresi üç hafta ve bir kez uzatılabilir."],
  ["fine", "kutuphane", "decision", "codex", "Gecikme cezası günlük bir lira olarak belirlendi."],
  ["shelf", "kutuphane", "next", "cursor", "Raf etiketleri yeniden yazdırılacak."],
  ["catalog", "kutuphane", "gotcha", "codex", "Katalog aktarımında yazar adları bozuk geliyor."],
  ["customer", "crm", "fact", "codex", "Müşteri kaydı telefon numarasıyla tekilleştiriliyor."],
  ["meeting", "crm", "next", "cursor", "Perşembe toplantısı için sunum hazırlanacak."],
  ["contract", "crm", "fact", "claude-code", "Sözleşme taslağı hukuk ekibinin onayını bekliyor."],
  ["lead", "crm", "decision", "cursor", "Soğuk adaylara üç aydan sonra tekrar yazılmayacak."],
  ["discount", "crm", "decision", "codex", "Bayi iskontosu en fazla yüzde yirmi."],
  ["crm-export", "crm", "gotcha", "cursor", "Excel dışa aktarımı on bin satırdan sonra zaman aşımına uğruyor."],
  ["db", "altyapi", "decision", "claude-code", "Veritabanı olarak PostgreSQL kullanılacak, SQLite eşzamanlı yazmada yetersiz kaldı."],
  ["backup", "altyapi", "fact", "codex", "Gece yedekleri Hetzner deposuna kopyalanıyor."],
  ["server", "altyapi", "fact", "cursor", "Sunucu Frankfurt bölgesinde, sekiz çekirdekli."],
  ["ssl", "altyapi", "gotcha", "codex", "Sertifika yenileme betiği ayın birinde elle çalıştırılmalı."],
  ["queue", "altyapi", "decision", "cursor", "Kuyruk için Redis yerine RabbitMQ tercih edildi, mesaj kaybı istemiyoruz."],
  ["log", "altyapi", "fact", "claude-code", "Günlük dosyaları otuz gün saklanıyor."],
  ["push", "mobil", "decision", "codex", "Bildirimler Firebase üzerinden gönderiliyor."],
  ["dark", "mobil", "next", "cursor", "Koyu tema ayarlar ekranına eklenecek."],
  ["ios", "mobil", "gotcha", "claude-code", "iPhone SE ekranında alt menü klavyenin altında kalıyor."],
  ["offline", "mobil", "decision", "codex", "Çevrimdışı modda taslaklar cihazda tutulacak."],
  ["store-review", "mobil", "fact", "cursor", "App Store incelemesi ortalama iki gün sürdü."],
  ["font", "mobil", "decision", "claude-code", "Yazı tipi Inter, başlıklarda kalın kullanılacak."],
  ["pagination", "api", "decision", "codex", "List endpoints use opaque page tokens instead of offsets."],
  ["ratelimit", "api", "fact", "cursor", "Rate limit is 100 requests per minute per key."],
  ["auth", "api", "decision", "claude-code", "Access tokens expire after 15 minutes, refresh tokens after 30 days."],
  ["webhook", "api", "gotcha", "cursor", "Webhook retries can arrive out of order, compare the event timestamp."],
  ["versioning", "api", "decision", "codex", "API version goes in the URL path, not in a header."],
  ["errors", "api", "fact", "cursor", "Error bodies follow the problem+json format."],
  ["landing", "website", "next", "cursor", "Rewrite the landing page headline before launch."],
  ["images", "website", "fact", "codex", "Hero images are served as AVIF with a WebP fallback."],
  ["analytics", "website", "decision", "claude-code", "We chose Plausible for analytics because it needs no cookie banner."],
  ["seo", "website", "gotcha", "cursor", "Duplicate canonical tags broke indexing on the blog."],
  ["cdn", "website", "fact", "codex", "Static assets are cached on Cloudflare for one year."],
  ["form", "website", "decision", "cursor", "Contact form submissions go to the support inbox."],
  ["deploy", "devops", "decision", "codex", "Deployments happen on Tuesdays, never on Fridays."],
  ["ci", "devops", "fact", "cursor", "The CI pipeline takes nine minutes, mostly integration tests."],
  ["flaky", "devops", "gotcha", "claude-code", "The calendar test is flaky around midnight UTC."],
  ["node", "devops", "decision", "codex", "Pin Node 22 in every Dockerfile."],
  ["secrets", "devops", "decision", "cursor", "Secrets live in Vault, never in the repository."],
  ["monitor", "devops", "next", "claude-code", "Add a disk usage alert to Grafana."],
  ["budget", "yonetim", "decision", "codex", "Yıllık bütçe dört yüz bin lira olarak onaylandı."],
  ["hire", "yonetim", "next", "cursor", "İki yeni tasarımcı için ilan açılacak."],
  ["remote", "yonetim", "decision", "claude-code", "Ekip haftada iki gün ofiste, kalan günler evden çalışıyor."],
  ["office", "yonetim", "fact", "codex", "Ofis kirası her yıl ocak ayında güncelleniyor."],
  ["training", "yonetim", "next", "cursor", "Güvenlik eğitimi mart ayında tekrarlanacak."],
  ["risk", "yonetim", "gotcha", "codex", "Tek tedarikçiye bağımlılık teslim tarihini riske atıyor."],
  ["tone", "icerik", "decision", "claude-code", "Metinlerde sen dili kullanılacak, resmi hitap yok."],
  ["blog", "icerik", "next", "codex", "Blog yazısı için müşteri röportajı ayarlanacak."],
  ["video", "icerik", "fact", "cursor", "Tanıtım videosu kırk saniye ve altyazılı."],
  ["translate", "icerik", "decision", "codex", "İngilizce çeviriler önce makineyle, sonra editörle kontrol edilir."],
  ["newsletter", "icerik", "fact", "cursor", "Bülten her ayın ilk pazartesi günü gönderiliyor."],
  ["logo", "icerik", "gotcha", "claude-code", "Logo koyu zeminde okunmuyor, beyaz sürüm şart."],
];

// [group, query, expected note key or null]
const queries = [
  ["suffix", "ödemeyi", "pay-provider"],
  ["suffix", "kitabı", "book"],
  ["suffix", "müşterinin kaydını", "customer"],
  ["suffix", "faturanın şablonu", "invoice"],
  ["suffix", "kuponlar", "coupon"],
  ["suffix", "stoklar", "stock"],
  ["suffix", "sözleşmeyi", "contract"],
  ["suffix", "sertifikayı", "ssl"],
  ["suffix", "rafların etiketi", "shelf"],
  ["suffix", "sunucular", "server"],
  ["suffix", "logoyu", "logo"],
  ["suffix", "kataloğu", "catalog"],
  ["suffix", "bültenin", "newsletter"],
  ["suffix", "toplantıyı", "meeting"],
  ["suffix", "kuyruğu", "queue"],
  ["suffix", "bütçemiz", "budget"],
  ["suffix", "videoyu", "video"],
  ["suffix", "webhooks", "webhook"],
  ["suffix", "headlines", "landing"],
  ["suffix", "taslağı cihazdan", "offline"],
  ["synonym", "tahsilat", "pay-provider"],
  ["synonym", "refund", "refund"],
  ["synonym", "versiyon beyaz logo", "logo"],
  ["synonym", "budget", "budget"],
  ["synonym", "backup", "backup"],
  ["synonym", "database", "db"],
  ["synonym", "notifications", "push"],
  ["synonym", "emniyet eğitimi", "training"],
  ["synonym", "karanlık mod", "dark"],
  ["synonym", "hata formatı", "errors"],
  ["synonym", "maaş ve personel alımı", "hire"],
  ["synonym", "mükerrer etiket blog", "seo"],
  ["question", "hangi ödeme sağlayıcısını kullanıyoruz ve neden", "pay-provider"],
  ["question", "veritabanı olarak neyi seçtik ve neden SQLite kullanmıyoruz", "db"],
  ["question", "ürünü geri göndermek isteyen müşteriye kaç gün iade süresi veriyoruz", "refund"],
  ["question", "why did we choose Plausible and not something else for the analytics", "analytics"],
  ["question", "kuyruk için neden Redis yerine başka bir şey seçtik", "queue"],
  ["question", "which day of the week are we allowed to do deployments", "deploy"],
  ["question", "telefonda çevrimdışı kalınca yazdığım taslaklar nereye gidiyor", "offline"],
  ["question", "how long does it take until an access token expires", "auth"],
  ["question", "gece alınan yedekler nerede tutuluyor ve kim kopyalıyor", "backup"],
  ["question", "where should I put the secrets for the new service", "secrets"],
  ["question", "metinlerde kullanıcıya nasıl hitap ediyoruz, sen mi siz mi", "tone"],
  ["question", "what is the limit of requests a single key can make in a minute", "ratelimit"],
  ["question", "ödünç alınan bir kitabın süresi kaç hafta ve uzatmak mümkün mü", "loan"],
  ["question", "is there something I should know about the order in which webhook events arrive", "webhook"],
  ["question", "ekip ofise haftada kaç gün geliyor ve diğer günler ne yapıyor", "remote"],
  ["question", "which version of node should I use in the dockerfile", "node"],
  ["none", "kubernetes ingress", null],
  ["none", "yemekhane menüsü", null],
  ["none", "otopark ücreti nasıl ödeniyor", null],
  ["none", "blockchain", null],
  ["none", "what is our vacation policy", null],
  ["none", "GraphQL subscriptions", null],
  ["none", "yaz stajı ne zaman başlıyor ve nasıl başvurulur", null],
  ["none", "bluetooth yazıcı", null],
  ["none", "who is the lawyer we talked to about patents", null],
  ["none", "karbon ayak izi", null],
  ["none", "podcast bölümü için mikrofon", null],
  ["none", "is there a plan to support Windows ARM", null],
];
if (notes.length !== 60 || queries.length !== 60) throw new Error("Expected 60 notes and 60 queries.");

const root = await fs.mkdtemp(path.join(os.tmpdir(), "cera-eval-"));
try {
  const store = new CeraStore(root);
  const ids = new Map();
  for (const [key, tablet, kind, agent, text] of notes) {
    ids.set(key, (await store.saveEntry({ tablet, kind, agent, text })).entry.id);
  }
  const groups = {};
  const add = (name, field) => {
    for (const g of [name, "all"]) {
      const row = groups[g] ??= { answerable: 0, "recall@1": 0, "recall@8": 0, unanswerable: 0, empty: 0, tokens: 0 };
      row[field[0]] += field[1];
    }
  };
  for (const [i, [group, query, key]] of queries.entries()) {
    if ((i % 2 === 0) !== (half === "tune")) continue;
    const { hits, wire } = await store.searchMemory(query, { limit: 8, recordUsage: false });
    add(group, ["tokens", Math.ceil(wire.length / 3.8)]);
    if (key === null) {
      add(group, ["unanswerable", 1]);
      if (!hits.length) add(group, ["empty", 1]);
      if (verbose && hits.length) console.log(`NOT EMPTY ${query} -> ${hits.map(h => h.text.slice(0, 40)).join(" | ")}`);
      continue;
    }
    const rank = hits.findIndex(h => h.entryId === ids.get(key));
    add(group, ["answerable", 1]);
    if (rank === 0) add(group, ["recall@1", 1]);
    if (rank >= 0) add(group, ["recall@8", 1]);
    if (verbose && rank !== 0) console.log(`RANK ${rank + 1} ${query} -> ${hits.slice(0, 3).map(h => h.text.slice(0, 40)).join(" | ")}`);
  }
  console.log(half);
  console.table(groups);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
