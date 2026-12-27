/**
 * Generic character tokenizer. Callers inject it; the package does not choose
 * a language, stop list, or domain dictionary.
 */
export type TextTokenizer = (text: string) => readonly string[];

export function compactAlphanumeric(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Unicode code-point unigrams plus adjacent bigrams of compactAlphanumeric. */
export function characterUnigramBigramTerms(text: string): readonly string[] {
  const terms: string[] = [];
  let previous = '';
  for (const current of compactAlphanumeric(text)) {
    if (previous) terms.push(previous + current);
    terms.push(current);
    previous = current;
  }
  return terms;
}
