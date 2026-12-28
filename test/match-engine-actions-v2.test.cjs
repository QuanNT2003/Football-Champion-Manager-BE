// Apply all existing execution/fitness/staff/knockout invariants to the 2.6 model.
const fixture = require('./helpers/match-engine-fixture.cjs');
const original = fixture.engineInput;
fixture.engineInput = seed => {
  const input = original(seed);
  Object.assign(input.config, {
    tacticalModel: 'contextual_v2',
    playerFitModel: 'position_role_v1',
    executionModel: 'contextual_actions_v2',
  });
  for (const team of [input.home, input.away]) {
    for (const p of team.players) p.positionAbilities = { [p.position]: p.positionAbility };
  }
  return input;
};
require('./match-engine.test.cjs');
