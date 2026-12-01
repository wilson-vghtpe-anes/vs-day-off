// 本機測試用的靜態伺服器：node tests/serve.mjs → http://localhost:8765/tests/ui-test.html
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8', '.wasm': 'application/wasm', '.data': 'application/octet-stream', '.json': 'application/json' };
const port = +(process.env.PORT || 8765);

createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([\\/])+/, '');
  if (path.startsWith('..')) { res.writeHead(403); return res.end(); }
  const file = path === '' || path === '.' || path.endsWith('\\') || path.endsWith('/') ? join(path, 'index.html') : path;
  try {
    const body = await readFile(join(root, file));
    res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}/tests/ui-test.html`));
