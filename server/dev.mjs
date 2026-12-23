/**
 * Local dev server: the static site plus the real /api/lobby handler.
 *
 * Vercel serves the repo root and runs api/lobby.js as a function; this does
 * the same thing in one process so you can play the game locally without a
 * deploy. The lobby store is in memory here (fine for one process, useless
 * across serverless invocations, which is why the deploy needs Upstash).
 *
 *   npm run dev            -> http://localhost:8080
 *   npm run dev -- 3000    -> another port
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import handler from '../api/lobby.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.argv[2] || process.env.PORT || 8080);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.md': 'text/markdown; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

/** Give api/lobby.js the same shape Vercel gives it. */
async function runApi(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw) {
    try {
      req.body = JSON.parse(raw);
    } catch (_) {
      return sendJson(res, 400, { error: 'the request body is not JSON' });
    }
  }
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => sendJson(res, res.statusCode || 200, body);
  try {
    await handler(req, res);
  } catch (error) {
    sendJson(res, 500, { error: error.message });
  }
}

async function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const target = normalize(join(ROOT, relative));
  if (!target.startsWith(ROOT + sep) && target !== ROOT) {
    res.writeHead(403).end('no');
    return;
  }
  try {
    const info = await stat(target);
    if (info.isDirectory()) throw new Error('directory');
    const body = await readFile(target);
    res.writeHead(200, {
      'content-type': TYPES[extname(target)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'content-length': body.length,
    });
    res.end(body);
  } catch (_) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/api/lobby') return runApi(req, res);
  return serveStatic(req, res, url.pathname);
});

server.listen(PORT, () => {
  console.log(`Code Battle on http://localhost:${PORT}`);
  console.log('lobby store: in memory (this process only)');
});
