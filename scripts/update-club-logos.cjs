#!/usr/bin/env node
/**
 * Update default club logos for all clubs in MySQL database and/or SQL seed dump.
 *
 * Logo path convention matches the existing avatar/facepack mechanism:
 *   /facepack/clubs/club_logo_01.png .. /facepack/clubs/club_logo_64.png
 *
 * Usage (from footballChampion_BE):
 *   node scripts/update-club-logos.cjs                # Update ALL clubs in MySQL DB
 *   node scripts/update-club-logos.cjs --only-default # Update only NULL/empty/default_logo clubs in DB
 *   node scripts/update-club-logos.cjs --dry-run      # Preview DB update without writing
 *   node scripts/update-club-logos.cjs --sql          # Update qkaito_football_champion_world1_season1_data.sql
 *   node scripts/update-club-logos.cjs --count=64     # Override total logo count (default: 64)
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { once } = require('node:events');

const DEFAULT_LOGO_COUNT = 64;
const ROOT_DIR = path.resolve(__dirname, '../..');
const WORLD1_SQL_FILE = path.join(ROOT_DIR, 'qkaito_football_champion_world1_season1_data.sql');

function getLogoCount() {
  const arg = process.argv.find((a) => a.startsWith('--count='));
  if (!arg) return DEFAULT_LOGO_COUNT;
  const parsed = Number(arg.split('=')[1]);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid --count value: ${arg}`);
  }
  return parsed;
}

/**
 * Deterministic Mulberry32 PRNG matching AvatarGenerator.generateClubLogo(clubId).
 */
function pickClubLogo(clubId, logoCount = DEFAULT_LOGO_COUNT) {
  const seed = Number(clubId);
  let a = (seed ^ 0x9e3779b9) >>> 0;
  let t = (a += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const r = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  const logoNum = Math.floor(r * logoCount) + 1;
  return `/facepack/clubs/club_logo_${String(logoNum).padStart(2, '0')}.png`;
}

async function updateDatabase({ onlyDefault, dryRun, logoCount }) {
  require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();

  try {
    const where = onlyDefault
      ? {
          OR: [
            { logo_url: null },
            { logo_url: '' },
            { logo_url: { contains: 'default_logo' } },
          ],
        }
      : {};

    const clubs = await prisma.clubs.findMany({
      where,
      select: { id: true, name: true, logo_url: true },
      orderBy: { id: 'asc' },
    });

    console.log(
      `[update-club-logos] Found ${clubs.length} clubs to update (onlyDefault=${onlyDefault}, logoCount=${logoCount}, dryRun=${dryRun}).`,
    );

    if (clubs.length === 0) {
      return { total: 0, updated: 0 };
    }

    const sample = clubs.slice(0, 5).map((c) => ({
      id: c.id.toString(),
      name: c.name,
      oldLogo: c.logo_url,
      newLogo: pickClubLogo(c.id, logoCount),
    }));
    console.log('[update-club-logos] Sample mapping:', JSON.stringify(sample, null, 2));

    if (dryRun) {
      return { total: clubs.length, updated: 0, dryRun: true };
    }

    const BATCH_SIZE = 1000;
    let updated = 0;

    for (let i = 0; i < clubs.length; i += BATCH_SIZE) {
      const batch = clubs.slice(i, i + BATCH_SIZE);
      const cases = batch
        .map((c) => `WHEN ${c.id.toString()} THEN '${pickClubLogo(c.id, logoCount)}'`)
        .join(' ');
      const ids = batch.map((c) => c.id.toString()).join(',');

      await prisma.$executeRawUnsafe(
        `UPDATE clubs SET logo_url = CASE id ${cases} END WHERE id IN (${ids})`,
      );
      updated += batch.length;

      if (updated % 5000 === 0 || updated === clubs.length) {
        console.log(`[update-club-logos] Updated ${updated}/${clubs.length} clubs...`);
      }
    }

    console.log(`[update-club-logos] Done! Successfully updated ${updated} clubs in DB.`);
    return { total: clubs.length, updated };
  } finally {
    await prisma.$disconnect();
  }
}

async function updateSqlFile(filePath, { dryRun, logoCount }) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`SQL file not found: ${filePath}`);
  }

  const tempPath = `${filePath}.club-logos.tmp`;
  if (fs.existsSync(tempPath)) {
    fs.unlinkSync(tempPath);
  }

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  const out = dryRun ? null : fs.createWriteStream(tempPath, { encoding: 'utf8' });
  let clubsUpdated = 0;
  let linesScanned = 0;
  const distribution = new Map();

  // Match each individual club tuple inside single-row or multi-row INSERT INTO `clubs` statements:
  // (clubId, world_id, ..., current_competition_id, '/assets/clubs/default_logo.png' | '/facepack/clubs/club_logo_XX.png')
  const clubTupleLogoRegex =
    /(\((\d+),(?:[^()']|'(?:\\.|''|[^'])*')*?)'(?:\/assets\/clubs\/default_logo\.png|\/facepack\/clubs\/club_logo_\d+\.png)'/g;

  try {
    for await (const line of rl) {
      linesScanned++;
      let nextLine = line;

      if (line.startsWith('INSERT INTO `clubs`')) {
        nextLine = line.replace(clubTupleLogoRegex, (_full, prefix, clubIdStr) => {
          const assigned = pickClubLogo(Number(clubIdStr), logoCount);
          clubsUpdated++;
          distribution.set(assigned, (distribution.get(assigned) || 0) + 1);
          return `${prefix}'${assigned}'`;
        });
      }

      if (out) {
        if (!out.write(nextLine + '\n')) {
          await once(out, 'drain');
        }
      }
    }

    if (out) {
      out.end();
      await once(out, 'finish');
      fs.renameSync(tempPath, filePath);
    }

    const counts = [...distribution.values()];
    const minCount = counts.length ? Math.min(...counts) : 0;
    const maxCount = counts.length ? Math.max(...counts) : 0;
    console.log(
      `[update-club-logos] SQL ${path.basename(filePath)}: scanned ${linesScanned} lines, updated ${clubsUpdated} clubs across ${distribution.size} distinct logos (min=${minCount}, max=${maxCount}, dryRun=${dryRun}).`,
    );
    return { linesScanned, clubsUpdated, distinctLogos: distribution.size };
  } catch (err) {
    if (out) {
      out.destroy();
    }
    if (fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
    throw err;
  }
}

async function main() {
  const onlyDefault = process.argv.includes('--only-default');
  const dryRun = process.argv.includes('--dry-run');
  const runSql = process.argv.includes('--sql');
  const runDb = process.argv.includes('--database') || !runSql;
  const logoCount = getLogoCount();

  if (runSql) {
    await updateSqlFile(WORLD1_SQL_FILE, { dryRun, logoCount });
  }
  if (runDb) {
    await updateDatabase({ onlyDefault, dryRun, logoCount });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[update-club-logos] Error:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { pickClubLogo, updateDatabase, updateSqlFile };
