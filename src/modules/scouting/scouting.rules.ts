import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PLAYER_ATTR_COL_MAP } from '../transfers/transfers.service';
import { parsePositiveBigInt } from '../../common/pipes/parse-bigint.pipe';

export const REPORT_ACCESS_MS = 72 * 60 * 60 * 1000;
export interface ScoutingFilters {
  status?: 'ALL' | 'FREE' | 'LOAN' | 'TRANSFER' | 'UNLISTED';
  position?: string; search?: string; nationalityId?: string; styleId?: number;
  minAge?: number; maxAge?: number; minPrice?: number; maxPrice?: number;
  minOvr?: number; maxOvr?: number; maxWage?: number;
  attributes: Record<string, number>;
}

export function scoutingRules(input: number) {
  const level = Math.max(1, Math.min(10, Math.trunc(input || 1)));
  return { level, durationHours: 120 - (level - 1) * 8, playerCount: level + 2,
    maxOvr: Math.min(99, 63 + level * 4), maxWage: 10000 * level * level };
}

export function scoutQuality(attrs: { judge_ability: number; judge_potential: number; tac_knowledge: number; scout_network: number } | null) {
  const keys = ['judge_ability', 'judge_potential', 'tac_knowledge', 'scout_network'] as const;
  const quality = Math.round(keys.reduce((sum, key) => sum + (attrs?.[key] ?? 30), 0) / keys.length);
  return { quality, suitabilityChance: Math.round(25 + Math.max(0, Math.min(100, quality)) * 0.7) };
}

export function normalizeFilters(value: unknown): ScoutingFilters {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('Bộ lọc không hợp lệ');
  const raw = value as Record<string, unknown>;
  const out: ScoutingFilters = { attributes: {} };
  if (raw.status != null) {
    if (typeof raw.status !== 'string' || !['ALL', 'FREE', 'LOAN', 'TRANSFER', 'UNLISTED'].includes(raw.status)) throw new BadRequestException('Trạng thái không hợp lệ');
    out.status = raw.status as ScoutingFilters['status'];
  }
  for (const key of ['position', 'search', 'nationalityId'] as const) {
    if (raw[key] == null || raw[key] === '') continue;
    if (typeof raw[key] !== 'string' || raw[key].length > 100) throw new BadRequestException('Bộ lọc không hợp lệ');
    out[key] = raw[key].trim();
  }
  if (out.nationalityId) {
    try {
      out.nationalityId = parsePositiveBigInt(out.nationalityId, 'Quốc tịch').toString();
    } catch {
      throw new BadRequestException('Quốc tịch không hợp lệ');
    }
  }
  if (raw.styleId != null) {
    if (typeof raw.styleId !== 'number' || !Number.isSafeInteger(raw.styleId) || raw.styleId < 1 || raw.styleId > 4294967295) throw new BadRequestException('Phong cách cầu thủ không hợp lệ');
    out.styleId = raw.styleId;
  }
  for (const [key, limit] of Object.entries({ minAge: 60, maxAge: 60, minOvr: 100, maxOvr: 100, minPrice: 1e12, maxPrice: 1e12, maxWage: 1e9 })) {
    if (raw[key] == null) continue;
    const number = raw[key];
    if (typeof number !== 'number' || !Number.isFinite(number) || number < 0 || number > limit || !Number.isInteger(number)) throw new BadRequestException('Giới hạn bộ lọc không hợp lệ');
    out[key] = number;
  }
  for (const [min, max] of [['minAge', 'maxAge'], ['minOvr', 'maxOvr'], ['minPrice', 'maxPrice']]) {
    if (out[min] != null && out[max] != null && out[min] > out[max]) throw new BadRequestException('Giá trị tối thiểu phải nhỏ hơn tối đa');
  }
  if (raw.attributes != null) {
    if (typeof raw.attributes !== 'object' || Array.isArray(raw.attributes)) throw new BadRequestException('Chỉ số không hợp lệ');
    for (const [key, val] of Object.entries(raw.attributes)) {
      const col = PLAYER_ATTR_COL_MAP[key.toLowerCase()];
      if (typeof col !== 'string' || typeof val !== 'number' || !Number.isInteger(val) || val < 1 || val > 100) throw new BadRequestException('Chỉ số không hợp lệ');
      out.attributes[col] = val;
    }
  }
  return out;
}

/** Geography, position and listing scope are never relaxed by a failed search. */
export function searchScope(worldId: bigint, clubId: bigint, filters: ScoutingFilters, rules: ReturnType<typeof scoutingRules>): Prisma.playersWhereInput {
  const AND: Prisma.playersWhereInput[] = [
    { OR: [{ current_club_id: null }, { current_club_id: { not: clubId } }] },
    { ovr: { lte: rules.maxOvr } },
    { player_contracts: { none: { status: 'ACTIVE', salary: { gt: rules.maxWage } } } },
    { player_contracts: { none: { status: 'ACTIVE', parent_club_id: clubId } } },
    { player_contracts: { none: { status: 'RETIRED' } } },
  ];
  if (filters.status === 'FREE') AND.push({ current_club_id: null });
  if (filters.status === 'LOAN') AND.push({ player_status: { is_loan_listed: true } });
  if (filters.status === 'TRANSFER') AND.push({ player_status: { is_transfer_listed: true } });
  if (filters.status === 'UNLISTED') AND.push({ current_club_id: { not: null }, NOT: { OR: [{ player_status: { is_transfer_listed: true } }, { player_status: { is_loan_listed: true } }] } });
  if (filters.search) AND.push({ OR: [{ first_name: { contains: filters.search } }, { last_name: { contains: filters.search } }, { countries_players_nationality_idTocountries: { name: { contains: filters.search } } }] });
  const groups = {
    DEF: ['CB', 'LB', 'RB', 'LWB', 'RWB', 'SW'],
    MID: ['CM', 'CDM', 'DM', 'CAM', 'AM', 'LAM', 'RAM', 'LM', 'RM'],
    ATT: ['ST', 'CF', 'SS', 'LW', 'RW'],
    FWD: ['ST', 'CF', 'SS', 'LW', 'RW'],
  };
  if (filters.position && filters.position !== 'ALL') AND.push({ player_positions: { some: { positions: { code: { in: groups[filters.position] ?? [filters.position] } } } } });
  return { world_id: worldId, is_retired: false, ...(filters.nationalityId ? { nationality_id: BigInt(filters.nationalityId) } : {}), AND };
}

export function preferenceScope(filters: ScoutingFilters): Prisma.playersWhereInput {
  return {
    ...(filters.minAge != null || filters.maxAge != null ? { age: { gte: filters.minAge, lte: filters.maxAge } } : {}),
    ...(filters.minPrice != null || filters.maxPrice != null ? { market_value: { gte: filters.minPrice, lte: filters.maxPrice } } : {}),
    ...(filters.minOvr != null || filters.maxOvr != null ? { ovr: { gte: filters.minOvr, lte: filters.maxOvr } } : {}),
    ...(filters.maxWage != null ? { player_contracts: { none: { status: 'ACTIVE', salary: { gt: filters.maxWage } } } } : {}),
    ...(filters.styleId != null ? { player_tactics: { is: { OR: [{ primary_style_id: filters.styleId }, { secondary_style_id: filters.styleId }] } } } : {}),
    ...(Object.keys(filters.attributes).length ? { player_attributes: Object.fromEntries(Object.entries(filters.attributes).map(([col, val]) => [col, { gte: val }])) } : {}),
  };
}

export function recruitmentNeeds(slots: { positions: { code: string } }[], roster: { ovr: number; player_positions: { is_preferred: boolean; positions: { code: string } }[] }[]) {
  const required = new Map<string, number>();
  for (const slot of slots) required.set(slot.positions.code, (required.get(slot.positions.code) ?? 0) + 1);
  // Assign each player to one position so a versatile player cannot cover several vacancies at once.
  const counts = new Map<string, number>();
  for (const player of [...roster].sort((a, b) => b.ovr - a.ovr)) {
    const positions = [...player.player_positions].sort((a, b) => Number(b.is_preferred) - Number(a.is_preferred));
    const position = positions.filter(p => required.has(p.positions.code)).sort((a, b) =>
      (counts.get(a.positions.code) ?? 0) / required.get(a.positions.code)! - (counts.get(b.positions.code) ?? 0) / required.get(b.positions.code)!
    )[0]?.positions.code;
    if (position) counts.set(position, (counts.get(position) ?? 0) + 1);
  }
  const average = roster.length ? Math.round(roster.reduce((sum, p) => sum + p.ovr, 0) / roster.length) : 50;
  return [...required].map(([position, starters]) => ({ position, required: starters * 2, available: counts.get(position) ?? 0,
    deficit: Math.max(0, starters * 2 - (counts.get(position) ?? 0)), minOvr: average,
  })).filter(p => p.deficit > 0).sort((a, b) => b.deficit - a.deficit);
}
