export const LICENSES = ['E', 'D', 'C', 'B', 'A', 'PRO'] as const;
export type License = typeof LICENSES[number];

const COURSES: Record<Exclude<License, 'E'>, { days: number; gain: number; cost: number }> = {
  D: { days: 2, gain: 4, cost: 50000 },
  C: { days: 3, gain: 5, cost: 100000 },
  B: { days: 5, gain: 6, cost: 200000 },
  A: { days: 8, gain: 7, cost: 400000 },
  PRO: { days: 12, gain: 8, cost: 800000 },
};

export const STAFF_ATTRIBUTES = [
  'attacking', 'defending', 'tactical', 'technical', 'fitness', 'gk_stopping', 'youth_dev',
  'man_management', 'motivating', 'discipline', 'determination', 'adaptability',
  'judge_ability', 'judge_potential', 'tac_knowledge', 'scout_network',
  'physiotherapy', 'sports_science', 'injury_prevent', 'rehabilitation',
] as const;
export type StaffAttribute = typeof STAFF_ATTRIBUTES[number];
export type AttributeWeight = { key: StaffAttribute; weight: number; keyAttribute: boolean };

const KEY_ATTRIBUTES: Record<string, StaffAttribute[]> = {
  COACH: ['attacking', 'defending', 'tactical', 'technical', 'fitness', 'gk_stopping', 'youth_dev', 'man_management', 'motivating'],
  SCOUT: ['judge_ability', 'judge_potential', 'tac_knowledge', 'scout_network'],
  PHYSIO: ['physiotherapy', 'sports_science', 'injury_prevent', 'rehabilitation'],
  DIRECTOR: ['man_management', 'discipline', 'determination', 'adaptability', 'tac_knowledge'],
};

export function defaultWeights(staffType: string): AttributeWeight[] {
  const keys = KEY_ATTRIBUTES[staffType] || [];
  return STAFF_ATTRIBUTES.map(key => ({ key, weight: 1, keyAttribute: keys.includes(key) }));
}

export function nextCourse(license: string) {
  const index = LICENSES.indexOf(license as License);
  if (index < 0 || index === LICENSES.length - 1) return null;
  const target = LICENSES[index + 1] as Exclude<License, 'E'>;
  return { target, ...COURSES[target] };
}

export function applyLicenseGains(
  ovr: number, potential: number, attributes: Partial<Record<StaffAttribute, number>>,
  gain: number, weights: AttributeWeight[],
) {
  const cap = Math.max(0, Math.min(100, Math.floor(potential)));
  const room = Math.max(0, cap - ovr);
  const changes: Partial<Record<StaffAttribute, number>> = {};
  const updates: Partial<Record<StaffAttribute, number>> = {};
  let weightedGain = 0;
  let totalWeight = 0;
  if (room > 0) {
    for (const { key, weight, keyAttribute } of weights) {
      if (!STAFF_ATTRIBUTES.includes(key) || weight <= 0) continue;
      const before = attributes[key] ?? 50;
      const increase = Math.max(0, Math.min(keyAttribute ? gain : Math.max(1, gain - 1), room, cap - before));
      if (increase > 0) {
        changes[key] = increase;
        updates[key] = before + increase;
      }
      weightedGain += increase * weight;
      totalWeight += weight;
    }
  }
  const delta = weightedGain > 0 && totalWeight > 0 ? Math.max(1, Math.round(weightedGain / totalWeight)) : 0;
  return { changes, updates, ovrAfter: ovr + Math.min(room, delta) };
}
