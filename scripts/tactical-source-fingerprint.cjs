const fs = require('node:fs'), path = require('node:path'), { createHash } = require('node:crypto');
module.exports = function tacticalSourceFingerprint(executionModel) {
  if (executionModel && !['contextual_actions_v1', 'contextual_actions_v2'].includes(executionModel)) {
    throw new Error('Unknown execution fingerprint');
  }
  const hash = createHash('sha256');
  const names = ['match-engine.ts', 'match-engine.legacy.ts', 'tactical-matchups.ts', 'tactical-dominance.ts',
    'tactic-normalizer.ts', 'player-suitability.ts', 'player-decision-policy.ts', 'coaching-adaptation.ts', 'tactical-rulebook.ts', 'tactical-rulebook-v2.ts'];
  if (executionModel === 'contextual_actions_v1') names.push('match-engine.v2-4.ts', 'match-action-policy.ts');
  if (executionModel === 'contextual_actions_v2') {
    names.push('match-engine.v2-4.ts', 'match-engine.v2-5.ts', 'match-action-policy.ts', 'match-engine-v2-6-policy.ts');
  }
  for (const name of names) {
    hash.update(name + '\n');
    // Historical reports identify the old module as match-engine.ts. Its exact bytes now live
    // in the frozen replay module; hash the code actually used, keeping that historical identity.
    const source = !executionModel && name === 'match-engine.ts'
      ? 'match-engine.v2-4.ts'
      : executionModel === 'contextual_actions_v1' && name === 'match-engine.ts'
        ? 'match-engine.v2-5.ts'
        : name;
    hash.update(fs.readFileSync(path.resolve(__dirname, '../src/modules/matches', source), 'utf8').replace(/\r\n/g, '\n'));
  }
  return hash.digest('hex');
};
module.exports.guideHash = function guideHash() {
  const rows = fs.readFileSync(path.resolve(__dirname, '../../BANG_THAM_KHAO_KHAC_CHE_CHO_NGUOI_CHOI.md'), 'utf8')
    .split(/\r?\n/).filter(line => /^\|.*\([A-Z0-9_]+\).*\|.*\([A-Z0-9_]+\)/.test(line)).slice(0, 16);
  return createHash('sha256').update(rows.join('\n')).digest('hex');
};
