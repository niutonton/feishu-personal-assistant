import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseArtifact } from '../public/artifact-selection.mjs';

test('artifact selection starts on the latest artifact', () => {
  assert.deepEqual(chooseArtifact(undefined, ['a', 'b'], undefined), {
    selectedId: 'b',
    added: false,
  });
});

test('artifact selection preserves a manual choice while nothing is added', () => {
  assert.deepEqual(chooseArtifact(new Set(['a', 'b']), ['a', 'b'], 'a'), {
    selectedId: 'a',
    added: false,
  });
});

test('artifact selection switches to the latest newly added artifact', () => {
  assert.deepEqual(chooseArtifact(new Set(['a', 'b']), ['a', 'b', 'c', 'd'], 'a'), {
    selectedId: 'd',
    added: true,
  });
});
