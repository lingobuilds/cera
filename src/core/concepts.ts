import { sameRoot } from "./match.js";

// Normalized local synonyms are shared by global and focused searches.
// Use whole words so "donusum" does not accidentally match "donus".
const synonyms = [
  ["odeme", "tahsilat", "payment"],
  ["guvenlik", "emniyet", "security", "safety"],
  ["donus", "iade", "return", "refund"],
  ["basvuru", "muracaat", "application"],
  ["gorev", "vazife", "task", "todo"],
  ["iletisim", "haberlesme", "communication"],
  ["hafiza", "bellek", "memory"],
  ["arama", "sorgu", "search", "lookup"],
  ["hata", "yanlislik", "error", "bug"],
  ["sorun", "problem", "issue"],
  ["tekrar", "mukerrer", "yinelenen", "duplicate"],
  ["belge", "dokuman", "document"],
  ["uyari", "ikaz", "warning"],
  ["yedek", "backup"],
  ["guncelleme", "update"],
  ["surum", "versiyon", "version"],
  ["butce", "budget"],
  ["maliyet", "cost"],
  ["yetki", "izin", "permission"],
  ["sonuc", "netice", "result"],
  ["hedef", "amac", "goal"],
  ["cevap", "yanit", "answer", "response"],
  ["duzeltme", "onarim", "fix", "repair"],
  ["silme", "kaldirma", "deletion", "removal"],
];

// Broader developer associations and prefix matching stay scoped to a tablet.
const groups = [
  ["hafiza", "bellek", "memory", "baglam", "context", "token"],
  ["maliyet", "tuketim", "tasarruf", "butce", "cost", "usage", "budget", "optimiz", "saving"],
  ["arama", "aramayi", "sorgu", "search", "lookup", "retrieval"],
  ["hata", "sorun", "bug", "error", "failure", "exception"],
  ["devir", "devret", "handoff", "assign", "atama"],
  ["gorev", "task", "todo"],
  ["yedek", "backup", "restore", "kurtar"],
  ["arsiv", "archive", "sogut", "overflow"],
  ["arayuz", "tasarim", "interface", "layout", "design", "ui"],
  ["mobil", "telefon", "mobile", "phone"],
  ["odeme", "payment", "checkout", "billing"],
  ["dogrula", "test", "verify", "verification", "validation"],
  ["performans", "hiz", "gecikme", "performance", "latency", "speed"],
  ["yetki", "permission", "authorization", "access"],
  ["oturum", "giris", "login", "session", "signin"],
  ["bildirim", "notification", "alert"],
  ["veritabani", "database", "sql"],
  ["tekrar", "yinelen", "mukerrer", "duplicate", "dedup"],
];

function matches(words: string[], group: string[]): boolean {
  return group.some(root => words.some(word => word === root || (root.length >= 4 && word.startsWith(root))));
}

export function relatedTerms(terms: string[], focused: boolean) {
  const related = focused ? groups.filter(group => matches(terms, group)) : [];
  const has = (words: string[], word: string) => words.some(w => sameRoot(w, word));
  const alternatives = synonyms.filter(group => group.some(word => has(terms, word)))
    .map(group => group.filter(word => !has(terms, word)));
  if (!related.length && !alternatives.length) return undefined;
  return {
    roots: [...related.flat(), ...alternatives.flat()],
    score: (words: string[]) => Math.max(
      related.filter(group => matches(words, group)).length,
      alternatives.filter(group => group.some(word => has(words, word))).length
    ),
  };
}
