#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
const port = Number(process.env.RADAR3D_PORT || 4173);
const mime = {
    '.css': 'text/css; charset=utf-8',
    '.f32': 'application/octet-stream',
    '.gz': 'application/gzip',
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webp': 'image/webp',
};

createServer(async (request, response) => {
    try {
        const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
        const requested = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
        const resolved = path.resolve(root, `.${requested}`);
        if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
            response.writeHead(403).end('Forbidden');
            return;
        }
        const info = await stat(resolved);
        const file = info.isDirectory() ? path.join(resolved, 'index.html') : resolved;
        const body = await readFile(file);
        response.writeHead(200, {
            'Cache-Control': 'no-store',
            'Content-Length': body.byteLength,
            'Content-Type': mime[path.extname(file)] || 'application/octet-stream',
            // Cross-origin isolation enables SharedArrayBuffer, which the
            // analysis worker uses for mid-trace cancellation. Provider fetches
            // still work: they are CORS-mode requests, not embedded resources.
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Embedder-Policy': 'require-corp',
        });
        response.end(body);
    } catch {
        response.writeHead(404).end('Not found');
    }
}).listen(port, '127.0.0.1', () => {
    console.log(`Radar3D preview: http://127.0.0.1:${port}/`);
});

