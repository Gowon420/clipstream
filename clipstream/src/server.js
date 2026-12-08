'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { hashPassword, verifyPassword, signToken, verifyToken } = require('./auth');
const { analyse } = require('./sentiment');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const ALLOWED_VIDEO = ['video/mp4', 'video/webm', 'video/quicktime'];

function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    secret: env.TOKEN_SECRET || 'dev-only-secret-change-me',
    dataDir: env.DATA_DIR || path.join(process.cwd(), 'data'),
    maxUploadBytes: Number(env.MAX_UPLOAD_MB || 50) * 1024 * 1024,
    storageConnection: env.AZURE_STORAGE_CONNECTION_STRING,
    blobContainer: env.BLOB_CONTAINER || 'videos',
    cosmosConnection: env.COSMOS_CONNECTION_STRING,
    cosmosDb: env.COSMOS_DB || 'clipstream',
    languageEndpoint: env.AZURE_LANGUAGE_ENDPOINT,
    languageKey: env.AZURE_LANGUAGE_KEY,
  };
}

function makeStore(cfg) {
  if (cfg.storageConnection && cfg.cosmosConnection) return require('./store-azure')(cfg);
  return require('./store-local')(cfg.dataDir);
}

function createApp(cfg = loadConfig(), store = makeStore(cfg)) {
  const metrics = { started: Date.now(), requests: 0, errors: 0, uploads: 0, totalMs: 0 };
  const publicDir = path.join(__dirname, '..', 'public');

  const json = (res, code, body) => {
    const data = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
  };

  const readBody = (req, limit) => new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

  const readJson = async (req) => {
    const buf = await readBody(req, 64 * 1024);
    try { return JSON.parse(buf.toString() || '{}'); }
    catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
  };

  const authUser = (req) => {
    const h = req.headers.authorization || '';
    return verifyToken(h.startsWith('Bearer ') ? h.slice(7) : '', cfg.secret);
  };
  const requireUser = (req) => {
    const u = authUser(req);
    if (!u) throw Object.assign(new Error('Authentication required'), { status: 401 });
    return u;
  };

  const cleanVideo = (v) => ({ id: v.id, title: v.title, caption: v.caption, owner: v.owner, likes: v.likes, commentCount: v.commentCount, createdAt: v.createdAt, contentType: v.contentType });

  async function route(req, res, url) {
    const { pathname } = url;
    const m = req.method;

    if (m === 'GET' && pathname === '/health') {
      await store.ping();
      return json(res, 200, { status: 'ok', store: store.kind, instance: process.env.HOSTNAME || process.pid });
    }
    if (m === 'GET' && pathname === '/api/metrics') {
      return json(res, 200, {
        uptimeSeconds: Math.round((Date.now() - metrics.started) / 1000), requests: metrics.requests, errors: metrics.errors,
        uploads: metrics.uploads, avgLatencyMs: metrics.requests ? +(metrics.totalMs / metrics.requests).toFixed(2) : 0,
        memoryMB: Math.round(process.memoryUsage().rss / 1048576), store: store.kind, instance: process.env.HOSTNAME || process.pid,
      });
    }

    if (m === 'POST' && pathname === '/api/register') {
      const { username, password } = await readJson(req);
      if (!/^[a-zA-Z0-9_]{3,20}$/.test(username || '')) return json(res, 400, { error: 'Username must be 3-20 letters, numbers or underscores' });
      if (!password || password.length < 6) return json(res, 400, { error: 'Password must be at least 6 characters' });
      if (await store.getUser(username)) return json(res, 409, { error: 'Username taken' });
      await store.createUser({ id: username, username, passwordHash: hashPassword(password), createdAt: new Date().toISOString() });
      return json(res, 201, { token: signToken(username, cfg.secret), username });
    }
    if (m === 'POST' && pathname === '/api/login') {
      const { username, password } = await readJson(req);
      const u = username && await store.getUser(username);
      if (!u || !verifyPassword(password || '', u.passwordHash)) return json(res, 401, { error: 'Invalid credentials' });
      return json(res, 200, { token: signToken(username, cfg.secret), username });
    }

    if (m === 'GET' && pathname === '/api/videos') {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 20, 50);
      return json(res, 200, (await store.listVideos(limit)).map(cleanVideo));
    }

    // Upload: raw video bytes in the body, metadata in the query string (avoids multipart parsing).
    if (m === 'POST' && pathname === '/api/videos') {
      const owner = requireUser(req);
      const contentType = (req.headers['content-type'] || '').split(';')[0];
      if (!ALLOWED_VIDEO.includes(contentType)) return json(res, 415, { error: 'Only mp4, webm or mov video is allowed' });
      const title = (url.searchParams.get('title') || '').trim().slice(0, 80);
      if (!title) return json(res, 400, { error: 'Title is required' });
      const buffer = await readBody(req, cfg.maxUploadBytes);
      if (!buffer.length) return json(res, 400, { error: 'Empty upload' });
      const id = crypto.randomUUID();
      await store.saveBlob(id, buffer, contentType);
      const video = {
        id, title, caption: (url.searchParams.get('caption') || '').trim().slice(0, 280), owner, contentType,
        size: buffer.length, likes: 0, commentCount: 0, createdAt: new Date().toISOString(),
      };
      await store.addVideo(video);
      metrics.uploads++;
      return json(res, 201, cleanVideo(video));
    }

    let mm;
    if (m === 'GET' && (mm = pathname.match(/^\/api\/videos\/([\w-]+)\/stream$/))) {
      const v = await store.getVideo(mm[1]);
      if (!v) return json(res, 404, { error: 'Not found' });
      // HTTP range support so browsers can seek/stream without downloading the whole file.
      let start = 0, end = v.size - 1, status = 200;
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (range && (range[1] || range[2])) {
        if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(Number(range[2]), v.size - 1); }
        else { start = Math.max(v.size - Number(range[2]), 0); }
        if (start > end || start >= v.size) { res.writeHead(416, { 'Content-Range': `bytes */${v.size}` }); return res.end(); }
        status = 206;
      }
      const headers = { 'Content-Type': v.contentType, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'public, max-age=86400' };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${v.size}`;
      res.writeHead(status, headers);
      const stream = await store.openBlob(v.id, start, end);
      stream.on('error', () => res.destroy());
      return stream.pipe(res);
    }

    if (m === 'POST' && (mm = pathname.match(/^\/api\/videos\/([\w-]+)\/like$/))) {
      requireUser(req);
      const v = await store.likeVideo(mm[1]);
      return v ? json(res, 200, { likes: v.likes }) : json(res, 404, { error: 'Not found' });
    }

    if (m === 'GET' && (mm = pathname.match(/^\/api\/videos\/([\w-]+)\/comments$/))) {
      return json(res, 200, await store.listComments(mm[1]));
    }
    if (m === 'POST' && (mm = pathname.match(/^\/api\/videos\/([\w-]+)\/comments$/))) {
      const user = requireUser(req);
      const { text } = await readJson(req);
      if (!text || !text.trim()) return json(res, 400, { error: 'Comment text required' });
      if (!(await store.getVideo(mm[1]))) return json(res, 404, { error: 'Not found' });
      const sentiment = await analyse(text.trim().slice(0, 500), cfg);
      const comment = { id: crypto.randomUUID(), videoId: mm[1], user, text: text.trim().slice(0, 500), sentiment, createdAt: new Date().toISOString() };
      await store.addComment(comment);
      await store.countComment(mm[1]);
      return json(res, 201, comment);
    }

    // Static frontend
    if (m === 'GET') {
      const file = path.normalize(path.join(publicDir, pathname === '/' ? 'index.html' : pathname));
      if (file.startsWith(publicDir) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
        return fs.createReadStream(file).pipe(res);
      }
    }
    return json(res, 404, { error: 'Not found' });
  }

  const server = http.createServer(async (req, res) => {
    const t0 = process.hrtime.bigint();
    res.on('finish', () => { metrics.requests++; metrics.totalMs += Number(process.hrtime.bigint() - t0) / 1e6; });
    try {
      await route(req, res, new URL(req.url, 'http://x'));
    } catch (e) {
      metrics.errors++;
      if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'Internal error' });
      if (!e.status) console.error(e);
    }
  });
  return { server, store, cfg };
}

if (require.main === module) {
  const { server, cfg, store } = createApp();
  server.listen(cfg.port, () => console.log(`ClipStream on :${cfg.port} (store: ${store.kind})`));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}

module.exports = { createApp, loadConfig };
