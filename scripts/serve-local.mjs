#!/usr/bin/env node
/**
 * Zero-dependency local HTTP server for QuoteLens (127.0.0.1 only).
 * Serves public/ at / and src/ at /src/ to mirror AWS Amplify Hosting dist/ layout.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(rootDir, 'public');
const srcDir = path.join(rootDir, 'src');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export function createStaticServer(options = {}) {
  const distDir = options.distDir ? path.resolve(options.distDir) : null;
  const mountPrefix = options.mountPrefix || '/';
  const cspHeader = options.cspHeader || '';

  return http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let cleanPath;
    try {
      cleanPath = decodeURIComponent(reqUrl.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    let filePath = null;
    if (distDir) {
      if (!cleanPath.startsWith(mountPrefix)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const relRaw = cleanPath.slice(mountPrefix.length).replace(/^\/+/, '');
      const rel = relRaw === '' || relRaw.endsWith('/') ? `${relRaw}index.html` : relRaw;
      const candidate = path.resolve(distDir, rel);
      if (candidate === distDir || candidate.startsWith(distDir + path.sep)) {
        filePath = candidate;
      }
    } else if (cleanPath === '/' || cleanPath === '/index.html') {
      filePath = path.join(publicDir, 'index.html');
    } else if (cleanPath.startsWith('/src/')) {
      const candidate = path.resolve(srcDir, cleanPath.slice('/src/'.length));
      if (candidate.startsWith(srcDir + path.sep)) {
        filePath = candidate;
      }
    } else if (cleanPath === '/amplify_outputs.json') {
      const rootOutputs = path.join(rootDir, 'amplify_outputs.json');
      filePath = fs.existsSync(rootOutputs)
        ? rootOutputs
        : path.join(publicDir, 'amplify_outputs.json');
    } else {
      const candidate = path.resolve(publicDir, cleanPath.replace(/^\/+/, ''));
      if (candidate.startsWith(publicDir + path.sep)) {
        filePath = candidate;
      }
    }

    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    };
    if (cspHeader) {
      headers['Content-Security-Policy'] = cspHeader;
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4173);
  const server = createStaticServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`QuoteLens local preview running at http://127.0.0.1:${port}/`);
  });
}
