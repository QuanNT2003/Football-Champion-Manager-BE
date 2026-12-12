// Run while the backend is stopped. Dry-run by default; --apply converts existing data once.
require('dotenv').config({ quiet: true });
const { PrismaClient } = require('@prisma/client');
const { migrateDatabaseTimestampsUtc } = require('./migrate-database-timestamps-utc.cjs');

const MIGRATION = 'SYSTEM_TIME_UTC_V1';

async function migrateSystemTimeUtc(db, apply = false) {
  return db.$transaction(async tx => {
    // Serialize concurrent migration runs and weekly settlement across all worlds.
    const worlds = await tx.$queryRaw`SELECT id FROM game_worlds ORDER BY id FOR UPDATE`;
    const marker = await tx.game_events.findFirst({ where: { event_type: MIGRATION } });
    if (marker) return { status: 'already_applied', migration: MIGRATION };
    const matches = await tx.matches.count();
    const weeklyCursors = await tx.game_events.count({ where: { event_type: 'FINANCE_REAL_WEEK' } });
    if (!apply) return { status: 'dry_run', matches, weeklyCursors, from: 'UTC+7', to: 'UTC+0' };
    if (!worlds.length) {
      if (matches) throw new Error('Cannot migrate matches without a world for the migration checkpoint');
      return { status: 'empty_database', matches: 0 };
    }

    const [before] = await tx.$queryRaw`
      SELECT COALESCE(SUM(TO_SECONDS(TIMESTAMP(match_date, kickoff_time))), 0) AS total_seconds FROM matches
    `;
    // This is deliberately a single-table UPDATE: MySQL evaluates assignments left to right.
    // Set the date using the ORIGINAL time before replacing the time itself.
    const converted = await tx.$executeRaw`
      UPDATE matches
      SET match_date = DATE(DATE_SUB(TIMESTAMP(match_date, kickoff_time), INTERVAL 7 HOUR)),
          kickoff_time = TIME(DATE_SUB(TIMESTAMP('1970-01-02', kickoff_time), INTERVAL 7 HOUR))
    `;
    // These cursors represent calendar week boundaries, rather than real event instants.
    // Move the old Sunday 17:00Z marker to Monday 00:00Z, avoiding a second debit this week.
    const cursorsConverted = await tx.$executeRaw`
      UPDATE game_events SET event_date = DATE_ADD(event_date, INTERVAL 7 HOUR)
      WHERE event_type = 'FINANCE_REAL_WEEK' AND DAYOFWEEK(event_date) = 1 AND TIME(event_date) = '17:00:00'
    `;
    const [after] = await tx.$queryRaw`
      SELECT COALESCE(SUM(TO_SECONDS(TIMESTAMP(match_date, kickoff_time))), 0) AS total_seconds FROM matches
    `;
    if (converted !== matches || BigInt(before.total_seconds.toString()) - BigInt(after.total_seconds.toString()) !== BigInt(matches) * 25200n) {
      throw new Error('UTC migration verification failed; rolling back all changes');
    }
    await tx.game_events.create({ data: {
      world_id: worlds[0].id, event_type: MIGRATION, entity_type: 'SYSTEM', entity_id: worlds[0].id,
      event_date: new Date(), status: 'COMPLETED',
      payload: { from: 'UTC+7', to: 'UTC+0', matches: converted, weeklyCursors: cursorsConverted },
    } });
    return { status: 'applied', matches: converted, weeklyCursors: cursorsConverted, migration: MIGRATION };
  }, { timeout: 300000, maxWait: 30000 });
}

if (require.main === module) {
  const db = new PrismaClient();
  migrateSystemTimeUtc(db, process.argv.includes('--apply'))
    .then(async result => ({ ...result, timestamps: await migrateDatabaseTimestampsUtc(db, process.argv.includes('--apply')) }))
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error('UTC migration failed:', error.code || error.errorCode || error.message); process.exitCode = 1; })
    .finally(() => db.$disconnect());
}

module.exports = { migrateSystemTimeUtc, MIGRATION };
