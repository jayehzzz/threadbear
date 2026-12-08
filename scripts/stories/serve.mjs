#!/usr/bin/env node
// Local static server for Threadbear's Cross-Platform State Matrix (.stories/).
// Binds to 127.0.0.1 only, zero external dependencies. Exposes live /freshness.json
// computed against the current git checkout.
//
// Usage:
//   node scripts/stories/serve.mjs [--dir .stories] [--port 4173]
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeFreshness, decodeRequestPath, loadManifest, resolveStoriesDir } from './lib.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync(path.resolve(here, '../..'));
const viewerSource = path.join(here, 'viewer.html');

let explicitDir = '';
let port = 4173;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dir') explicitDir = argv[++i] ?? '';
  else if (argv[i] === '--port') port = Number(argv[++i] ?? port);
  else if (argv[i] === '-h' || argv[i] === '--help') {
    console.log('Usage: node scripts/stories/serve.mjs [--dir .stories] [--port 4173]');
    process.exit(0);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

const resolved = resolveStoriesDir(repoRoot, explicitDir || undefined);
const resolvedRoot = path.resolve(resolved.dir);

const server = http.createServer((req, res) => {
  const pathname = decodeRequestPath(req.url);
  if (pathname === null) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    const htmlFile = fs.existsSync(viewerSource) ? viewerSource : path.join(resolvedRoot, 'index.html');
    if (!fs.existsSync(htmlFile)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Viewer not found.');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    fs.createReadStream(htmlFile).pipe(res);
    return;
  }

  if (pathname === '/freshness.json') {
    const manifest = loadManifest(resolvedRoot);
    const report = computeFreshness(repoRoot, manifest);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(report));
    return;
  }

  const target = path.resolve(resolvedRoot, `.${pathname}`);
  if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  });
  fs.createReadStream(target).pipe(res);
});

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const note = resolved.fromMainWorktree ? ' (main checkout)' : '';
  console.log(`Stories viewer: http://127.0.0.1:${actualPort}/ (serving ${resolvedRoot}${note})`);
});
