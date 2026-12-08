'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createApp, loadConfig } = require('../src/server');
const { localSentiment } = require('../src/sentiment');

let base, server, token;
const bytes = Buffer.from('0123456789abcdefghij');

test.before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipstream-'));
  ({ server } = createApp(loadConfig({ DATA_DIR: dataDir, TOKEN_SECRET: 'test-secret', MAX_UPLOAD_MB: '1' })));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const call = (p, opts = {}) => fetch(base + p, opts);
const authed = (extra = {}) => ({ Authorization: 'Bearer ' + token, ...extra });

test('health endpoint', async () => {
  const r = await call('/health');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).status, 'ok');
});

test('register validates input and rejects duplicates', async () => {
  const post = (b) => call('/api/register', { method: 'POST', body: JSON.stringify(b) });
  assert.equal((await post({ username: 'a', password: 'secret1' })).status, 400);
  assert.equal((await post({ username: 'alice', password: '123' })).status, 400);
  const ok = await post({ username: 'alice', password: 'secret1' });
  assert.equal(ok.status, 201);
  token = (await ok.json()).token;
  assert.equal((await post({ username: 'alice', password: 'secret1' })).status, 409);
});

test('login succeeds with correct and fails with wrong password', async () => {
  const login = (password) => call('/api/login', { method: 'POST', body: JSON.stringify({ username: 'alice', password }) });
  assert.equal((await login('secret1')).status, 200);
  assert.equal((await login('nope-nope')).status, 401);
});

test('upload requires auth, valid type and title', async () => {
  assert.equal((await call('/api/videos?title=x', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: bytes })).status, 401);
  assert.equal((await call('/api/videos?title=x', { method: 'POST', headers: authed({ 'Content-Type': 'text/plain' }), body: bytes })).status, 415);
  assert.equal((await call('/api/videos', { method: 'POST', headers: authed({ 'Content-Type': 'video/mp4' }), body: bytes })).status, 400);
});

let videoId;
test('upload, list and full stream', async () => {
  const up = await call('/api/videos?title=First&caption=hello', { method: 'POST', headers: authed({ 'Content-Type': 'video/mp4' }), body: bytes });
  assert.equal(up.status, 201);
  videoId = (await up.json()).id;
  const list = await (await call('/api/videos')).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'First');
  const s = await call(`/api/videos/${videoId}/stream`);
  assert.equal(s.status, 200);
  assert.deepEqual(Buffer.from(await s.arrayBuffer()), bytes);
});

test('stream supports HTTP range requests', async () => {
  const r = await call(`/api/videos/${videoId}/stream`, { headers: { Range: 'bytes=5-9' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), 'bytes 5-9/20');
  assert.equal(Buffer.from(await r.arrayBuffer()).toString(), '56789');
  assert.equal((await call(`/api/videos/${videoId}/stream`, { headers: { Range: 'bytes=500-600' } })).status, 416);
});

test('oversized upload is rejected', async () => {
  const r = await call('/api/videos?title=big', { method: 'POST', headers: authed({ 'Content-Type': 'video/mp4' }), body: Buffer.alloc(1024 * 1024 + 10) }).catch(() => ({ status: 413 }));
  assert.equal(r.status, 413);
});

test('likes increment and require auth', async () => {
  assert.equal((await call(`/api/videos/${videoId}/like`, { method: 'POST' })).status, 401);
  await call(`/api/videos/${videoId}/like`, { method: 'POST', headers: authed() });
  const r = await call(`/api/videos/${videoId}/like`, { method: 'POST', headers: authed() });
  assert.equal((await r.json()).likes, 2);
});

test('comments carry sentiment and bump the counter', async () => {
  const post = (text) => call(`/api/videos/${videoId}/comments`, { method: 'POST', headers: authed(), body: JSON.stringify({ text }) });
  const good = await (await post('I love this, amazing!')).json();
  const bad = await (await post('This is terrible and boring')).json();
  assert.equal(good.sentiment.label, 'positive');
  assert.equal(bad.sentiment.label, 'negative');
  const list = await (await call(`/api/videos/${videoId}/comments`)).json();
  assert.equal(list.length, 2);
  assert.equal((await (await call('/api/videos')).json())[0].commentCount, 2);
});

test('metrics endpoint reports activity', async () => {
  const m = await (await call('/api/metrics')).json();
  assert.ok(m.requests > 5);
  assert.equal(m.uploads, 1);
});

test('local sentiment fallback', () => {
  assert.equal(localSentiment('just a video').label, 'neutral');
});

test('tampered token is rejected', async () => {
  const r = await call(`/api/videos/${videoId}/like`, { method: 'POST', headers: { Authorization: 'Bearer ' + token.slice(0, -2) + 'xx' } });
  assert.equal(r.status, 401);
});
