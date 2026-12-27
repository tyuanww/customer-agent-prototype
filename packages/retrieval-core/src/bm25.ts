/**
 * BM25 over caller-named fields. k1, b, and per-field weights are arguments.
 * The index is JSON-serializable: term statistics only, no functions or maps.
 */
import type { TextTokenizer } from './tokenize.js';

export type TermCount = Readonly<{
  term: string;
  count: number;
}>;

export type Bm25FieldInput = Readonly<{
  name: string;
  text: string;
}>;

export type Bm25DocumentInput = Readonly<{
  id: string;
  fields: readonly Bm25FieldInput[];
}>;

export type IndexedField = Readonly<{
  name: string;
  length: number;
  terms: readonly TermCount[];
}>;

export type IndexedDocument = Readonly<{
  id: string;
  fields: readonly IndexedField[];
}>;

export type FieldTermStats = Readonly<{
  field: string;
  terms: readonly TermCount[];
}>;

export type FieldAverageLength = Readonly<{
  field: string;
  length: number;
}>;

export type Bm25Index = Readonly<{
  size: number;
  documents: readonly IndexedDocument[];
  documentFrequency: readonly FieldTermStats[];
  averageLength: readonly FieldAverageLength[];
}>;

export type FieldWeight = Readonly<{
  field: string;
  weight: number;
}>;

export type Bm25Parameters = Readonly<{
  k1: number;
  b: number;
  fieldWeights: readonly FieldWeight[];
}>;

export type RankedHit = Readonly<{
  id: string;
  rank: number;
  score: number;
}>;

export type PreparedBm25 = Readonly<{
  rank: (
    queryTerms: readonly string[],
    isEligible: (documentIndex: number) => boolean,
  ) => readonly (RankedHit & { readonly documentIndex: number })[];
}>;

type FieldStats = { lastDocument: number; totalLength: number };

function firstField(stats: FieldStats, documentIndex: number, length: number): boolean {
  if (stats.lastDocument === documentIndex) return false;
  stats.lastDocument = documentIndex;
  stats.totalLength += length;
  return true;
}

function toTermCounts(counts: Map<string, number>): TermCount[] {
  return Array.from(counts, ([term, count]) => ({ term, count }));
}

export function buildBm25Index(
  documents: readonly Bm25DocumentInput[],
  tokenize: TextTokenizer,
): Bm25Index {
  const statsByField = new Map<string, FieldStats & { frequency: Map<string, number> }>();
  const indexedDocuments = documents.map((document, documentIndex) => ({
    id: document.id,
    fields: document.fields.map((field) => {
      const tokens = tokenize(field.text);
      let stats = statsByField.get(field.name);
      if (!stats) {
        stats = { lastDocument: -1, totalLength: 0, frequency: new Map() };
        statsByField.set(field.name, stats);
      }
      const length = Math.max(tokens.length, 1);
      const counts = new Map<string, number>();
      for (const term of tokens) counts.set(term, (counts.get(term) ?? 0) + 1);
      if (firstField(stats, documentIndex, length)) {
        const { frequency } = stats;
        for (const term of counts.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1);
      }
      return { name: field.name, length, terms: toTermCounts(counts) };
    }),
  }));
  const size = Math.max(indexedDocuments.length, 1);
  return {
    size,
    documents: indexedDocuments,
    documentFrequency: Array.from(statsByField, ([field, { frequency }]) => ({
      field,
      terms: toTermCounts(frequency),
    })),
    averageLength: Array.from(statsByField, ([field, { totalLength }]) => ({
      field,
      length: totalLength / size,
    })),
  };
}

function asCountMap(terms: readonly TermCount[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { term, count } of terms) counts.set(term, count);
  return counts;
}

function idf(df: number, size: number): number {
  return Math.log(1 + (size - df + 0.5) / (df + 0.5));
}

function lengthNormalization(length: number, average: number, { k1, b }: Bm25Parameters): number {
  return k1 * (1 - b + b * (length / Math.max(average, 1)));
}

function scoreTerm(freq: number, inverseFrequency: number, normalization: number, k1: number, weight: number): number {
  const tfNorm = (freq * (k1 + 1)) / (freq + normalization);
  return inverseFrequency * tfNorm * weight;
}

function scoreField(
  queryTerms: readonly string[],
  field: IndexedField,
  df: ReadonlyMap<string, number>,
  avgLength: number,
  size: number,
  weight: number,
  parameters: Bm25Parameters,
): number {
  let score = 0;
  const tf = asCountMap(field.terms);
  const normalization = lengthNormalization(field.length, avgLength, parameters);
  for (const term of queryTerms) {
    const freq = tf.get(term);
    if (freq === undefined || freq <= 0) continue;
    score += scoreTerm(freq, idf(df.get(term) ?? 0, size), normalization, parameters.k1, weight);
  }
  return score;
}

function compareScores(left: Pick<RankedHit, 'score' | 'id'>, right: Pick<RankedHit, 'score' | 'id'>): number {
  return right.score - left.score || left.id.localeCompare(right.id);
}

export function rankBm25(
  queryTerms: readonly string[],
  index: Bm25Index,
  parameters: Bm25Parameters,
): readonly RankedHit[] {
  const weights = new Map(parameters.fieldWeights.map(({ field, weight }) => [field, weight]));
  const averages = new Map(index.averageLength.map(({ field, length }) => [field, length]));
  const uniqueTerms = [...new Set(queryTerms)];
  const dfByField = new Map(index.documentFrequency.map((row) => [row.field, asCountMap(row.terms)]));
  const scored = index.documents
    .map((document) => {
      let score = 0;
      for (const field of document.fields) {
        const weight = weights.get(field.name);
        if (weight === undefined) continue;
        score += scoreField(
          uniqueTerms,
          field,
          dfByField.get(field.name) ?? new Map(),
          averages.get(field.name) ?? 0,
          index.size,
          weight,
          parameters,
        );
      }
      return { id: document.id, score };
    })
    .filter((row) => row.score > 0)
    .sort(compareScores);
  return scored.map((row, offset) => ({ id: row.id, rank: offset + 1, score: row.score }));
}

const POSTING_WIDTH = 3;
type ScoringField = {
  stats: FieldStats & { weight: number; df: number };
  first: boolean;
  length: number;
  normalization: number;
};

/**
 * Build an in-memory inverted index directly from the input corpus.
 * Eligibility is stable within a query. Ranking uses full-corpus statistics.
 * Each documentIndex is the zero-based position in the input.
 */
export function prepareBm25(
  input: readonly Bm25DocumentInput[],
  tokenize: TextTokenizer,
  parameters: Bm25Parameters,
): PreparedBm25 {
  const statsByField = new Map(parameters.fieldWeights.map(({ field, weight }) => [
    field, { lastDocument: -1, totalLength: 0, weight, df: 0 },
  ]));
  const size = Math.max(input.length, 1);
  const documents: FieldRange[] = [];
  const fields: ScoringField[] = [];
  const postingsByTerm = new Map<string, number[]>();

  for (const document of input) {
    const documentIndex = documents.length;
    const start = fields.length;
    for (const field of document.fields) {
      const tokens = tokenize(field.text);
      const stats = statsByField.get(field.name);
      if (!stats) continue;
      const length = Math.max(tokens.length, 1);
      const fieldIndex = fields.length;
      fields.push({ stats, length, first: firstField(stats, documentIndex, length), normalization: 0 });
      for (const term of tokens) {
        const postings = postingsByTerm.get(term);
        if (!postings) postingsByTerm.set(term, [documentIndex, fieldIndex, 1]);
        else if (postings[postings.length - 2] === fieldIndex) postings[postings.length - 1]!++;
        else postings.push(documentIndex, fieldIndex, 1);
      }
    }
    documents.push({ id: document.id, start, end: fields.length });
  }

  for (const field of fields) {
    field.normalization = lengthNormalization(field.length, field.stats.totalLength / size, parameters);
  }
  for (const postings of postingsByTerm.values()) scorePostings(postings, fields, size, parameters.k1);
  return createPreparedBm25(documents, fields.length, postingsByTerm);
}

function scorePostings(postings: number[], fields: ScoringField[], size: number, k1: number): void {
  for (let i = 1; i < postings.length; i += POSTING_WIDTH) {
    const field = fields[postings[i]!]!;
    if (field.first) field.stats.df++;
  }
  for (let i = 1; i < postings.length; i += POSTING_WIDTH) {
    const { stats, normalization } = fields[postings[i]!]!;
    postings[i + 1] = scoreTerm(postings[i + 1]!, idf(stats.df, size), normalization, k1, stats.weight);
  }
  for (let i = 1; i < postings.length; i += POSTING_WIDTH) {
    fields[postings[i]!]!.stats.df = 0;
  }
}

type FieldRange = Readonly<{ id: string; start: number; end: number }>;

function createPreparedBm25(
  documents: readonly FieldRange[],
  fieldCount: number,
  postingsByTerm: ReadonlyMap<string, readonly number[]>,
): PreparedBm25 {
  return Object.freeze({
    rank(queryTerms: readonly string[], isEligible: (documentIndex: number) => boolean) {
      const fieldScores = new Float64Array(fieldCount);
      for (const term of new Set(queryTerms)) {
        const postings = postingsByTerm.get(term);
        if (!postings) continue;
        for (let offset = 0; offset < postings.length; offset += POSTING_WIDTH) {
          const documentIndex = postings[offset]!;
          if (!isEligible(documentIndex)) continue;
          const field = postings[offset + 1]!;
          const contribution = postings[offset + 2]!;
          fieldScores[field] = fieldScores[field]! + contribution;
        }
      }

      // Sum in the original field order to keep legacy floating-point scores.
      const scored = [];
      for (let documentIndex = 0; documentIndex < documents.length; documentIndex++) {
        const { id, start, end } = documents[documentIndex]!;
        let score = 0;
        for (let field = start; field < end; field++) score += fieldScores[field]!;
        if (score > 0) scored.push({ id, score, documentIndex });
      }
      return scored.sort(compareScores)
        .map((row, offset) => ({ ...row, rank: offset + 1 }));
    },
  });
}
