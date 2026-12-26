const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { ClubsService } = require('../dist/modules/clubs/clubs.service');

function fixture() {
  const rows = Array.from({ length: 36 }, (_, index) => ({
    id: BigInt(index + 1), club_id: index === 35 ? 2n : 1n, season_id: 1n,
    news_type: index % 2 ? 'TRANSFER' : 'MATCH', title: `News ${index + 1}`,
    content: 'Club event', thumbnail_url: null,
    // Deliberately identical publication times to exercise the ID tie breaker.
    published_at: new Date('2026-12-09T00:00:00Z'),
    read_at: index < 4 ? new Date('2026-12-09T01:00:00Z') : null,
  }));
  const matches = (row, where) => row.club_id === where.club_id
    && (where.id === undefined || row.id === where.id)
    && (where.read_at === undefined || (where.read_at === null ? row.read_at === null : row.read_at !== null))
    && (!where.news_type || row.news_type === where.news_type)
    && (!where.OR || where.OR.some(branch => Object.entries(branch).every(([key, value]) => row[key].includes(value.contains))));
  const db = {
    clubs: { findUnique: async ({ where }) => where.id === 1n ? { owner_user_id: 100n } : null },
    club_news: {
      count: async ({ where }) => rows.filter(row => matches(row, where)).length,
      findMany: async ({ where, skip, take, orderBy }) => {
        assert.deepEqual(orderBy, [{ published_at: 'desc' }, { id: 'desc' }]);
        assert.ok(Number.isInteger(skip) && Number.isInteger(take));
        return rows.filter(row => matches(row, where)).sort((a, b) => Number(b.id - a.id)).slice(skip, skip + take);
      },
      findFirst: async ({ where }) => rows.find(row => matches(row, where)) ?? null,
      updateMany: async ({ where, data }) => {
        const affected = rows.filter(row => matches(row, where));
        for (const row of affected) Object.assign(row, data);
        return { count: affected.length };
      },
    },
  };
  return { service: new ClubsService(db), rows };
}

test('pagination reaches notifications beyond the first 15 and counts unread across all pages', async () => {
  const { service } = fixture();
  const first = await service.getClubNews(1n, 1, 15);
  const second = await service.getClubNews(1n, 2, 15);
  const third = await service.getClubNews(1n, 3, 15);
  assert.equal(first.total, 35);
  assert.equal(first.unreadTotal, 31);
  assert.equal(first.totalPages, 3);
  assert.equal(third.items.length, 5);
  assert.equal(new Set([...first.items, ...second.items, ...third.items].map(row => row.id)).size, 35);
  assert.equal(third.items.at(-1).id, '1');
  assert.equal(third.items.at(-1).is_read, true);
});

test('read/unread filters compose with search and category; unread count remains global', async () => {
  const { service } = fixture();
  const read = await service.getClubNews(1n, 1, 15, undefined, undefined, 'read');
  assert.equal(read.total, 4);
  assert.ok(read.items.every(row => row.is_read));
  const unread = await service.getClubNews(1n, 1, 15, 'TRANSFER', 'News 1', 'unread');
  assert.equal(unread.unreadTotal, 31);
  assert.deepEqual(unread.items.map(row => row.id), ['18', '16', '14', '12', '10']);
  assert.ok(unread.items.every(row => !row.is_read));
});

test('out-of-range pages clamp to the last page; invalid numeric pagination is normalized', async () => {
  const { service } = fixture();
  assert.equal((await service.getClubNews(1n, 999, 15)).page, 3);
  const normalized = await service.getClubNews(1n, Infinity, NaN);
  assert.equal(normalized.page, 1);
  assert.equal(normalized.limit, 20);
  assert.equal((await service.getClubNews(1n, 1.9, 15.9)).limit, 15);
  assert.equal((await service.getClubNews(1n, -10, 999)).limit, 100);
  const empty = await service.getClubNews(99n, 99, 15);
  assert.equal(empty.page, 1);
  assert.equal(empty.totalPages, 0);
  assert.deepEqual(empty.items, []);
  await assert.rejects(service.getClubNews(1n, 1, 15, undefined, undefined, 'invalid'), error => error.getStatus() === 400);
});

test('reading persists, changes filters and decreases the unread count only once', async () => {
  const { service, rows } = fixture();
  const first = await service.markClubNewsRead(100n, 1n, 35n);
  assert.equal(first.unreadTotal, 30);
  assert.equal(first.is_read, true);
  assert.ok(first.read_at instanceof Date);
  const second = await service.markClubNewsRead(100n, 1n, 35n);
  assert.equal(second.unreadTotal, 30);
  assert.equal(second.read_at, first.read_at);
  const read = await service.getClubNews(1n, 1, 15, undefined, undefined, 'read');
  assert.equal(read.total, 5);
  assert.equal(read.items[0].id, '35');
  assert.equal(rows[35].read_at, null, 'other club remains unread');
});

test('only the owning manager can mark news belonging to that club', async () => {
  const { service, rows } = fixture();
  await assert.rejects(service.markClubNewsRead(200n, 1n, 35n), error => error.getStatus() === 403);
  await assert.rejects(service.markClubNewsRead(100n, 1n, 36n), error => error.getStatus() === 404);
  await assert.rejects(service.markClubNewsRead(100n, 99n, 35n), error => error.getStatus() === 404);
  assert.equal(rows[34].read_at, null);
  assert.equal(rows[35].read_at, null);
});

test('markAllClubNewsRead marks every unread item for the club, preserves existing read_at, and leaves other clubs untouched', async () => {
  const { service, rows } = fixture();
  const originalReadAt = rows[0].read_at;
  const first = await service.markAllClubNewsRead(100n, 1n);
  assert.equal(first.markedCount, 31);
  assert.equal(first.unreadTotal, 0);
  assert.ok(first.read_at instanceof Date);
  assert.equal(rows[0].read_at, originalReadAt, 'already-read item preserves its original read timestamp');
  assert.ok(rows.slice(0, 35).every(row => row.read_at instanceof Date));
  assert.equal(rows[35].read_at, null, 'other club remains unread');

  const second = await service.markAllClubNewsRead(100n, 1n);
  assert.equal(second.markedCount, 0);
  assert.equal(second.unreadTotal, 0);
  assert.equal(rows[34].read_at, first.read_at, 'second call does not overwrite read_at');

  const unreadList = await service.getClubNews(1n, 1, 15, undefined, undefined, 'unread');
  assert.equal(unreadList.total, 0);
  assert.equal(unreadList.unreadTotal, 0);
});

test('only the owning manager can mark all news read for an existing club', async () => {
  const { service, rows } = fixture();
  await assert.rejects(service.markAllClubNewsRead(200n, 1n), error => error.getStatus() === 403);
  await assert.rejects(service.markAllClubNewsRead(100n, 99n), error => error.getStatus() === 404);
  assert.equal(rows[34].read_at, null);
});
