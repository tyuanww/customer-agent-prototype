import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildBm25Index,
  characterUnigramBigramTerms,
  cosineSimilarity,
  fuseReciprocalRanks,
  prepareBm25,
  rankBm25,
} from '@customer-agent/retrieval-core';

test('compiled retrieval-core entry ranks a serializable corpus', () => {
  assert.deepEqual(characterUnigramBigramTerms('ab'), ['a', 'ab', 'b']);
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  const fused = fuseReciprocalRanks([
    [{ id: 'a', rank: 1 }],
    [{ id: 'a', rank: 1 }],
  ], 60);
  assert.equal(fused[0]?.id, 'a');
  assert.equal(fused[0]?.score, 2 / 61);
  const documents = [
    { id: 'a', fields: [{ name: 'title', text: 'ab' }] },
    { id: 'b', fields: [{ name: 'title', text: 'cd' }] },
  ];
  const index = buildBm25Index(documents, characterUnigramBigramTerms);
  const queryTerms = characterUnigramBigramTerms('ab');
  const parameters = {
    k1: 1.2,
    b: 0.75,
    fieldWeights: [{ field: 'title', weight: 1 }],
  };
  const ranked = rankBm25(queryTerms, index, parameters);
  assert.equal(ranked[0]?.id, 'a');
  assert.equal(ranked.some((row) => row.id === 'b'), false);
  assert.equal(JSON.parse(JSON.stringify(index)).size, index.size);
  const prepared = prepareBm25(documents, characterUnigramBigramTerms, parameters);
  assert.deepEqual(prepared.rank(queryTerms, (documentIndex) => documentIndex === 0),
    [{ ...ranked[0], documentIndex: 0 }]);
});
