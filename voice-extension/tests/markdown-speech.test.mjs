import assert from 'node:assert/strict';
import test from 'node:test';
import { MarkdownSpeech, markdownToSpeech } from '../public/markdown-speech.mjs';
import { SpeechStream } from '../src/speech-stream.mjs';
import { DoubaoAudio } from '../src/doubao.mjs';

const normalize = text => text.replace(/\s+/g, ' ').trim();
const fixtures = [
  ['## **操作步骤**\n1. 打开**设置**。\n- 点击[帮助文档](https://example.com/a_(b)?x=1)。\n> 输入 `test_workspace`。',
    '操作步骤 打开设置。 点击帮助文档。 输入 test_workspace。'],
  ['**你好。继续**。\n- [x] 完成。\n- [ ] 待处理。\n~~过时~~ _文字_。',
    '你好。继续。 完成。 待处理。 过时 文字。'],
  ['代码如下：\n```js\nconst secret = "不读这段";\n```\n随后继续。\n~~~python\nprint(123)\n~~~\n结束。',
    '代码如下： 代码请查看屏幕。 随后继续。 代码请查看屏幕。 结束。'],
  ['![效果图](https://example.com/a.png)\n普通链接：https://example.com/x。下一句。',
    '效果图 普通链接：链接。下一句。'],
  ['| 项目 | 数值 |\n| --- | ---: |\n| 温度 | -3°C |\n| 增长率 | 12.5% |',
    '， 项目 ， 数值 ， ， 温度 ， -3°C ， ， 增长率 ， 12.5% ，'],
  ['[参考资料][doc]\n[doc]: https://example.com\n正文[^1]，<b>重点</b> &amp; &#x4e2d;。',
    '参考资料 正文，重点 & 中。'],
  ['3 * 4 = 12，C++，C#，a_b，-3.5，50%。',
    '3 乘 4 = 12，C++，C#，a_b，-3.5，50%。'],
  ['### 标题 ###\n项目 | 数值\n--- | ---\n温度 | -3°C',
    '标题 项目 ， 数值 温度 ， -3°C'],
];

test('Markdown speech conversion is stable across every possible two-chunk boundary', () => {
  for (const [input, expected] of fixtures) {
    assert.equal(normalize(markdownToSpeech(input)), expected);
    for (let cut = 0; cut <= input.length; cut++) {
      const stream = new MarkdownSpeech();
      assert.equal(normalize(stream.push(input.slice(0, cut)) + stream.push(input.slice(cut), true)),
        expected, `split=${cut} input=${input}`);
    }
    const stream = new MarkdownSpeech();
    let spoken = '';
    for (const char of input) spoken += stream.push(char);
    spoken += stream.push('', true);
    assert.equal(normalize(spoken), expected, `character stream: ${input}`);
  }
});

test('speech is normalized before phrase cuts while original Markdown subtitles stream immediately', () => {
  let now = 0;
  const stream = new SpeechStream({ firstChars: 12, now: () => now });
  stream.start('turn-1');
  const input = '## **第一句话。第二句话。**\n点击[文档，了解更多](https://example.com/very-long-path)。\n```js\nthrow new Error("不要朗读");\n```\n继续回答。';
  for (const char of input) {
    stream.push(char);
    now += 100;
    stream.read(0);
  }
  stream.push('', true);
  const spoken = stream.items.map(item => item.text).join('');
  assert.equal(stream.read(0).text.text, input);
  assert.match(spoken, /第一句话/);
  assert.match(spoken, /文档，了解更多/);
  assert.match(spoken, /代码请查看屏幕/);
  assert.match(spoken, /继续回答/);
  assert.doesNotMatch(spoken, /https|example|throw|Error|不要朗读|[*#`[\]|]/);
  stream.interrupt();
  stream.start('turn-2'); stream.push('新回复。', true);
  assert.equal(stream.items.at(-1).text, '新回复。');
});

test('long code, destination and malformed constructs do not leak code or URLs or grow unbounded', () => {
  for (const [prefix, body] of [['```js\n', 'x'.repeat(5000)], ['[链接](', 'https://' + 'x'.repeat(5000)]]) {
    const stream = new MarkdownSpeech();
    let output = stream.push(prefix);
    for (const char of body) {
      output += stream.push(char);
      assert.ok(stream.buffer.length <= 1024);
    }
    output += stream.push('', true);
    assert.doesNotMatch(output, /xxx|https/);
  }
});

test('normal prose still releases first phrase immediately and timed phrases before final output', () => {
  let now = 0;
  const stream = new SpeechStream({ firstChars: 32, now: () => now });
  stream.start('turn'); stream.push('你好，今天我们来聊一个有趣的话题。');
  assert.ok(stream.items.length > 0);
  stream.push('接下来还有一段没有标点的回答'); now = 401;
  assert.match(stream.read(0).replies.at(-1).text, /没有标点/);
  assert.equal(stream.done, false);
});

test('provider receives clean speech for direct calls and skips all-markup input', async () => {
  const original = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body).req_params.text);
    return new Response('{"code":20000000}\n');
  };
  try {
    const provider = new DoubaoAudio({ apiKey: 'test-key', speaker: 'test-speaker' });
    await provider.speak('## **你好**\n- [帮助](https://example.com)', new AbortController().signal);
    assert.equal(sent[0], '你好\n帮助');
    const skipped = await provider.speak('** 👋 **\n---', new AbortController().signal);
    assert.equal(sent.length, 1);
    assert.equal((await skipped.json()).code, 20000000);
  } finally { globalThis.fetch = original; }
});
