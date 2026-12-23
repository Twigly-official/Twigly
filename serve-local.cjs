'use strict';
// Local preview only: serves dist/ on 127.0.0.1. Usage: node serve-local.cjs [port]
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, 'dist');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.mp4': 'video/mp4', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8'
};

function handler(request, response) {
  const send = (status, headers, body) => { response.writeHead(status, { 'Cache-Control': 'no-store', ...headers }); response.end(body); };
  if (request.method !== 'GET' && request.method !== 'HEAD') return send(405, {}, '');
  let url, file;
  try { url = new URL(request.url, 'http://127.0.0.1'); file = path.join(ROOT, decodeURIComponent(url.pathname)); } catch { return send(400, {}, ''); }
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return send(403, {}, '');
  let stat = fs.statSync(file, { throwIfNoEntry: false });
  if (stat?.isDirectory()) {
    if (!url.pathname.endsWith('/')) return send(301, { Location: `${url.pathname.replace(/^\/+/, '/')}/${url.search}` }, '');
    file = path.join(file, 'index.html');
    stat = fs.statSync(file, { throwIfNoEntry: false });
  }
  if (!stat?.isFile()) return send(404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Not found');
  response.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': 'no-store' });
  if (request.method === 'HEAD') return response.end();
  fs.createReadStream(file).on('error', () => response.destroy()).pipe(response);
}

module.exports = { handler };
if (require.main === module) {
  const port = Number(process.argv[2] ?? 4173);
  http.createServer(handler).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/pricing/`));
}
