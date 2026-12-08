import { Harness as SharedHarness } from '../../voice-core/src/harness.mjs';
export { queryEvidence } from '../../voice-core/src/harness.mjs';

export class Harness extends SharedHarness {
  constructor(root, options = {}) {
    super(root, {
      configUrl: new URL('work/voice-gateway.local.json', root),
      createRequest: { agentPreset: 'live-query', cwd: new URL('live-voice/', root).pathname },
      ...options,
    });
  }
}
