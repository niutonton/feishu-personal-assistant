import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const wrapper = fileURLToPath(new URL('../../agent-bin/lark-cli', import.meta.url));

function run(args, extraEnv = {}) {
  return spawnSync(wrapper, args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      DEBUG_FIXTURE: '1',
      DEBUG_RUN_ID: 'post-fix',
      LARK_CLI_REAL_BIN: '/usr/bin/true',
      LARK_DOC_ALLOW_OVERWRITE: '0',
      ...extraEnv,
    },
  });
}

test('blocks whole-document overwrite by default', () => {
  const result = run([
    'docs', '+update',
    '--doc', 'fixture-doc',
    '--command', 'overwrite',
    '--content', 'replacement',
  ]);

  assert.equal(result.status, 64);
  assert.match(result.stderr, /Whole-document overwrite is disabled/);
});

test('requires a concrete revision for destructive targeted edits', () => {
  const result = run([
    'docs', '+update',
    '--doc', 'fixture-doc',
    '--command', 'block_replace',
    '--block-id', 'fixture-block',
    '--content', '<p>replacement</p>',
  ]);

  assert.equal(result.status, 64);
  assert.match(result.stderr, /require an explicit --revision-id/);
});

test('allows revision-guarded targeted edits', () => {
  const result = run([
    'docs', '+update',
    '--doc', 'fixture-doc',
    '--command', 'block_replace',
    '--revision-id', '42',
    '--block-id', 'fixture-block',
    '--content', '<p>replacement</p>',
  ]);

  assert.equal(result.status, 0);
});

test('allows append without a revision because it preserves existing blocks', () => {
  const result = run([
    'docs', '+update',
    '--doc', 'fixture-doc',
    '--command', 'append',
    '--content', '<p>addition</p>',
  ]);

  assert.equal(result.status, 0);
});

test('allows explicit revision-guarded rebuilds only with the opt-in', () => {
  const result = run([
    'docs', '+update',
    '--doc', 'fixture-doc',
    '--command', 'overwrite',
    '--revision-id', '42',
    '--content', 'replacement',
  ], {
    LARK_DOC_ALLOW_OVERWRITE: '1',
  });

  assert.equal(result.status, 0);
});

test('equal-sign flags and duplicate operation flags cannot bypass overwrite protection', () => {
  for (const flags of [
    ['--command=overwrite'],
    ['--command', 'append', '--command=overwrite'],
  ]) {
    const result = run(['docs', '+update', '--doc=fixture-doc', '--content=old', ...flags]);
    assert.equal(result.status, 64);
  }
});

test('rejects latest sentinel and invalid revisions, including equals syntax', () => {
  for (const revision of ['-1', '-2', 'latest', '']) {
    const result = run([
      'docs', '+update', '--command=block_replace', `--revision-id=${revision}`,
      '--block-id=fixture-block', '--content=new',
    ]);
    assert.equal(result.status, 64);
  }
});

test('passes equals syntax and literal flag-like content unchanged', () => {
  const result = run([
    'docs', '+update', '--command=str_replace', '--revision-id=42',
    '--pattern=old', '--content', '--command=overwrite',
  ], { LARK_CLI_REAL_BIN: '/bin/echo' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--content --command=overwrite/);
});

test('read and help commands are unaffected; backend failures propagate', () => {
  assert.equal(run(['docs', '+fetch', '--doc=fixture-doc']).status, 0);
  assert.equal(run(['docs', '+update', '--help']).status, 0);
  assert.equal(run([
    'docs', '+update', '--command=str_replace', '--revision-id=42',
  ], { LARK_CLI_REAL_BIN: '/usr/bin/false' }).status, 1);
});
