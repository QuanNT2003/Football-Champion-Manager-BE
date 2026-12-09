const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { JwtService } = require('@nestjs/jwt');
const bcrypt = require('bcrypt');
const { validate } = require('class-validator');
const { GoogleAuthService, GoogleTokenVerifier } = require('../dist/modules/auth/google-auth.service');
const { AuthService } = require('../dist/modules/auth/auth.service');
const { JwtStrategy } = require('../dist/modules/auth/jwt.strategy');
const { GoogleLoginDto } = require('../dist/modules/auth/dto/auth.dto');
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const audience = 'football-test.apps.googleusercontent.com';
const passwordHash = bcrypt.hashSync('game-password', 4);
const errorCode = code => error => error.getResponse().code === code;

function fixture(initial = []) {
  const rows = structuredClone(initial);
  const jwt = new JwtService({ secret: 'test-secret-google-nonce-and-game-session', signOptions: { expiresIn: '1h' } });
  const config = { get: key => key === 'GOOGLE_CLIENT_ID' ? audience : 'test-secret-google-nonce-and-game-session' };
  const prisma = {
    users: {
      findUnique: async ({ where }) => structuredClone(rows.find(row => Object.entries(where).every(([key, value]) => row[key] === value)) || null),
      findFirst: async ({ where }) => structuredClone(rows.find(row => where.OR.some(query => Object.entries(query).every(([key, value]) => row[key] === value))) || null),
      create: async ({ data }) => {
        if (rows.some(row => row.username === data.username || row.email === data.email || (data.google_sub && row.google_sub === data.google_sub))) throw { code: 'P2002' };
        const row = { id: BigInt(rows.length + 1), ...data }; rows.push(row); return structuredClone(row);
      },
      update: async ({ where, data }) => { const row = rows.find(row => row.id === where.id); Object.assign(row, data); return structuredClone(row); },
      updateMany: async ({ where, data }) => {
        const row = rows.find(row => Object.entries(where).every(([key, value]) => row[key] === value));
        if (!row) return { count: 0 };
        if (rows.some(other => other.id !== row.id && other.google_sub === data.google_sub)) throw { code: 'P2002' };
        Object.assign(row, data); return { count: 1 };
      },
    },
    clubs: { findFirst: async ({ where }) => initial.some(user => user.id === where.owner_user_id) ? { id: 20n, name: 'My Club', logo_url: '/logo.svg' } : null },
  };
  const auth = new AuthService(prisma, jwt);
  const verifier = new GoogleTokenVerifier();
  // Use the production Google verifier with a local RSA public key; no network or bypass of claim validation.
  verifier.client.getFederatedSignonCertsAsync = async () => ({ certs: { test: keys.publicKey.export({ type: 'spki', format: 'pem' }) } });
  const service = new GoogleAuthService(prisma, auth, config, jwt, verifier);
  function credential(overrides = {}, nonce = service.getConfig().nonce) {
    const now = Math.floor(Date.now() / 1000);
    const payload = { iss: 'https://accounts.google.com', aud: audience, sub: 'google-unique-subject', iat: now, exp: now + 3600,
      email: 'coach@gmail.com', email_verified: true, name: 'Nguyễn Văn A', picture: 'https://lh3.googleusercontent.com/photo', nonce, ...overrides };
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${body}`), keys.privateKey).toString('base64url');
    return { credential: `${header}.${body}.${signature}`, nonce };
  }
  return { service, auth, jwt, rows, config, prisma, credential };
}
const localUser = () => ({ id: 1n, username: 'original_coach', email: 'coach@gmail.com', password_hash: passwordHash, google_sub: null, status: 'ACTIVE', avatar_url: null, display_name: null });

test('new Google users persist verified profile and stable subject, with no password; sessions reuse normal club onboarding', async () => {
  const f = fixture();
  const result = await f.service.login(f.credential());
  assert.equal(f.rows.length, 1);
  assert.equal(f.rows[0].google_sub, 'google-unique-subject');
  assert.equal(f.rows[0].password_hash, null);
  assert.equal(f.rows[0].display_name, 'Nguyễn Văn A');
  assert.match(f.rows[0].username, /^Nguyen_Van_A_[0-9a-f]{12}$/);
  assert.equal(result.user.avatar_url, 'https://lh3.googleusercontent.com/photo');
  assert.equal(result.user.club, null);
  assert.equal(f.jwt.verify(result.accessToken).sub, '1');
  for (const field of ['password_hash', 'google_sub', 'nonce', 'credential']) assert.equal(result.user[field], undefined);
  await assert.rejects(f.auth.login({ usernameOrEmail: 'coach@gmail.com', password: 'anything' }), /không chính xác/);
});

test('returning subject retains the same account and club even if Google changes its email', async () => {
  const user = localUser(); user.google_sub = 'google-unique-subject';
  const f = fixture([user]);
  await f.service.login(f.credential());
  const result = await f.service.login(f.credential({ email: 'changed@example.com', name: 'Changed Name' }));
  assert.equal(f.rows.length, 1);
  assert.equal(result.user.id, '1');
  assert.equal(result.user.email, 'coach@gmail.com');
  assert.equal(result.user.display_name, 'Changed Name');
  assert.equal(result.user.club.id, '20');
});

test('normal registration and password login remain available alongside Google sign-in', async () => {
  const f = fixture();
  const result = await f.auth.register({ username: 'local_coach', email: 'local@example.com', password: 'new-game-password' });
  assert.equal(result.user.username, 'local_coach');
  assert.notEqual(f.rows[0].password_hash, 'new-game-password');
  assert.ok(await bcrypt.compare('new-game-password', f.rows[0].password_hash));
  const login = await f.auth.login({ usernameOrEmail: 'local@example.com', password: 'new-game-password' });
  assert.equal(login.user.id, result.user.id);
  assert.equal(login.user.club, null);
  await assert.rejects(f.auth.login({ usernameOrEmail: 'local_coach', password: 'wrong' }), /không chính xác/);
  const strategy = new JwtStrategy(f.config, f.prisma);
  assert.equal((await strategy.validate(f.jwt.verify(login.accessToken))).id, result.user.id);
});

test('email equality cannot link a local account without verifying its existing game password', async () => {
  const f = fixture([localUser()]);
  const dto = f.credential();
  await assert.rejects(f.service.login(dto), errorCode('GOOGLE_ACCOUNT_LINK_REQUIRED'));
  await assert.rejects(f.service.login({ ...dto, localPassword: 'wrong' }), errorCode('GOOGLE_LINK_PASSWORD_INVALID'));
  assert.equal(f.rows[0].google_sub, null);
  const result = await f.service.login({ ...dto, localPassword: 'game-password' });
  assert.equal(result.user.id, '1');
  assert.equal(f.rows[0].password_hash, passwordHash);
  assert.equal(f.rows.length, 1);
  assert.equal((await f.auth.login({ usernameOrEmail: 'original_coach', password: 'game-password' })).user.id, '1');
  assert.equal((await f.service.login(dto)).user.id, '1');
});

test('non-Gmail addresses also require local password proof; another linked Google subject is rejected', async () => {
  const user = localUser(); user.email = 'coach@example.com';
  const f = fixture([user]);
  await assert.rejects(f.service.login(f.credential({ email: user.email })), errorCode('GOOGLE_ACCOUNT_LINK_REQUIRED'));
  f.rows[0].google_sub = 'different-google-account';
  await assert.rejects(f.service.login({ ...f.credential({ email: user.email }), localPassword: 'game-password' }), errorCode('GOOGLE_ACCOUNT_CONFLICT'));
  assert.equal(f.rows[0].google_sub, 'different-google-account');
});

test('production verifier rejects tampered, expired, future, wrong-audience and wrong-issuer tokens before DB writes', async () => {
  for (const overrides of [
    { exp: Math.floor(Date.now() / 1000) - 1000 }, { iat: Math.floor(Date.now() / 1000) + 1000 },
    { aud: 'attacker-app.apps.googleusercontent.com' }, { iss: 'https://attacker.example' },
  ]) {
    const f = fixture();
    await assert.rejects(f.service.login(f.credential(overrides)), errorCode('GOOGLE_INVALID_CREDENTIAL'));
    assert.equal(f.rows.length, 0);
  }
  const f = fixture(); const dto = f.credential();
  const parts = dto.credential.split('.');
  parts[1] = Buffer.from(JSON.stringify({ email: 'forged@gmail.com' })).toString('base64url');
  await assert.rejects(f.service.login({ ...dto, credential: parts.join('.') }), errorCode('GOOGLE_INVALID_CREDENTIAL'));
  assert.equal(f.rows.length, 0);
});

test('nonce, signed challenge purpose/expiry, verified email and subject are mandatory', async () => {
  for (const overrides of [{ nonce: 'wrong' }, { email_verified: false }, { email_verified: 'true' }, { email: '' }, { sub: '' }]) {
    const f = fixture();
    await assert.rejects(f.service.login(f.credential(overrides)), errorCode('GOOGLE_INVALID_CREDENTIAL'));
    assert.equal(f.rows.length, 0);
  }
  const f = fixture();
  for (const nonce of ['unsigned', f.jwt.sign({ purpose: 'other' }), f.jwt.sign({ purpose: 'google-sign-in', challenge: 'old' }, { expiresIn: -10 })]) {
    await assert.rejects(f.service.login(f.credential({}, nonce)), errorCode('GOOGLE_INVALID_CREDENTIAL'));
  }
});

test('concurrent new Google sign-ups and links return one account without duplicates', async () => {
  const f = fixture(); const dto = f.credential();
  const results = await Promise.all(Array.from({ length: 6 }, () => f.service.login(dto)));
  assert.equal(f.rows.length, 1);
  assert.ok(results.every(result => result.user.id === '1'));
  const g = fixture([localUser()]); const link = { ...g.credential(), localPassword: 'game-password' };
  await Promise.all(Array.from({ length: 3 }, () => g.service.login(link)));
  assert.equal(g.rows.length, 1);
  assert.equal(g.rows[0].google_sub, 'google-unique-subject');
});

test('disabled local or Google accounts cannot receive sessions, link, or authenticate via JWT', async () => {
  const user = localUser(); user.status = 'BANNED';
  const f = fixture([user]);
  await assert.rejects(f.service.login({ ...f.credential(), localPassword: 'game-password' }), errorCode('AUTH_ACCOUNT_INACTIVE'));
  await assert.rejects(f.auth.login({ usernameOrEmail: user.username, password: 'game-password' }), /không hoạt động/);
  const strategy = new JwtStrategy(f.config, f.prisma);
  await assert.rejects(strategy.validate({ sub: '1' }), /không tồn tại/);
  await assert.rejects(strategy.validate(f.jwt.verify(f.service.getConfig().nonce)), /không hợp lệ/);
  assert.equal(f.rows[0].google_sub, null);
});

test('missing Google configuration fails explicitly and unsafe avatar URLs are not persisted', async () => {
  const f = fixture(); const dto = f.credential({ picture: 'javascript:alert(1)' });
  await f.service.login(dto); assert.equal(f.rows[0].avatar_url, null);
  f.config.get = () => '';
  assert.throws(() => f.service.getConfig(), errorCode('GOOGLE_NOT_CONFIGURED'));
  await assert.rejects(f.service.login(dto), errorCode('GOOGLE_NOT_CONFIGURED'));
});

test('Google DTO accepts only bounded credentials, nonce and optional local password', async () => {
  const valid = Object.assign(new GoogleLoginDto(), { credential: 'google-token', nonce: 'signed-nonce' });
  assert.equal((await validate(valid)).length, 0);
  for (const data of [{}, { credential: 1, nonce: 'nonce' }, { credential: 'x'.repeat(12001), nonce: 'nonce' }, { credential: 'token', nonce: '', localPassword: 123 }]) {
    assert.ok((await validate(Object.assign(new GoogleLoginDto(), data))).length > 0);
  }
});
