import { Tiktoken } from "js-tiktoken/lite";
import ranks from "js-tiktoken/ranks/o200k_base";

const encoder = new Tiktoken(ranks);
const pieces = new RegExp(ranks.pat_str, "gu");

// js-tiktoken 1.0.21 scans every remaining pair after each merge. For long
// pieces keep the same vocabulary and merge order, updating only neighbours.
function countPiece(bytes: Buffer, vocabulary: Map<string, number>): number {
  const n = bytes.length;
  const next = new Int32Array(n + 1);
  const prev = new Int32Array(n + 1);
  const heap: number[] = [];
  // Rank first, then the leftmost byte offset to break ties.
  function candidate(i: number): number {
    const j = next[i];
    if (j < 0 || j >= n) return -1;
    const rank = vocabulary.get(bytes.subarray(i, next[j]).join(","));
    return rank === undefined ? -1 : rank * n + i;
  }
  function enqueue(i: number) {
    const key = candidate(i);
    if (key < 0) return;
    let k = heap.length;
    while (k > 0) {
      const parent = (k - 1) >>> 1;
      if (heap[parent] <= key) break;
      heap[k] = heap[parent];
      k = parent;
    }
    heap[k] = key;
  }
  for (let i = 0; i < n; i++) {
    next[i] = i + 1;
    prev[i] = i - 1;
  }
  for (let i = 0; i < n; i++) enqueue(i);
  let count = n;
  while (heap.length) {
    const key = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      let k = 0;
      while (2 * k + 1 < heap.length) {
        let child = 2 * k + 1;
        if (child + 1 < heap.length && heap[child + 1] < heap[child]) child++;
        if (heap[child] >= last) break;
        heap[k] = heap[child];
        k = child;
      }
      heap[k] = last;
    }
    const i = key % n;
    if (candidate(i) !== key) continue; // A neighbour already merged.
    const j = next[i];
    next[i] = next[j];
    prev[next[i]] = i;
    next[j] = -1;
    count--;
    if (prev[i] >= 0) enqueue(prev[i]);
    enqueue(i);
  }
  return count;
}

export function countTokens(text: string): number {
  // Keep the reference encoder as a fallback if its internal rank map changes.
  const vocabulary = (encoder as unknown as { rankMap?: Map<string, number> }).rankMap;
  if (text.length < 256 || !(vocabulary instanceof Map)) return encoder.encode(text, [], []).length;
  let total = 0;
  let start = 0;
  for (const match of text.matchAll(pieces)) {
    if (match[0].length < 256) continue;
    total += encoder.encode(text.slice(start, match.index), [], []).length;
    total += countPiece(Buffer.from(match[0]), vocabulary);
    start = match.index! + match[0].length;
  }
  return total + encoder.encode(text.slice(start), [], []).length;
}
