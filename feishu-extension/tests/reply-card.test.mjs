import assert from 'node:assert/strict';
import test from 'node:test';
import { replyCards } from '../src/reply-card.mjs';

test('builds a Card JSON 2.0 reply that renders Markdown', () => {
  const [card] = replyCards('## 结论\n\n- **重点**：内容\n- [文档](https://example.com)', 3000);

  assert.equal(card.schema, '2.0');
  assert.equal(card.header.title.content, '牛晓腾的分身');
  assert.equal(card.header.subtitle.content, '');
  assert.equal(card.body.elements[0].tag, 'markdown');
  assert.match(card.body.elements[0].content, /\*\*重点\*\*/);
  assert.equal(card.config.width_mode, 'fill');
  assert.doesNotMatch(card.config.summary.content, /[*#\[\]()`]/);
});

test('paginates long replies and labels every card', () => {
  const cards = replyCards(`第一段\n\n${'内容'.repeat(40)}\n\n最后一段`, 40);

  assert.ok(cards.length > 1);
  assert.deepEqual(
    cards.map(card => card.header.subtitle.content),
    cards.map((_, index) => `第 ${index + 1}/${cards.length} 页`),
  );
  assert.match(cards.map(card => card.body.elements[0].content).join('\n'), /最后一段/);
});
