import { createServer as createHttpServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { listRuns, loadRun, ID_RE } from './store.js';
import { diffRuns } from './diff.js';

const viewerHtml = () => readFileSync(new URL('../viewer/index.html', import.meta.url), 'utf8');

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, {
    'content-type': `${type}; charset=utf-8`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

// Only answer requests addressed to loopback names: blocks DNS-rebinding from web pages.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export function createServer({ dir }) {
  return createHttpServer((req, res) => {
    if (!LOCAL_HOST.test(req.headers.host || '')) return send(res, 403, { error: 'bad host' });
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/') return send(res, 200, viewerHtml(), 'text/html');
      if (url.pathname === '/api/info') return send(res, 200, { dir });
      if (url.pathname === '/api/runs') return send(res, 200, listRuns(dir));
      const m = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (m) {
        if (!ID_RE.test(m[1])) return send(res, 400, { error: 'bad id' });
        const run = loadRun(dir, m[1]);
        return run ? send(res, 200, run) : send(res, 404, { error: 'not found' });
      }
      if (url.pathname === '/api/diff') {
        const [ia, ib] = [url.searchParams.get('a') || '', url.searchParams.get('b') || ''];
        if (!ID_RE.test(ia) || !ID_RE.test(ib)) return send(res, 400, { error: 'bad id' });
        const [a, b] = [loadRun(dir, ia), loadRun(dir, ib)];
        return a && b ? send(res, 200, diffRuns(a, b)) : send(res, 404, { error: 'not found' });
      }
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      return send(res, 500, { error: String(err?.message || err) });
    }
  });
}
