import assert from 'node:assert/strict';
import test from 'node:test';
import { createPersonResolver } from '../src/person-resolver.mjs';

test('resolves a uniquely named active employee through user contact and IAM', async () => {
  const calls = [];
  const resolver = createPersonResolver({
    configDir: '/tmp/lark-profile',
    profile: 'owner',
    run: async (command, args, options) => {
      calls.push({ command, args, env: options?.env });
      if (command === 'lark-cli') {
        return {
          users: [{
            name: '刘同科',
            enterprise_email: 'liutongke.ltk@bytedance.com',
          }],
        };
      }
      return {
        peopleId: 8961808,
        username: 'liutongke.ltk',
        displayName: '刘同科',
        email: 'liutongke.ltk@bytedance.com',
      };
    },
  });

  assert.deepEqual(await resolver(['刘同科', '刘同科']), [{
    name: '刘同科',
    email: 'liutongke.ltk@bytedance.com',
    username: 'liutongke.ltk',
    peopleId: 8961808,
  }]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].env.LARKSUITE_CLI_CONFIG_DIR, '/tmp/lark-profile');
  assert.equal(calls[0].env.LARKSUITE_CLI_USER_ACCESS_TOKEN, undefined);
});

test('does not resolve ambiguous or invalid employee matches', async () => {
  let mode = 'ambiguous';
  const resolver = createPersonResolver({
    configDir: '/tmp/lark-profile',
    run: async command => {
      if (command === 'lark-cli') {
        return mode === 'ambiguous'
          ? { users: [{ name: '同名' }, { name: '同名' }] }
          : { users: [{ name: '离职用户', enterprise_email: 'former@bytedance.com' }] };
      }
      return {
        peopleId: 1,
        username: 'former',
        displayName: '离职用户',
        terminated: true,
      };
    },
  });

  assert.deepEqual(await resolver(['同名']), []);
  mode = 'former';
  assert.deepEqual(await resolver(['离职用户']), []);
});
