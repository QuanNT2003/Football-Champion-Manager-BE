import { players_squad_type } from '@prisma/client';

export const FIRST_TEAM_SQUAD_LIMIT = 28;
export const YOUTH_SQUAD_BASE_LIMIT = 20;
export const MIN_ACADEMY_LEVEL = 1;
export const MAX_ACADEMY_LEVEL = 10;
export const YOUTH_SQUAD_TYPES: players_squad_type[] = ['YOUTH_U19', 'YOUTH_U21'];

export type SquadCapacityGroup = 'FIRST_TEAM' | 'YOUTH' | 'RESERVES';

export type SquadLimitErrorCode =
  | 'SQUAD_FIRST_TEAM_LIMIT'
  | 'SQUAD_YOUTH_LIMIT'
  | 'SQUAD_FIRST_TEAM_OVERFLOW'
  | 'SQUAD_YOUTH_OVERFLOW'
  | 'SQUAD_FIRST_TEAM_FULL_TRANSFER'
  | 'SQUAD_CLUB_FULL_TRANSFER';

export interface SquadLimitErrorPayload {
  code: SquadLimitErrorCode;
  message: string;
  params: Record<string, string | number>;
}

export interface ClubSquadCapacity {
  academyLevel: number;
  firstTeamCount: number;
  firstTeamLimit: number;
  youthCount: number;
  youthLimit: number;
}

export function clampAcademyLevel(level?: number | null): number {
  const parsed = Math.trunc(Number(level));
  if (!Number.isFinite(parsed) || parsed < MIN_ACADEMY_LEVEL) return MIN_ACADEMY_LEVEL;
  return Math.min(MAX_ACADEMY_LEVEL, parsed);
}

export function youthSquadLimit(academyLevel?: number | null): number {
  return YOUTH_SQUAD_BASE_LIMIT + clampAcademyLevel(academyLevel);
}

export function isYouthSquadType(squadType?: string | null): boolean {
  return squadType === 'YOUTH_U19' || squadType === 'YOUTH_U21';
}

export function isFirstTeamSquadType(squadType?: string | null): boolean {
  // RESERVES are still part of the first-team registration cap; they cannot be used as an uncapped overflow squad.
  return !squadType || squadType === 'FIRST_TEAM' || squadType === 'RESERVES';
}

export function squadCapacityGroup(squadType?: string | null): SquadCapacityGroup {
  if (isYouthSquadType(squadType)) return 'YOUTH';
  if (squadType === 'RESERVES') return 'FIRST_TEAM';
  return 'FIRST_TEAM';
}

export function squadTypesForNumberPool(squadType: players_squad_type): players_squad_type[] {
  return isYouthSquadType(squadType) ? YOUTH_SQUAD_TYPES : [squadType];
}

export async function getClubAcademyLevel(client: any, clubId: bigint): Promise<number> {
  if (typeof client?.facilities?.findFirst !== 'function') {
    return MIN_ACADEMY_LEVEL;
  }
  const facility = await client.facilities.findFirst({
    where: {
      club_id: clubId,
      facility_types: { code: 'YOUTH_ACADEMY' },
    },
    select: {
      facility_levels: { select: { level: true } },
    },
  });
  return clampAcademyLevel(facility?.facility_levels?.level);
}

export async function getClubSquadCapacity(
  client: any,
  clubId: bigint,
  excludePlayerId?: bigint,
): Promise<ClubSquadCapacity | null> {
  if (typeof client?.players?.findMany !== 'function') {
    return null;
  }
  const [academyLevel, clubPlayers] = await Promise.all([
    getClubAcademyLevel(client, clubId),
    client.players.findMany({
      where: { current_club_id: clubId },
      select: { id: true, squad_type: true },
    }),
  ]);

  let firstTeamCount = 0;
  let youthCount = 0;
  for (const player of clubPlayers) {
    if (excludePlayerId !== undefined && player.id === excludePlayerId) continue;
    if (isYouthSquadType(player.squad_type)) {
      youthCount++;
    } else if (isFirstTeamSquadType(player.squad_type)) {
      firstTeamCount++;
    }
  }

  return {
    academyLevel,
    firstTeamCount,
    firstTeamLimit: FIRST_TEAM_SQUAD_LIMIT,
    youthCount,
    youthLimit: youthSquadLimit(academyLevel),
  };
}

/**
 * Resolve destination squad for incoming transfers / free agents / returning loans.
 * - Active acquisitions (`allowOverflow = false`):
 *   - Blocked while either squad is over capacity (must resolve overflow first).
 *   - Players > 21 (or unknown age) can only join FIRST_TEAM (never spill into YOUTH_U21 to bypass the 28 cap).
 *   - Players <= 21 prefer YOUTH_U21 and may join FIRST_TEAM if YOUTH_U21 is full and FIRST_TEAM has space.
 * - Passive returns (`allowOverflow = true`, e.g. expired/terminated loans):
 *   - Players > 21 always return to FIRST_TEAM (overflow allowed if full).
 *   - Players <= 21 prefer YOUTH_U21, then FIRST_TEAM if open, else YOUTH_U21 (overflow allowed).
 */
export function resolveIncomingSquad(
  capacity: ClubSquadCapacity,
  playerAge?: number | null,
  allowOverflow: boolean = false,
): 'FIRST_TEAM' | 'YOUTH_U21' | null {
  const isYouthEligible = typeof playerAge === 'number' && Number.isFinite(playerAge) && playerAge <= 21;
  const firstOpen = capacity.firstTeamCount < capacity.firstTeamLimit;
  const youthOpen = capacity.youthCount < capacity.youthLimit;
  const hasOverflow =
    capacity.firstTeamCount > capacity.firstTeamLimit ||
    capacity.youthCount > capacity.youthLimit;

  if (!allowOverflow && hasOverflow) {
    return null;
  }

  if (isYouthEligible) {
    if (youthOpen) return 'YOUTH_U21';
    if (firstOpen) return 'FIRST_TEAM';
    return allowOverflow ? 'YOUTH_U21' : null;
  }

  if (firstOpen) return 'FIRST_TEAM';
  return allowOverflow ? 'FIRST_TEAM' : null;
}

export function incomingSquadBlockedError(
  capacity: ClubSquadCapacity,
  playerAge?: number | null,
  clubName?: string,
  pendingCount: number = 0,
  isOtherClub: boolean = Boolean(clubName),
): SquadLimitErrorPayload {
  const clubLabel = clubName || (isOtherClub ? 'CLB mua' : 'CLB');
  const otherClubParams: Record<string, string | number> = isOtherClub
    ? { club: clubName || '', otherClub: 1 }
    : { otherClub: 0 };
  const pendingNote = pendingCount > 0 ? ` (đã tính ${pendingCount} đề nghị đang chờ)` : '';

  if (capacity.firstTeamCount > capacity.firstTeamLimit) {
    return {
      code: 'SQUAD_FIRST_TEAM_OVERFLOW',
      message: `Đội Một của ${clubLabel} đang vượt giới hạn (${capacity.firstTeamCount}/${capacity.firstTeamLimit} cầu thủ). Vui lòng giảm xuống tối đa ${capacity.firstTeamLimit} cầu thủ trước khi tiếp nhận thêm.`,
      params: {
        count: capacity.firstTeamCount,
        limit: capacity.firstTeamLimit,
        ...otherClubParams,
      },
    };
  }
  if (capacity.youthCount > capacity.youthLimit) {
    return {
      code: 'SQUAD_YOUTH_OVERFLOW',
      message: `Đội Trẻ của ${clubLabel} đang vượt giới hạn (${capacity.youthCount}/${capacity.youthLimit} cầu thủ theo Học viện cấp ${capacity.academyLevel}). Vui lòng giảm xuống tối đa ${capacity.youthLimit} cầu thủ trước khi tiếp nhận thêm.`,
      params: {
        count: capacity.youthCount,
        limit: capacity.youthLimit,
        level: capacity.academyLevel,
        ...otherClubParams,
      },
    };
  }
  const isYouthEligible = typeof playerAge === 'number' && Number.isFinite(playerAge) && playerAge <= 21;
  if (!isYouthEligible) {
    return {
      code: 'SQUAD_FIRST_TEAM_FULL_TRANSFER',
      message: `Đội Một của ${clubLabel} đã đạt giới hạn tối đa ${capacity.firstTeamLimit} cầu thủ (${capacity.firstTeamCount}/${capacity.firstTeamLimit})${pendingNote}. Vui lòng giải phóng chỗ ở Đội Một trước khi tiếp nhận cầu thủ trên 21 tuổi.`,
      params: {
        count: capacity.firstTeamCount,
        limit: capacity.firstTeamLimit,
        pendingCount,
        ...otherClubParams,
      },
    };
  }
  return {
    code: 'SQUAD_CLUB_FULL_TRANSFER',
    message: `Phòng thay đồ của ${clubLabel} đã đầy (Đội Một ${capacity.firstTeamCount}/${capacity.firstTeamLimit}, Đội Trẻ ${capacity.youthCount}/${capacity.youthLimit})${pendingNote}. Vui lòng giải phóng chỗ trước khi tiếp nhận thêm cầu thủ.`,
    params: {
      firstCount: capacity.firstTeamCount,
      firstLimit: capacity.firstTeamLimit,
      youthCount: capacity.youthCount,
      youthLimit: capacity.youthLimit,
      pendingCount,
      ...otherClubParams,
    },
  };
}

export function incomingSquadBlockedMessage(
  capacity: ClubSquadCapacity,
  playerAge?: number | null,
  clubLabel?: string,
  pendingCount: number = 0,
): string {
  return incomingSquadBlockedError(capacity, playerAge, clubLabel, pendingCount).message;
}

export async function checkTransferOfferCapacity(
  client: any,
  clubId: bigint,
  playerAge?: number | null,
  excludePlayerId?: bigint,
): Promise<SquadLimitErrorPayload | null> {
  const baseCapacity = await getClubSquadCapacity(client, clubId);
  if (!baseCapacity) return null;

  if (
    baseCapacity.firstTeamCount > baseCapacity.firstTeamLimit ||
    baseCapacity.youthCount > baseCapacity.youthLimit
  ) {
    return incomingSquadBlockedError(baseCapacity, playerAge);
  }

  const effectiveCapacity: ClubSquadCapacity = { ...baseCapacity };
  let pendingCount = 0;

  if (typeof client?.transfer_offers?.findMany === 'function') {
    const pendingOffers = await client.transfer_offers.findMany({
      where: {
        from_club_id: clubId,
        status: 'PENDING',
      },
      select: {
        player_id: true,
        players: { select: { age: true } },
      },
    });

    const seenPlayers = new Set<bigint>();
    for (const pending of pendingOffers) {
      if (excludePlayerId !== undefined && pending.player_id === excludePlayerId) continue;
      if (pending.player_id !== undefined && seenPlayers.has(pending.player_id)) continue;
      if (pending.player_id !== undefined) seenPlayers.add(pending.player_id);

      const pendingAge = pending.players?.age;
      const isPendingYouth = typeof pendingAge === 'number' && Number.isFinite(pendingAge) && pendingAge <= 21;
      if (isPendingYouth) {
        if (effectiveCapacity.youthCount < effectiveCapacity.youthLimit) {
          effectiveCapacity.youthCount++;
        } else {
          effectiveCapacity.firstTeamCount++;
        }
      } else {
        effectiveCapacity.firstTeamCount++;
      }
      pendingCount++;
    }
  }

  const targetSquad = resolveIncomingSquad(effectiveCapacity, playerAge, false);
  if (!targetSquad) {
    return incomingSquadBlockedError(effectiveCapacity, playerAge, undefined, pendingCount);
  }
  return null;
}

export async function getNextAvailableSquadNumber(
  client: any,
  clubId: bigint,
  targetSquad: players_squad_type,
  excludePlayerId?: bigint,
): Promise<number> {
  if (typeof client?.players?.findMany !== 'function') {
    return 1;
  }
  const pool = new Set(squadTypesForNumberPool(targetSquad));
  const existingPlayers = await client.players.findMany({
    where: { current_club_id: clubId },
    select: { id: true, squad_type: true, squad_number: true },
  });

  const usedNumbers = new Set<number>();
  let poolCount = 0;
  for (const player of existingPlayers) {
    if (excludePlayerId !== undefined && player.id === excludePlayerId) continue;
    const effectiveType: players_squad_type = player.squad_type || 'FIRST_TEAM';
    if (!pool.has(effectiveType)) continue;
    poolCount++;
    const num = Number(player.squad_number);
    if (num > 0) usedNumbers.add(num);
  }

  for (let num = 1; num <= 99; num++) {
    if (!usedNumbers.has(num)) return num;
  }
  return poolCount + 1;
}

export function firstTeamLimitError(count: number, limit: number = FIRST_TEAM_SQUAD_LIMIT): SquadLimitErrorPayload {
  return {
    code: 'SQUAD_FIRST_TEAM_LIMIT',
    message: firstTeamLimitExceededMessage(count, limit),
    params: { count, limit },
  };
}

export function youthTeamLimitError(count: number, limit: number, academyLevel: number): SquadLimitErrorPayload {
  return {
    code: 'SQUAD_YOUTH_LIMIT',
    message: youthTeamLimitExceededMessage(count, limit, academyLevel),
    params: { count, limit, level: academyLevel },
  };
}

export function firstTeamLimitExceededMessage(count: number, limit: number = FIRST_TEAM_SQUAD_LIMIT): string {
  return `Đội Một đã đạt giới hạn tối đa ${limit} cầu thủ (${count}/${limit}). Hãy chuyển bớt xuống Đội Trẻ, bán, cho mượn hoặc thanh lý cầu thủ trước khi thêm vào Đội Một.`;
}

export function youthTeamLimitExceededMessage(count: number, limit: number, academyLevel: number): string {
  return `Đội Trẻ đã đạt giới hạn tối đa ${limit} cầu thủ theo Học viện cấp ${academyLevel} (${count}/${limit}). Hãy đôn cầu thủ lên Đội Một, bán, cho mượn, thanh lý hoặc nâng cấp Học viện.`;
}

export function clubSquadFullMessage(capacity: ClubSquadCapacity, clubLabel: string = 'CLB'): string {
  return `Phòng thay đồ của ${clubLabel} đã đầy (Đội Một ${capacity.firstTeamCount}/${capacity.firstTeamLimit}, Đội Trẻ ${capacity.youthCount}/${capacity.youthLimit}). Vui lòng giải phóng chỗ trước khi tiếp nhận thêm cầu thủ.`;
}
