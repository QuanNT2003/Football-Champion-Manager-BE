import { banAppliesToMatch, DisciplineMatch, nextClubMatch, suspensionCompetition } from '../players/discipline-scope';
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { playerAvailability, playerAvailabilityInclude } from '../players/player-availability';
import { coachTacticDefaults, LineupPlayer, selectMatchLineup } from '../matches/match-lineup.rules';
import { normalizeInstructions } from '../matches/tactic-normalizer';
import { TACTICAL_RULEBOOK } from '../matches/tactical-rulebook';
import { loadYellowCards, yellowCardMatchScopes, YellowCardAccumulation } from '../players/player-yellow-cards';
import { playerBelongsToSquad, squadAgeLimit, squadPlayerWhere } from '../players/squad-eligibility';
import { coachPositionPresets, coachTacticPreset } from './coach-tactic-preset';
import { parsePositiveBigInt } from '@/common/pipes/parse-bigint.pipe';

@Injectable()
export class TacticsService {
  constructor(private readonly prisma: PrismaService) {}

  async getFormations() {
    return this.prisma.formations.findMany({
      include: {
        formation_positions: {
          include: { positions: true },
          orderBy: { order_no: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    });
  }

  async getTacticalInstructions() {
    return this.prisma.tactical_instructions.findMany({
      orderBy: { category: 'asc' },
    });
  }

  private formatPlayerData(p: any, defaultPos?: string, nextMatch?: DisciplineMatch | null, yellowCards?: YellowCardAccumulation[], squadType = 'FIRST_TEAM') {
    if (!p || !playerBelongsToSquad(p, squadType)) return null;
    const naturalPos =
      p.player_positions?.find((pp: any) => pp.is_preferred)?.positions?.code ||
      p.player_positions?.[0]?.positions?.code;
    return {
      id: p.id.toString(),
      name: `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Cầu thủ',
      first_name: p.first_name,
      last_name: p.last_name,
      squad_number: p.squad_number,
      photo_url: p.photo_url || '/assets/players/default.png',
      age: p.age,
      preferred_foot: p.preferred_foot,
      position: naturalPos || defaultPos || 'MID',
      overall_rating: p.ovr ?? undefined,
      ovr: p.ovr ?? undefined,
      player_positions: (p.player_positions || [])
        .filter((pp: any) => pp.positions?.code)
        .map((pp: any) => ({
          position_code: pp.positions.code,
          is_preferred: Boolean(pp.is_preferred),
          ability: pp.ability ?? (pp.is_preferred ? 100 : 75),
          position: { code: pp.positions.code, name: pp.positions.name },
        })),
      squad_type: p.squad_type || 'FIRST_TEAM',
      status: {
        ...playerAvailability(p, nextMatch, yellowCards),
        condition: p.player_status?.condition,
        fitness: p.player_status?.fitness,
      },
    };
  }

  async getClubTactic(clubId: bigint, squadType: string = 'FIRST_TEAM') {
    const nextMatch = await nextClubMatch(this.prisma, clubId, squadType);
    // 1. Tìm thông tin HLV trưởng của CLB (ưu tiên HLV đội trẻ nếu truy vấn tuyến trẻ)
    let headCoachContract = null;
    const isYouthSquad = squadType === 'YOUTH_U21' || squadType === 'YOUTH_U19';
    if (isYouthSquad || squadType === 'FIRST_TEAM') {
      headCoachContract = await this.prisma.staff_contracts.findFirst({
        where: {
          club_id: clubId,
          status: 'ACTIVE',
          role: isYouthSquad ? 'HEAD_COACH_YOUTH' : 'HEAD_COACH',
          staff: { id: { gt: 0n } },
        },
        include: {
          staff: {
            include: {
              preferred_formation: {
                include: {
                  formation_positions: {
                    include: { positions: true },
                    orderBy: { order_no: 'asc' },
                  },
                },
              },
              secondary_formation: {
                include: {
                  formation_positions: {
                    include: { positions: true },
                    orderBy: { order_no: 'asc' },
                  },
                },
              },
              countries: true,
            },
          },
        },
      });
    }

    if (!headCoachContract) {
      headCoachContract = await this.prisma.staff_contracts.findFirst({
        where: {
          club_id: clubId,
          role: isYouthSquad ? 'ASSISTANT_COACH_YOUTH' : 'ASSISTANT_COACH',
          status: 'ACTIVE',
          staff: { id: { gt: 0n } },
        },
      include: {
        staff: {
          include: {
            preferred_formation: {
              include: {
                formation_positions: {
                  include: { positions: true },
                  orderBy: { order_no: 'asc' },
                },
              },
            },
            secondary_formation: {
              include: {
                formation_positions: {
                  include: { positions: true },
                  orderBy: { order_no: 'asc' },
                },
              },
            },
            countries: true,
          },
        },
      },
    });
    }

    // 2. Tìm tactic đã lưu của CLB theo tuyến đội
    let tactic: any = await this.prisma.club_tactics.findFirst({
      where: {
        club_id: clubId,
        squad_type: (squadType as any) || 'FIRST_TEAM',
      },
      include: {
        formations: {
          include: {
            formation_positions: {
              include: { positions: true },
              orderBy: { order_no: 'asc' },
            },
          },
        },
        club_tactic_positions: {
          include: {
            players: {
              select: {
                ...playerAvailabilityInclude,
                id: true,
                first_name: true,
                last_name: true,
                squad_number: true,
                photo_url: true,
                age: true,
                ovr: true,
                preferred_foot: true,
                squad_type: true,
                player_positions: {
                  include: { positions: true },
                },
              },
            },
            formation_positions: {
              include: { positions: true },
            },
            tactic_position_instructions: { include: { tactical_instructions: true } },
          },
          orderBy: { order_no: 'asc' },
        },
      },
    });

    // 3. Nếu CLB chưa có tactic, khởi tạo nguyên tử theo sơ đồ ưa thích của HLV CLB (tránh race duplicate)
    if (!tactic) {
      const preferredFormation = [
        headCoachContract?.staff?.preferred_formation,
        headCoachContract?.staff?.secondary_formation,
      ].find(formation => formation?.formation_positions.length === 11);
      const fallbackFormations = preferredFormation ? [] : await this.prisma.formations.findMany({
        include: {
          formation_positions: { include: { positions: true }, orderBy: { order_no: 'asc' } },
        },
        orderBy: { id: 'asc' },
      });
      const defaultFormationId = preferredFormation?.id || fallbackFormations.find(formation => formation.formation_positions.length === 11)?.id;

      if (defaultFormationId) {
        let createdOrExistingId: bigint | null = null;
        try {
          createdOrExistingId = await this.prisma.$transaction(async (tx) => {
            const existingTactic = await tx.club_tactics.findFirst({
              where: { club_id: clubId, squad_type: (squadType as any) || 'FIRST_TEAM' },
              select: { id: true },
            });
            if (existingTactic) return existingTactic.id;

            const createdTactic = await tx.club_tactics.create({
              data: {
                club_id: clubId,
                squad_type: (squadType as any) || 'FIRST_TEAM',
                name: squadType === 'FIRST_TEAM' ? 'Đội hình chính' : `Đội hình trẻ ${squadType === 'YOUTH_U19' ? 'U19' : 'U21'}`,
                formation_id: defaultFormationId,
                ...coachTacticDefaults(headCoachContract?.staff?.tactical_style || 'BALANCED'),
              },
            });

            const targetFormation = await tx.formations.findUnique({
              where: { id: defaultFormationId },
              include: {
                formation_positions: {
                  include: { positions: true },
                  orderBy: { order_no: 'asc' },
                },
              },
            });

            const formationPositions = targetFormation?.formation_positions || [];
            const coachRoles = coachPositionPresets(formationPositions, headCoachContract?.staff?.tactical_style || 'BALANCED');
            const ageLimit = squadAgeLimit(squadType);
            const roster = await tx.players.findMany({
              where: {
                current_club_id: clubId,
                ...squadPlayerWhere(squadType),
                ...(ageLimit ? { age: { lte: ageLimit } } : {}),
              },
              include: {
                player_status: true,
                player_positions: { include: { positions: true } },
                injuries: { where: { status: { in: ['ACTIVE', 'RECOVERING'] }, days_remaining: { gt: 0 } } },
                player_attributes: true,
                player_mentality: true,
                player_tactics: { include: { primary_play_style: true, secondary_play_style: true } },
                player_suspensions: { where: { status: 'ACTIVE' }, include: { competition_seasons: suspensionCompetition } },
              },
            });
            const matchReadyRoster = roster.map(player => {
              const suspended = player.player_suspensions.length
                ? player.player_suspensions.some(ban => nextMatch ? banAppliesToMatch(ban, nextMatch) : false)
                : Boolean(player.player_status?.is_suspended);
              return { ...player, player_status: player.player_status ? { ...player.player_status, is_suspended: suspended } : null };
            }) as LineupPlayer[];
            const selected = targetFormation
              ? selectMatchLineup(formationPositions, matchReadyRoster, [], false)
              : [];
            for (let i = 0; i < formationPositions.length; i++) {
              const formPos = formationPositions[i];
              const player = selected[i]?.player || null;
              await tx.club_tactic_positions.create({
                data: {
                  tactic_id: createdTactic.id,
                  formation_position_id: formPos.id,
                  player_id: player ? player.id : null,
                  role: coachRoles[i].role,
                  duty: coachRoles[i].duty,
                  lineup_role: 'STARTING',
                  order_no: i + 1,
                },
              });
            }

            for (let j = 0; j < 9; j++) {
              const benchPlayer = selected[formationPositions.length + j]?.player || null;
              await tx.club_tactic_positions.create({
                data: {
                  tactic_id: createdTactic.id,
                  formation_position_id: null,
                  player_id: benchPlayer ? benchPlayer.id : null,
                  role: 'BENCH',
                  duty: 'SUPPORT',
                  lineup_role: 'SUBSTITUTE',
                  order_no: j + 1,
                },
              });
            }

            return createdTactic.id;
          });
        } catch (err: any) {
          if (err?.code === 'P2002') {
            const raced = await this.prisma.club_tactics.findFirst({
              where: { club_id: clubId, squad_type: (squadType as any) || 'FIRST_TEAM' },
              select: { id: true },
            });
            createdOrExistingId = raced?.id ?? null;
          } else {
            throw err;
          }
        }

        if (createdOrExistingId) {
          // Tải lại tactic
          tactic = await this.prisma.club_tactics.findUnique({
            where: { id: createdOrExistingId },
            include: {
              formations: {
                include: {
                  formation_positions: {
                    include: { positions: true },
                    orderBy: { order_no: 'asc' },
                  },
                },
              },
              club_tactic_positions: {
                include: {
                  players: {
                    select: {
                      ...playerAvailabilityInclude,
                      id: true,
                      first_name: true,
                      last_name: true,
                      squad_number: true,
                      photo_url: true,
                      age: true,
                      ovr: true,
                      preferred_foot: true,
                      squad_type: true,
                      player_positions: {
                        include: { positions: true },
                      },
                    },
                  },
                  formation_positions: {
                    include: { positions: true },
                  },
                  tactic_position_instructions: { include: { tactical_instructions: true } },
                },
                orderBy: { order_no: 'asc' },
              },
            },
          });
        }
      }
    }

    const allPositions: any[] = tactic?.club_tactic_positions || [];
    const yellowCards = await loadYellowCards(this.prisma, allPositions.flatMap(pos => pos.players ? [pos.players.id] : []), yellowCardMatchScopes([nextMatch]));
    
    // 4. Phân chia đá chính (STARTING) và dự bị (SUBSTITUTE)
    const startingPositionsRaw = allPositions.filter(
      (pos) => pos.lineup_role === 'STARTING' || pos.formation_position_id !== null,
    );
    const subPositionsRaw = allPositions.filter(
      (pos) => pos.lineup_role === 'SUBSTITUTE',
    );

    const formattedStartingPositions = startingPositionsRaw.map((pos) => ({
      ...pos,
      instructions: (pos.tactic_position_instructions || []).filter(i => i.value !== 0).map(i => i.tactical_instructions.code),
      players: this.formatPlayerData(pos.players, pos.formation_positions?.slot_code, nextMatch, yellowCards.get(pos.players?.id), squadType),
    }));

    // Sắp xếp 9 ghế dự bị theo order_no (1..9), nếu ghế nào chưa có cầu thủ thì players = null
    const formattedSubstitutes = [];
    for (let seat = 1; seat <= 9; seat++) {
      const foundSub = subPositionsRaw.find((s) => s.order_no === seat) || subPositionsRaw[seat - 1];
      if (foundSub) {
        formattedSubstitutes.push({
          id: foundSub.id.toString(),
          order_no: seat,
          lineup_role: 'SUBSTITUTE',
          players: this.formatPlayerData(foundSub.players, undefined, nextMatch, yellowCards.get(foundSub.players?.id), squadType),
        });
      } else {
        formattedSubstitutes.push({
          id: `empty_sub_${seat}`,
          order_no: seat,
          lineup_role: 'SUBSTITUTE',
          players: null,
        });
      }
    }

    return {
      ...tactic,
      next_match: nextMatch ? { id: String(nextMatch.id), competition_season_id: nextMatch.competition_season_id == null ? null : String(nextMatch.competition_season_id), competition_name: nextMatch.competition_seasons?.name || null } : null,
      club_tactic_positions: formattedStartingPositions,
      substitutes: formattedSubstitutes,
      headCoach: headCoachContract?.staff
        ? {
            id: headCoachContract.staff.id.toString(),
            role: headCoachContract.role,
            name: headCoachContract.staff.name,
            photoUrl: headCoachContract.staff.photo_url,
            reputation: headCoachContract.staff.reputation,
            coachingLicense: headCoachContract.staff.coaching_license,
            tacticalStyle: headCoachContract.staff.tactical_style,
            preferredTactic: headCoachContract.staff.preferred_formation
              ? coachTacticPreset(headCoachContract.staff.preferred_formation, headCoachContract.staff.tactical_style || 'BALANCED') : null,
            nationality: headCoachContract.staff.countries?.name || 'Vietnam',
            countryCode: headCoachContract.staff.countries?.code || 'VIE',
            preferredFormation: headCoachContract.staff.preferred_formation
              ? {
                  id: headCoachContract.staff.preferred_formation.id.toString(),
                  code: headCoachContract.staff.preferred_formation.code,
                  name: headCoachContract.staff.preferred_formation.name,
                }
              : null,
            secondaryFormation: headCoachContract.staff.secondary_formation
              ? {
                  id: headCoachContract.staff.secondary_formation.id.toString(),
                  code: headCoachContract.staff.secondary_formation.code,
                  name: headCoachContract.staff.secondary_formation.name,
                }
              : null,
          }
        : null,
    };
  }

  async updateClubTactic(
    clubId: bigint,
    dto: any,
    squadType: string = 'FIRST_TEAM',
  ) {
    const finalSquadType = dto.squadType || squadType || 'FIRST_TEAM';
    const instructionCodes: string[] = [...new Set<string>((dto.positions || []).flatMap(p => p.instructions || []))];
    if (instructionCodes.some(code => !TACTICAL_RULEBOOK.instructions.includes(code))) {
      throw new BadRequestException('Mã chỉ dẫn chiến thuật không hợp lệ');
    }
    const instructionRows = instructionCodes.length ? await this.prisma.tactical_instructions.findMany({ where: { code: { in: instructionCodes } } }) : [];
    if (instructionRows.length !== instructionCodes.length) throw new BadRequestException('Thiếu chỉ dẫn trong danh mục chiến thuật');

    const requestedFormationId = dto.formationId ? parsePositiveBigInt(dto.formationId, 'ID sơ đồ') : undefined;
    const starterPositionsInput = Array.isArray(dto.positions) ? dto.positions : [];
    const substituteInput = Array.isArray(dto.substitutes) ? dto.substitutes : [];
    if (starterPositionsInput.length > 11 || substituteInput.length > 9) {
      throw new BadRequestException('Đội hình chỉ được có tối đa 11 cầu thủ đá chính và 9 cầu thủ dự bị');
    }

    // Validate no duplicate player assignments across starters & substitutes
    const assignedPlayerIds: bigint[] = [];
    const seenPlayerIds = new Set<string>();
    const seenFormationPositionIds = new Set<string>();
    for (const pos of starterPositionsInput) {
      if (pos.formationPositionId) {
        const formationPositionId = parsePositiveBigInt(pos.formationPositionId, 'ID vị trí sơ đồ');
        const key = formationPositionId.toString();
        if (seenFormationPositionIds.has(key)) {
          throw new BadRequestException('Một vị trí sơ đồ không thể được gán nhiều hơn một lần');
        }
        seenFormationPositionIds.add(key);
      }
      if (pos.playerId) {
        const pid = parsePositiveBigInt(pos.playerId, 'ID cầu thủ');
        const key = pid.toString();
        if (seenPlayerIds.has(key)) {
          throw new BadRequestException('Một cầu thủ không thể xuất hiện hai lần trong đội hình');
        }
        seenPlayerIds.add(key);
        assignedPlayerIds.push(pid);
      }
    }
    for (const sub of substituteInput) {
      if (sub?.playerId) {
        const pid = parsePositiveBigInt(sub.playerId, 'ID cầu thủ dự bị');
        const key = pid.toString();
        if (seenPlayerIds.has(key)) {
          throw new BadRequestException('Một cầu thủ không thể vừa đá chính vừa dự bị hoặc lặp lại trên ghế dự bị');
        }
        seenPlayerIds.add(key);
        assignedPlayerIds.push(pid);
      }
    }

    await this.prisma.$transaction(async tx => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT id FROM clubs WHERE id = ${clubId} FOR UPDATE`;
      }

      // Xác thực tất cả cầu thủ được xếp đội hình thực sự thuộc CLB này & hợp lệ độ tuổi
      if (assignedPlayerIds.length > 0) {
        const clubPlayers = await tx.players.findMany({
          where: {
            id: { in: assignedPlayerIds },
            current_club_id: clubId,
            ...squadPlayerWhere(finalSquadType),
          },
          select: { id: true, age: true, squad_type: true },
        });
        if (clubPlayers.length !== assignedPlayerIds.length) {
          throw new ForbiddenException('Tất cả cầu thủ trong đội hình phải thuộc CLB và đúng tuyến đội đang chỉnh sửa');
        }
        const ageLimit = squadAgeLimit(finalSquadType);
        if (ageLimit !== null && clubPlayers.some((p) => p.age > ageLimit)) {
          throw new BadRequestException(`Đội hình ${finalSquadType} chỉ chấp nhận cầu thủ từ ${ageLimit} tuổi trở xuống`);
        }
      }

      let tactic = await tx.club_tactics.findFirst({
        where: {
          club_id: clubId,
          squad_type: (finalSquadType as any),
        },
      });

      const effectiveFormationId = requestedFormationId ?? tactic?.formation_id ?? 1n;
      if (starterPositionsInput.length > 0 || requestedFormationId) {
        const validFormation = await tx.formations.findUnique({
          where: { id: effectiveFormationId },
          include: { formation_positions: { select: { id: true } } },
        });
        if (!validFormation) {
          throw new BadRequestException('Sơ đồ chiến thuật không tồn tại');
        }
        if (starterPositionsInput.length > 0) {
          const allowedPosIds = new Set(validFormation.formation_positions.map((fp) => fp.id.toString()));
          for (const pos of starterPositionsInput) {
            if (pos.formationPositionId) {
              const fpId = parsePositiveBigInt(pos.formationPositionId, 'ID vị trí sơ đồ');
              if (!allowedPosIds.has(fpId.toString())) {
                throw new BadRequestException('Vị trí cầu thủ không thuộc sơ đồ chiến thuật đang chọn');
              }
            }
          }
        }
      }

      if (!tactic) {
        tactic = await tx.club_tactics.create({
          data: {
            club_id: clubId,
            squad_type: (finalSquadType as any),
            name: dto.name || (finalSquadType === 'YOUTH_U21' ? 'Đội hình trẻ U21' : 'Đội hình thi đấu'),
            formation_id: effectiveFormationId,
            mentality: dto.mentality || 'BALANCED',
            tempo: dto.tempo ?? 50,
            passing_style: dto.passingStyle || 'MIXED',
            pressing_intensity: dto.pressingIntensity ?? 50,
            defensive_line: dto.defensiveLine ?? 50,
          },
        });
      } else {
        await tx.club_tactics.update({
          where: { id: tactic.id },
          data: {
            ...(dto.name ? { name: dto.name } : {}),
            ...(requestedFormationId ? { formation_id: requestedFormationId } : {}),
            ...(dto.mentality ? { mentality: dto.mentality } : {}),
            ...(dto.tempo !== undefined ? { tempo: Number(dto.tempo) } : {}),
            ...(dto.passingStyle ? { passing_style: dto.passingStyle } : {}),
            ...(dto.pressingIntensity !== undefined ? { pressing_intensity: Number(dto.pressingIntensity) } : {}),
            ...(dto.defensiveLine !== undefined ? { defensive_line: Number(dto.defensiveLine) } : {}),
            updated_at: new Date(),
          },
        });
      }

      // 1. CẬP NHẬT HOẶC TẠO MỚI 11 VỊ TRÍ ĐÁ CHÍNH (STARTING XI)
      if (dto.positions && dto.positions.length > 0) {
        const existingStarters = await tx.club_tactic_positions.findMany({
          where: {
            tactic_id: tactic.id,
            lineup_role: 'STARTING',
          },
        });

        const activeFormationPosIds: bigint[] = [];

        for (let i = 0; i < dto.positions.length; i++) {
          const pos = dto.positions[i];
          if (pos.formationPositionId) {
            const formPosId = BigInt(pos.formationPositionId);
            activeFormationPosIds.push(formPosId);
            const pId = pos.playerId ? BigInt(pos.playerId) : null;

            const matched = existingStarters.find(
              (e) => e.formation_position_id !== null && e.formation_position_id === formPosId,
            );

            let positionId: bigint;
            if (matched) {
              // Có rồi -> CẬP NHẬT
              const savedPosition = await tx.club_tactic_positions.update({
                where: { id: matched.id },
                data: {
                  player_id: pId,
                  role: pos.role || 'STANDARD',
                  duty: pos.duty || 'SUPPORT',
                  order_no: i + 1,
                },
              });
              positionId = savedPosition.id;
            } else {
              // Chưa có -> TẠO MỚI
              const savedPosition = await tx.club_tactic_positions.create({
                data: {
                  tactic_id: tactic.id,
                  formation_position_id: formPosId,
                  player_id: pId,
                  role: pos.role || 'STANDARD',
                  duty: pos.duty || 'SUPPORT',
                  lineup_role: 'STARTING',
                  order_no: i + 1,
                },
              });
              positionId = savedPosition.id;
            }
            if (pos.instructions !== undefined) {
              const codes = normalizeInstructions(pos.instructions);
              await tx.tactic_position_instructions.deleteMany({ where: { tactic_position_id: positionId } });
              if (codes.length) await tx.tactic_position_instructions.createMany({ data: codes.map(code => ({
                tactic_position_id: positionId, instruction_id: instructionRows.find(row => row.code === code).id, value: 1,
              })) });
            }
          }
        }

        // Nếu HLV đổi sang sơ đồ mới, dọn dẹp các vị trí của sơ đồ cũ không còn trong sơ đồ mới
        if (activeFormationPosIds.length > 0) {
          await tx.club_tactic_positions.deleteMany({
            where: {
              tactic_id: tactic.id,
              lineup_role: 'STARTING',
              formation_position_id: { notIn: activeFormationPosIds },
            },
          });
        }
      }

      // 2. CẬP NHẬT HOẶC TẠO MỚI 9 GHẾ DỰ BỊ (SUBSTITUTES)
      // Đảm bảo đủ 9 ghế (order_no = 1..9), nếu ghế chưa fill cầu thủ thì player_id = null
      if (dto.substitutes !== undefined) {
        const existingSubs = await tx.club_tactic_positions.findMany({
          where: {
            tactic_id: tactic.id,
            lineup_role: 'SUBSTITUTE',
          },
          orderBy: { order_no: 'asc' },
        });

        const subInputs = dto.substitutes || [];

        for (let seatNo = 1; seatNo <= 9; seatNo++) {
          // Tìm ghế tương ứng từ DTO (theo orderNo hoặc theo index)
          const inputSub = subInputs.find((s) => (s.orderNo || 0) === seatNo) || subInputs[seatNo - 1];
          const pId = inputSub?.playerId ? BigInt(inputSub.playerId) : null;

          // Tìm bản ghi ghế dự bị hiện có trong CSDL
          const matchedSub = existingSubs.find((e) => e.order_no === seatNo) || existingSubs[seatNo - 1];

          if (matchedSub) {
            // Có rồi -> CẬP NHẬT (player_id có thể là null nếu ghế chưa fill)
            await tx.club_tactic_positions.update({
              where: { id: matchedSub.id },
              data: {
                formation_position_id: null,
                player_id: pId,
                role: 'BENCH',
                duty: 'SUPPORT',
                order_no: seatNo,
              },
            });
          } else {
            // Chưa có -> TẠO MỚI ghế dự bị này
            await tx.club_tactic_positions.create({
              data: {
                tactic_id: tactic.id,
                formation_position_id: null,
                player_id: pId,
                role: 'BENCH',
                duty: 'SUPPORT',
                lineup_role: 'SUBSTITUTE',
                order_no: seatNo,
              },
            });
          }
        }

        // Xóa các ghế thừa nếu trước đó có > 9 ghế
        if (existingSubs.length > 9) {
          const extraIds = existingSubs.slice(9).map((e) => e.id);
          await tx.club_tactic_positions.deleteMany({
            where: { id: { in: extraIds } },
          });
        }

      }
    }, { timeout: 10_000 });

    return {
      message: 'Cập nhật chiến thuật, đội hình xuất phát và danh sách dự bị thành công!',
      tactic: await this.getClubTactic(clubId, finalSquadType),
    };
  }
}
