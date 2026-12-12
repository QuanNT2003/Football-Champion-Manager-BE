// Keep audit defaults in this database on UTC even when the shared MySQL server uses local time.
// DDL commits independently; each step checks metadata so interrupted runs can be retried.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const TIMESTAMP_FIELDS = {
  club_tactics: ['created_at', 'updated_at'],
  competition_qualification_rules: ['created_at', 'updated_at'],
  competition_season_qualification_rules: ['created_at'],
  facilities: ['updated_at'], game_worlds: ['created_at', 'updated_at'],
  match_lineups: ['created_at'], player_attribute_history: ['created_at'],
  player_status: ['updated_at'], player_suspensions: ['created_at'],
  scouting_reports: ['created_at'], server_timeline: ['created_at', 'updated_at'],
  transfer_offers: ['created_at'], users: ['created_at', 'updated_at'],
  youth_intake_candidates: ['created_at'], staff_offers: ['created_at', 'updated_at'],
  club_trophies: ['achieved_at'],
};
const quote = name => {
  if (!/^[a-z_]+$/.test(name)) throw new Error('Invalid timestamp migration identifier');
  return '`' + name + '`';
};

async function migrateDatabaseTimestampsUtc(db, apply = false) {
  const pending = [];
  for (const [table, fields] of Object.entries(TIMESTAMP_FIELDS)) {
    const columns = await db.$queryRaw`
      SELECT COLUMN_NAME AS name, COLUMN_DEFAULT AS default_value, EXTRA AS extra
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table}
      ORDER BY ORDINAL_POSITION
    `;
    for (const field of fields) {
      const column = columns.find(c => c.name === field);
      if (!column) throw new Error(`Missing timestamp column ${table}.${field}`);
      const autoUpdate = /on update current_timestamp/i.test(column.extra);
      const triggerName = `fc_utc_${table}_updated`;
      // Persist the old automatic-update behavior using UTC_TIMESTAMP instead of server NOW().
      if (autoUpdate) {
        const [existing] = await db.$queryRaw`
          SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS
          WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME = ${triggerName}
        `;
        if (!existing) {
          pending.push(`trigger:${table}`);
          if (apply) {
            const changed = columns.filter(c => c.name !== field)
              .map(c => `NOT (NEW.${quote(c.name)} <=> OLD.${quote(c.name)})`).join(' OR ');
            const sql = `CREATE TRIGGER ${quote(triggerName)} BEFORE UPDATE ON ${quote(table)}
              FOR EACH ROW SET NEW.${quote(field)} = IF(
                (NEW.${quote(field)} <=> OLD.${quote(field)}) AND (${changed}),
                UTC_TIMESTAMP(), NEW.${quote(field)})`;
            // CREATE TRIGGER is unsupported by MySQL's prepared-statement protocol.
            // The bundled Prisma schema CLI executes this DDL using the text protocol.
            execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'db', 'execute',
              '--stdin', '--schema', path.resolve(__dirname, '../prisma/schema.prisma')], {
              input: sql, encoding: 'utf8', windowsHide: true, cwd: path.resolve(__dirname, '..'),
            });
          }
        }
      }
      if (!/utc_timestamp/i.test(column.default_value || '') || autoUpdate) {
        pending.push(`${table}.${field}`);
        if (apply) {
          // MODIFY removes ON UPDATE CURRENT_TIMESTAMP; the trigger above replaces it.
          const alteration = autoUpdate
            ? `MODIFY COLUMN ${quote(field)} DATETIME(0) NOT NULL DEFAULT (UTC_TIMESTAMP())`
            : `ALTER COLUMN ${quote(field)} SET DEFAULT (UTC_TIMESTAMP())`;
          await db.$executeRawUnsafe(`ALTER TABLE ${quote(table)} ${alteration}`);
        }
      }
    }
  }
  return { status: apply ? 'applied' : 'dry_run', changes: pending };
}

module.exports = { migrateDatabaseTimestampsUtc };
