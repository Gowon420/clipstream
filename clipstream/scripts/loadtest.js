'use strict';
// Dependency-free load test for the "profile performance" and "evaluate scaling" tasks.
// Usage: node scripts/loadtest.js https://<your-app>.azurewebsites.net [concurrency] [seconds] [path]
const [, , target = 'http://localhost:3000', conc = '20', secs = '15', route = '/api/videos'] = process.argv;
const concurrency = Number(conc), durationMs = Number(secs) * 1000;
const lat = []; let errors = 0; const instances = new Set();

async function worker(end) {
  while (Date.now() < end) {
    const t0 = performance.now();
    try {
      const r = await fetch(target + route);
      await r.arrayBuffer();
      if (!r.ok) errors++;
      lat.push(performance.now() - t0);
    } catch { errors++; }
  }
}

(async () => {
  // Sample /health to show requests landing on different instances once scaled out.
  const sampler = setInterval(async () => {
    try { instances.add((await (await fetch(target + '/health')).json()).instance); } catch {}
  }, 250);
  const end = Date.now() + durationMs;
  await Promise.all(Array.from({ length: concurrency }, () => worker(end)));
  clearInterval(sampler);
  lat.sort((a, b) => a - b);
  const pct = (p) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))]?.toFixed(1);
  console.log(JSON.stringify({
    target: target + route, concurrency, seconds: Number(secs), requests: lat.length, errors,
    rps: +(lat.length / Number(secs)).toFixed(1), p50ms: pct(0.5), p95ms: pct(0.95), p99ms: pct(0.99),
    distinctInstancesSeen: instances.size,
  }, null, 2));
})();
