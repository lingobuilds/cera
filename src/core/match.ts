import { normalizeForSearch } from "./format.js";

/** Longer queries are cut here to bound the work per search. */
export const MAX_QUERY_CHARS = 1000;

// Word matching for normalized text (see normalizeForSearch): lower case, no diacritics.

// Plural, possessive, case and copula endings. First person "-im" is left out on purpose:
// it would turn "donusum" (conversion) into "donus" (return).
const ending = /^(?:l[ae]r)?(?:[iu]|s[iu]|i?miz|u?muz)?(?:y?[iuae]|n[iuae]|n?[dt][ae]n?|n?[iu]n|y?l[ae]|(?:n?[dt][ae]|n?[iu]n)ki)?(?:[dt][iu]r)?$/;
const hard: Record<string, string> = { b: "p", d: "t", g: "k" };

// "kitab-i" comes from "kitap". Only a vowel ending causes this, so "send" and "sent" stay apart.
function candidates(root: string, suffix: string): string[] {
  const last = root[root.length - 1];
  return hard[last] && /^[aeiu]/.test(suffix) ? [root, root.slice(0, -1) + hard[last]] : [root];
}

// Short roots need a longer ending as evidence, so "kara" stays apart from "kar" and "posta" from "post".
function detachable(rootLength: number, suffix: string): boolean {
  if (suffix === "s") return rootLength >= 4; // English plural
  if (!ending.test(suffix)) return false;
  if (rootLength === 3) return /^(?:l[ae]r|y[iu])/.test(suffix);
  return rootLength > 4 || !/^[ae]$/.test(suffix);
}

function roots(word: string): string[] {
  const found = [word];
  if (!/^[a-z]+$/.test(word)) return found;
  for (let i = 3; i < word.length; i++) {
    if (detachable(i, word.slice(i))) found.push(...candidates(word.slice(0, i), word.slice(i)));
  }
  return found;
}

/** Conservative: true when both words can be the same root with different Turkish endings or an English "s". */
export function sameRoot(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 3 || b.length < 3 || a.slice(0, 3) !== b.slice(0, 3)) return false;
  const other = roots(b);
  return roots(a).some(root => other.includes(root));
}

// Words that connect a question but say nothing about its subject. "not" is missing because it is Turkish for "note".
const fillers = new Set((
  "ve veya ya ile icin bir bu su o da de ki mi mu ne nasil neden niye hangi hangisi kim nerede nereye nereden kac " +
  "kadar gibi daha cok en var yok olarak ise ama fakat her " +
  "a an and or the of to in on at for from by with is are was were be been do does did have has had " +
  "what which who where when why how we our us you your i me my it its this that these those there " +
  "no can could should would will about as if than then so any some"
).split(" "));

const splitWords = (norm: string) => norm.split(/[^a-z0-9_#-]+/);

/** The terms worth searching for: without filler words, unless the query has nothing else. */
export function subjectTerms(terms: string[]): string[] {
  const subject = terms.filter(term => !fillers.has(term));
  return subject.length ? subject : terms;
}

/**
 * Scores notes against a query. Rare terms weigh up to 3.5 and common ones less, so filler or project-wide
 * words cannot tie with the subject of a question. `corpus` must hold every note that can match a term and
 * `total` counts all searched notes, including those that were not loaded.
 */
export function createScorer(
  query: string, active: string[], corpus: string[], total: number, related?: (words: string[]) => number
) {
  // 1 for the word or its beginning, less for another ending and least for a fragment.
  const strength = (term: string, words: string[], norm: string): number =>
    words.some(w => w.startsWith(term)) ? 1
      : words.some(w => sameRoot(w, term)) ? 0.7
      : norm.includes(term) ? 0.4 : 0;

  const analyse = (text: string) => {
    const norm = normalizeForSearch(text), words = splitWords(norm);
    return { norm, words, found: active.map(term => strength(term, words, norm)) };
  };
  const known = new Map<string, ReturnType<typeof analyse>>();
  const seen = active.map(() => 0);
  for (const text of corpus) {
    let item = known.get(text);
    if (!item) known.set(text, item = analyse(text));
    item.found.forEach((found, i) => { if (found) seen[i]++; });
  }
  const size = Math.max(total, corpus.length);
  const rarity = (count: number) => Math.log(1 + size / Math.max(1, count));
  const weights = seen.map(count => corpus.length ? 3.5 * rarity(count) / rarity(1) : 3.5);

  /** `labels` (agent, kind) only list notes when the whole query names them. They never count as note text. */
  return (text: string, labels = ""): number => {
    const { norm, words, found } = known.get(text) ?? analyse(text);
    const matched = found.filter(Boolean).length;
    let score = found.reduce((sum, value, i) => sum + value * weights[i], 0);
    const concepts = related?.(words) ?? 0;
    if (!matched && !concepts) {
      const names = normalizeForSearch(labels).split(/->|[^a-z0-9_-]+/);
      const wanted = active.map(term => term.replace(/^-+|-+$/g, "")).filter(Boolean);
      if (!wanted.length || !wanted.every(term => names.some(name => name.startsWith(term)))) return 0;
      return normalizeForSearch(labels).includes(query) ? 2 : 1; // "claude->codex" is not "codex->claude".
    }
    if (query.length >= 3 && norm.includes(query)) score += 8;
    score += concepts * 1.4;
    if (active.length > 1 && matched === active.length) score += 4;
    return score;
  };
}
