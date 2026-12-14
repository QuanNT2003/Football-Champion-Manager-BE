const { engineInput } = require('./match-engine-fixture.cjs');
function fitInput(input) {
  input = structuredClone(input);
  input.config = { ...input.config, tacticalModel: 'contextual_v2', playerFitModel: 'position_role_v1', cardRate: 2 / 3 };
  delete input.config.rulesetHash; delete input.config.rulesetVersion;
  for (const team of [input.home, input.away]) for (const p of team.players) p.positionAbilities = { [p.position]: p.positionAbility };
  return input;
}
function frozenFitInputs() {
  const cases = require('../fixtures/contextual-v1-baseline.json').cases.map(c => ({ scenario: c.scenario, input: fitInput(c.input) }));
  const dismissed = fitInput(engineInput(1)), captain = dismissed.home.players[1];
  for (const p of dismissed.home.players) {
    p.isCaptain = p.id === captain.id; p.mentality.temperament = p.isCaptain ? 0 : 100;
    p.traits.dives_into_tackles = p.isCaptain ? 1 : 0;
  }
  for (const c of dismissed.home.coaches) c.attributes.discipline = 0;
  dismissed.config.cardRate = 1;
  cases.push({ scenario: 'dismissed-captain', input: dismissed });
  const long = fitInput(engineInput(42));
  for (const p of long.home.players) p.traits.shoots_distance = 1;
  cases.push({ scenario: 'distance-habit', input: long });
  const tired = fitInput(engineInput(73));
  for (const p of tired.home.players.filter(p => p.started)) p.status.fitness = 0;
  cases.push({ scenario: 'exhausted-replacements', input: tired });
  return cases;
}
function actionInput(seed = 42) {
  const input = fitInput(engineInput(seed));
  input.config.executionModel = 'contextual_actions_v1';
  return input;
}
module.exports = { frozenFitInputs, actionInput };
