import { Tiktoken } from "js-tiktoken/lite";
import ranks from "js-tiktoken/ranks/o200k_base";

// Loaded on demand so config inspection, probes and basic CLI writes stay cheap.
const encoder = new Tiktoken(ranks);

// The tokenizer merges each unbroken run of letters, symbols or spaces as one piece, in time
// quadratic in its length. 16,000 repeated characters take over ten seconds. Runs this long
// do not occur in prose, so only they are counted in slices. Other text is counted as before.
const LONG_RUN = /[\p{L}\p{M}]{256,}|[^\s\p{L}\p{M}\p{N}]{256,}|\s{256,}/gu;
const SLICE = /[\s\S]{1,32}/gu;

function encodedLength(text: string): number {
  // User notes may literally contain a special-token marker.
  return encoder.encode(text, [], []).length;
}

export function countTokens(text: string): number {
  let total = 0;
  let start = 0;
  for (const run of text.matchAll(LONG_RUN)) {
    total += encodedLength(text.slice(start, run.index));
    for (const slice of run[0].match(SLICE) ?? []) total += encodedLength(slice);
    start = run.index + run[0].length;
  }
  return start ? total + encodedLength(text.slice(start)) : encodedLength(text);
}
