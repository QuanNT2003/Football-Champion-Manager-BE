export const POSITION_GROUP_MAP: Record<string, readonly string[]> = {
  DEF: ['CB', 'SW', 'LB', 'RB', 'LWB', 'RWB'],
  MID: ['CM', 'DM', 'AM', 'LAM', 'RAM', 'LM', 'RM'],
  ATT: ['ST', 'SS', 'LW', 'RW'],
  FWD: ['ST', 'SS', 'LW', 'RW'],
};

export const POSITION_ALIAS_MAP: Record<string, string> = {
  CDM: 'DM',
  CAM: 'AM',
  CF: 'SS',
};

/**
 * Expands a comma-separated position filter string (e.g. `'ST,LW,RW'` or `'DEF,CAM'`)
 * into unique canonical DB `positions.code` values.
 */
export function expandPositionFilterCodes(raw?: string | null): string[] {
  if (!raw || raw === 'ALL') return [];
  const tokens = String(raw)
    .split(',')
    .map((t) => t.trim().toUpperCase())
    .filter((t) => t && t !== 'ALL');

  return Array.from(
    new Set(
      tokens.flatMap((token) => {
        if (token in POSITION_GROUP_MAP) return [...POSITION_GROUP_MAP[token]];
        return [POSITION_ALIAS_MAP[token] ?? token];
      }),
    ),
  );
}

/**
 * Extracts individual (non-group) canonical position codes for DB existence validation.
 */
export function extractIndividualPositionCodes(raw?: string | null): string[] {
  if (!raw || raw === 'ALL') return [];
  const tokens = String(raw)
    .split(',')
    .map((t) => t.trim().toUpperCase())
    .filter((t) => t && t !== 'ALL' && !(t in POSITION_GROUP_MAP))
    .map((t) => POSITION_ALIAS_MAP[t] ?? t);

  return Array.from(new Set(tokens));
}
