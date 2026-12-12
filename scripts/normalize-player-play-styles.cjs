// Explicit maintenance tool. DDL is read from the canonical root schema, never run on app startup.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { once } = require('node:events');
const { finished } = require('node:stream/promises');
const { createGzip } = require('node:zlib');
const { DEFAULT_STYLE_BY_POSITION, defaultStyleForPosition, styleFitsPosition } = require('../dist/common/player-play-styles');
const root = path.resolve(__dirname, '../..');
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v);
const readLines = file => readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });

function sources() {
  const schema = fs.readFileSync(path.join(root, 'qkaito_football_champion_schema.sql'), 'utf8');
  const seed = fs.readFileSync(path.join(root, 'qkaito_football_champion_seed_data.sql'), 'utf8');
  const ddl = name => schema.match(new RegExp('CREATE TABLE `' + name + '` \\([\\s\\S]*?;'))?.[0];
  const insert = seed.match(/INSERT INTO `play_styles`[\s\S]*?;/)?.[0];
  const catalog = [...insert.matchAll(/^\((\d+), '([A-Z_]+)', '((?:''|[^'])*)', '((?:''|[^'])*)', '(\[[^']+\])'\)/gm)]
    .map(([, id, code, name, name_vi, positions]) => ({ id: Number(id), code, name: name.replaceAll("''", "'"), name_vi: name_vi.replaceAll("''", "'"), position_codes: JSON.parse(positions) }));
  const positionInsert = seed.match(/INSERT INTO `positions`[\s\S]*?;/)[0];
  const positions = new Map([...positionInsert.matchAll(/\((\d+), '([A-Z]+)'/g)].map(([, id, code]) => [Number(id), code]));
  if (catalog.length !== 36 || new Set(catalog.map(s => s.id)).size !== 36 || !ddl('play_styles') || !ddl('player_tactics')) throw Error('Invalid canonical play style catalog');
  for (const code of positions.values()) defaultStyleForPosition(catalog, code);
  return { catalog, positions, insert, ddl };
}

function normalizeStyles(primary, secondary, position, catalog) {
  if (!position) throw Error('Player has no natural position');
  const find = value => typeof value === 'number' ? catalog.find(s => s.id === value) : catalog.find(s => s.code === value);
  const oldPrimary = find(primary), oldSecondary = find(secondary);
  const selected = styleFitsPosition(oldPrimary, position) ? oldPrimary : defaultStyleForPosition(catalog, position);
  return {
    primary_style_id: selected.id,
    secondary_style_id: styleFitsPosition(oldSecondary, position) && oldSecondary.id !== selected.id ? oldSecondary.id : null,
  };
}

function rememberPosition(map, playerId, positionId, ability, preferred) {
  const old = map.get(playerId);
  if (!old || preferred > old.preferred || preferred === old.preferred && (ability > old.ability || ability === old.ability && positionId < old.positionId)) {
    map.set(playerId, { positionId, ability, preferred });
  }
}

async function normalizeSql(file, apply = false) {
  const { catalog, positions, insert, ddl } = sources();
  const natural = new Map();
  let hasDdl = false, hasCatalog = false, hasCatalogData = false;
  for await (const line of readLines(file)) {
    if (line.startsWith('CREATE TABLE `player_tactics`')) hasDdl = true;
    if (line.startsWith('CREATE TABLE `play_styles`')) hasCatalog = true;
    if (line.startsWith('INSERT INTO `play_styles`')) hasCatalogData = true;
    if (!line.startsWith('INSERT INTO `player_positions`')) continue;
    for (const [, id, pos, ability, preferred] of line.matchAll(/\((\d+),\s*(\d+),\s*(\d+),\s*([01])\)/g)) {
      rememberPosition(natural, Number(id), Number(pos), Number(ability), Number(preferred));
    }
  }
  if (!natural.size) throw Error(`${file}: no player positions found`);
  const temp = file + '.play-style-ids.tmp';
  const output = apply ? fs.createWriteStream(temp, { flags: 'wx' }) : null;
  const write = async text => { if (output && !output.write(text.replace(/\r?\n/g, '\r\n') + '\r\n')) await once(output, 'drain'); };
  let skippingDdl = false, skippingCatalogData = false, injected = false;
  let rows = 0, repairedPrimary = 0, removedSecondary = 0;
  try {
    for await (let line of readLines(file)) {
      if (skippingDdl) { if (/^\) ENGINE=/.test(line)) skippingDdl = false; continue; }
      if (skippingCatalogData) { if (line.endsWith(';')) skippingCatalogData = false; continue; }
      if (line.startsWith('CREATE TABLE `play_styles`') || line.startsWith('CREATE TABLE `player_tactics`')) {
        await write(ddl(line.includes('`player_tactics`') ? 'player_tactics' : 'play_styles'));
        skippingDdl = true; continue;
      }
      if (!hasCatalog && hasDdl && line.startsWith('DROP TABLE IF EXISTS `player_tactics`')) {
        await write('-- ID-based play style catalog, synchronized with the master seed.\nDROP TABLE IF EXISTS `play_styles`;\n' + ddl('play_styles') + '\n' + insert);
        injected = true;
      }
      if (!hasDdl && !hasCatalogData && !injected && line.startsWith('LOCK TABLES ')) {
        await write('-- ID-based play style catalog, synchronized with the master seed.\nSET NAMES utf8mb4;\n' + insert);
        injected = true;
      }
      if (line.startsWith('INSERT INTO `play_styles`')) {
        await write(insert); skippingCatalogData = !line.endsWith(';'); continue;
      }
      if (line.startsWith('INSERT INTO `player_tactics`')) {
        let lineRows = 0;
        line = line.replace(/\((\d+),\s*('[A-Z_]+'|\d+|NULL),\s*('[A-Z_]+'|\d+|NULL),((?:[01],){11}[01])\)/g,
          (_, id, primaryValue, secondaryValue, habits) => {
            const decode = v => v === 'NULL' ? null : v.startsWith("'") ? v.slice(1, -1) : Number(v);
            const primary = decode(primaryValue), secondary = decode(secondaryValue);
            const position = positions.get(natural.get(Number(id))?.positionId);
            const normalized = normalizeStyles(primary, secondary, position, catalog);
            const old = catalog.find(s => typeof primary === 'number' ? s.id === primary : s.code === primary);
            if (!old || normalized.primary_style_id !== old.id) repairedPrimary++;
            if (secondary !== null && normalized.secondary_style_id === null) removedSecondary++;
            rows++; lineRows++;
            return `(${id},${normalized.primary_style_id},${normalized.secondary_style_id ?? 'NULL'},${habits})`;
          });
        const tupleCount = (line.match(/\(\d+,/g) || []).length;
        if (!lineRows || tupleCount !== lineRows) throw Error(`${file}: unsupported player_tactics INSERT`);
        line = line.replace(/^INSERT INTO `player_tactics`(?: \([^)]*\))? VALUES /,
          'INSERT INTO `player_tactics` (`player_id`,`primary_style_id`,`secondary_style_id`,`shoots_distance`,`places_shots`,`first_time_shots`,`killer_balls`,`dictates_tempo`,`switches_play`,`cuts_inside`,`hugs_touchline`,`beats_offside`,`comes_deep`,`dives_into_tackles`,`tight_marking`) VALUES ');
      }
      await write(line);
    }
    if (rows !== natural.size) throw Error(`${file}: ${rows} tactics for ${natural.size} player positions`);
    if (output) { output.end(); await finished(output); fs.renameSync(temp, file); }
    return { file: path.basename(file), status: apply ? 'applied' : 'verified', rows, repairedPrimary, removedSecondary };
  } catch (error) {
    if (output) { output.destroy(); await finished(output).catch(() => {}); if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    throw error;
  }
}

async function databaseColumns(db, table) {
  const rows = await db.$queryRawUnsafe('SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', table);
  return new Set(rows.map(r => r.COLUMN_NAME));
}

async function backupDatabase(db, candidates, catalog) {
  const directory = path.resolve(__dirname, '../.local-backups');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `player-play-styles-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl.gz`);
  const gzip = createGzip(), output = fs.createWriteStream(file, { flags: 'wx' }); gzip.pipe(output);
  const write = async value => { if (!gzip.write(json(value) + '\n')) await once(gzip, 'drain'); };
  await write({ table: 'play_styles', rows: catalog });
  await write({ table: 'youth_intake_candidates', rows: candidates });
  let cursor = 0n;
  while (true) {
    const rows = await db.$queryRawUnsafe('SELECT * FROM player_tactics WHERE player_id > ? ORDER BY player_id LIMIT 10000', cursor);
    if (!rows.length) break;
    for (const row of rows) await write({ table: 'player_tactics', row });
    cursor = rows[rows.length - 1].player_id;
  }
  gzip.end(); await finished(output);
  return file;
}

async function normalizeDatabase(db, apply = false) {
  const { catalog, ddl, insert } = sources();
  const columns = await databaseColumns(db, 'player_tactics');
  const isLegacy = columns.has('primary_style');
  if (!isLegacy && !columns.has('primary_style_id')) throw Error('Unsupported player_tactics schema');
  const candidates = await db.$queryRawUnsafe('SELECT id, primary_position_id, profile_data FROM youth_intake_candidates');
  const positions = await db.$queryRawUnsafe('SELECT id, code FROM positions');
  const byPositionId = new Map(positions.map(p => [p.id.toString(), p.code]));
  for (const row of candidates) {
    const profile = typeof row.profile_data === 'string' ? JSON.parse(row.profile_data) : row.profile_data;
    if (!profile?.tactics) throw Error(`Invalid candidate profile ${row.id}`);
    normalizeStyles(profile.tactics.primary_style_id ?? profile.tactics.primary_style, profile.tactics.secondary_style_id ?? profile.tactics.secondary_style ?? null, byPositionId.get(row.primary_position_id.toString()), catalog);
  }
  const [missing] = await db.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM player_tactics pt WHERE NOT EXISTS
    (SELECT 1 FROM player_positions pp JOIN positions p ON p.id=pp.position_id WHERE pp.player_id=pt.player_id)`);
  if (Number(missing.n)) throw Error('Players without positions must be fixed before normalization');
  const [size] = await db.$queryRawUnsafe('SELECT COUNT(*) AS n, MAX(player_id) AS max_id FROM player_tactics');
  if (!apply) return { status: 'dry_run', legacy: isLegacy, playerRows: Number(size.n), candidates: candidates.length };
  const styleColumns = await databaseColumns(db, 'play_styles');
  const existing = styleColumns.size ? await db.$queryRawUnsafe('SELECT * FROM play_styles ORDER BY code') : [];
  if (styleColumns.has('id')) for (const row of existing) {
    const official = catalog.find(s => s.code === row.code);
    if (official && official.id !== row.id) throw Error('Existing catalog IDs conflict with canonical seed');
  }
  const backup = await backupDatabase(db, candidates, existing);
  console.log(json({ backup, playerRows: Number(size.n) }));
  if (isLegacy) {
    const fks = await db.$queryRawUnsafe("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME='player_tactics' AND REFERENCED_TABLE_NAME='play_styles'");
    for (const fk of fks) await db.$executeRawUnsafe(`ALTER TABLE player_tactics DROP FOREIGN KEY \`${fk.CONSTRAINT_NAME}\``);
  }
  if (!styleColumns.size) await db.$executeRawUnsafe(ddl('play_styles'));
  else if (!styleColumns.has('id')) {
    await db.$executeRawUnsafe('ALTER TABLE play_styles ADD COLUMN id INT UNSIGNED NULL FIRST');
    let extraId = Math.max(...catalog.map(s => s.id));
    for (const row of existing) {
      const id = catalog.find(s => s.code === row.code)?.id ?? ++extraId;
      await db.$executeRawUnsafe('UPDATE play_styles SET id=? WHERE code=?', id, row.code);
    }
    await db.$executeRawUnsafe('ALTER TABLE play_styles DROP PRIMARY KEY, MODIFY id INT UNSIGNED NOT NULL AUTO_INCREMENT, ADD PRIMARY KEY (id), ADD UNIQUE KEY uq_play_styles_code (code)');
  }
  await db.$executeRawUnsafe(insert);
  if (!columns.has('primary_style_id')) await db.$executeRawUnsafe('ALTER TABLE player_tactics ADD COLUMN primary_style_id INT UNSIGNED NULL AFTER player_id');
  if (!columns.has('secondary_style_id')) await db.$executeRawUnsafe('ALTER TABLE player_tactics ADD COLUMN secondary_style_id INT UNSIGNED NULL AFTER primary_style_id');
  const primaryJoin = isLegacy ? 'ps.code=pt.primary_style' : 'ps.id=pt.primary_style_id';
  const secondaryJoin = isLegacy ? 'ss.code=pt.secondary_style' : 'ss.id=pt.secondary_style_id';
  const defaults = 'CASE pos.code ' + Object.entries(DEFAULT_STYLE_BY_POSITION).map(([pos, code]) => `WHEN '${pos}' THEN '${code}'`).join(' ') + ' END';
  const joins = `JOIN positions pos ON pos.id=(SELECT pp.position_id FROM player_positions pp WHERE pp.player_id=pt.player_id ORDER BY pp.is_preferred DESC,pp.ability DESC,pp.position_id LIMIT 1)
    LEFT JOIN play_styles ps ON ${primaryJoin} LEFT JOIN play_styles ss ON ${secondaryJoin}
    JOIN play_styles fallback ON fallback.code=${defaults}`;
  const selected = 'CASE WHEN JSON_CONTAINS(ps.position_codes,JSON_QUOTE(pos.code)) THEN ps.id ELSE fallback.id END';
  for (let lower = 0; lower <= Number(size.max_id || 0); lower += 10000) {
    await db.$executeRawUnsafe(`UPDATE player_tactics pt ${joins} SET
      pt.primary_style_id=${selected}, pt.secondary_style_id=CASE
      WHEN JSON_CONTAINS(ss.position_codes,JSON_QUOTE(pos.code)) AND ss.id<>(${selected}) THEN ss.id ELSE NULL END
      WHERE pt.player_id>? AND pt.player_id<=?`, lower, lower + 10000);
    if (lower % 100000 === 0) console.log(json({ normalizedThrough: Math.min(lower + 10000, Number(size.max_id)) }));
  }
  for (const row of candidates) {
    const profile = typeof row.profile_data === 'string' ? JSON.parse(row.profile_data) : row.profile_data;
    const styles = normalizeStyles(profile.tactics.primary_style_id ?? profile.tactics.primary_style, profile.tactics.secondary_style_id ?? profile.tactics.secondary_style ?? null, byPositionId.get(row.primary_position_id.toString()), catalog);
    const { primary_style, secondary_style, ...habits } = profile.tactics;
    const updated = { ...profile, version: 2, tactics: { ...habits, ...styles } };
    await db.$executeRawUnsafe('UPDATE youth_intake_candidates SET profile_data=? WHERE id=?', json(updated), row.id);
  }
  const [invalid] = await db.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM player_tactics pt
    JOIN positions pos ON pos.id=(SELECT pp.position_id FROM player_positions pp WHERE pp.player_id=pt.player_id ORDER BY pp.is_preferred DESC,pp.ability DESC,pp.position_id LIMIT 1)
    LEFT JOIN play_styles ps ON ps.id=pt.primary_style_id LEFT JOIN play_styles ss ON ss.id=pt.secondary_style_id
    WHERE ps.id IS NULL OR NOT JSON_CONTAINS(ps.position_codes,JSON_QUOTE(pos.code))
    OR pt.secondary_style_id IS NOT NULL AND (ss.id IS NULL OR ss.id=ps.id OR NOT JSON_CONTAINS(ss.position_codes,JSON_QUOTE(pos.code)))`);
  if (Number(invalid.n)) throw Error('Position validation failed; legacy columns and backup retained');
  if (isLegacy) await db.$executeRawUnsafe('ALTER TABLE player_tactics DROP COLUMN primary_style, DROP COLUMN secondary_style, MODIFY primary_style_id INT UNSIGNED NOT NULL');
  const indexes = await db.$queryRawUnsafe("SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='player_tactics'");
  const fks = await db.$queryRawUnsafe("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME='player_tactics'");
  for (const kind of ['primary', 'secondary']) {
    const index = `idx_player_tactics_${kind}_style_id`, fk = `fk_player_tactics_${kind}_style_id`, column = `${kind}_style_id`;
    if (!indexes.some(r => r.INDEX_NAME === index)) await db.$executeRawUnsafe(`ALTER TABLE player_tactics ADD INDEX ${index} (${column})`);
    if (!fks.some(r => r.CONSTRAINT_NAME === fk)) await db.$executeRawUnsafe(`ALTER TABLE player_tactics ADD CONSTRAINT ${fk} FOREIGN KEY (${column}) REFERENCES play_styles(id) ON DELETE RESTRICT ON UPDATE CASCADE`);
  }
  return { status: 'applied', playerRows: Number(size.n), invalidPositions: Number(invalid.n), candidates: candidates.length, backup };
}

if (require.main === module) {
  (async () => {
    const apply = process.argv.includes('--apply');
    if (process.argv.includes('--database')) {
      require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
      const { PrismaClient } = require('@prisma/client'); const db = new PrismaClient();
      try { console.log(json(await normalizeDatabase(db, apply))); } finally { await db.$disconnect(); }
    } else {
      const files = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
      for (const file of files.length ? files : ['qkaito_football_champion_world1_season1_data.sql', 'football_champion_fulldata.sql']) {
        console.log(json(await normalizeSql(path.resolve(root, file), apply)));
      }
    }
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { sources, normalizeStyles, normalizeSql, normalizeDatabase, rememberPosition };
