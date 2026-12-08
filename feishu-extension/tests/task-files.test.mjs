import assert from 'node:assert/strict';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  extractTaskFileReferences,
  listTaskFiles,
  readTaskFile,
} from '../src/task-files.mjs';

test('task file references only include supported out paths', () => {
  assert.deepEqual(extractTaskFileReferences([
    '脚本已写入 `out/report.py`。',
    '配置见 out/settings.json，重复 out/report.py。',
    '忽略 `../secret.txt`、`out/../secret.txt` 和 out/archive.zip。',
  ].join('\n')), ['out/report.py', 'out/settings.json']);
});

test('task files are listed and read as UTF-8 text', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'task-files-'));
  await mkdir(join(workspace, 'out'));
  await writeFile(join(workspace, 'out', 'hello.py'), 'print("hello")\n');
  const result = '已生成 `out/hello.py`';

  assert.deepEqual(await listTaskFiles(workspace, result), [{
    path: 'out/hello.py',
    name: 'hello.py',
    size: 15,
    language: 'python',
  }]);
  assert.deepEqual(await readTaskFile(workspace, result, 'out/hello.py'), {
    path: 'out/hello.py',
    name: 'hello.py',
    size: 15,
    language: 'python',
    content: 'print("hello")\n',
  });
  await assert.rejects(readTaskFile(workspace, result, 'out/other.py'), /ARTIFACT_NOT_REFERENCED/);
});

test('task files reject symlinks escaping the output directory and binary data', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'task-files-'));
  await mkdir(join(workspace, 'out'));
  await writeFile(join(workspace, 'secret.py'), 'secret\n');
  await symlink(join(workspace, 'secret.py'), join(workspace, 'out', 'linked.py'));
  await writeFile(join(workspace, 'out', 'binary.txt'), Buffer.from([1, 0, 2]));

  assert.deepEqual(await listTaskFiles(workspace, 'out/linked.py'), []);
  await assert.rejects(readTaskFile(workspace, 'out/linked.py', 'out/linked.py'), /ARTIFACT_PATH_NOT_ALLOWED/);
  await assert.rejects(readTaskFile(workspace, 'out/binary.txt', 'out/binary.txt'), /ARTIFACT_BINARY/);
});
