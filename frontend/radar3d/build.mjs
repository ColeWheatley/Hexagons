#!/usr/bin/env node
import * as esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, 'dist');

await fs.rm(dist, { recursive: true, force: true });
await fs.mkdir(dist, { recursive: true });

const wasm = await fs.readFile(path.join(root, 'analysis/wasm/viewshed.wasm'));
await esbuild.build({
    entryPoints: {
        main: path.join(root, 'main.js'),
        'analysis/worker': path.join(root, 'analysis/worker.js'),
    },
    bundle: true,
    outdir: dist,
    format: 'esm',
    platform: 'browser',
    target: ['es2020'],
    minify: true,
    legalComments: 'none',
    define: { RADAR_VIEWSHED_WASM: JSON.stringify(wasm.toString('base64')) },
});

const sourceHtml = await fs.readFile(path.join(root, 'index.html'), 'utf8');
const stylesheet = await fs.readFile(path.join(root, 'style.css'));
const bundle = await fs.readFile(path.join(dist, 'main.js'));
// Version the URLs so a cached earlier bundle cannot run against a new page.
const worker = await fs.readFile(path.join(dist, 'analysis/worker.js'));
const version = createHash('sha256').update(bundle).update(stylesheet).update(worker).digest('hex').slice(0, 12);
const html = sourceHtml
    .replace(/\s*<script type="importmap">[\s\S]*?<\/script>\s*/, '\n')
    .replace('href="style.css"', `href="style.css?v=${version}"`)
    .replace('src="main.js"', `src="main.js?v=${version}"`);
await fs.writeFile(path.join(dist, 'index.html'), html);
await fs.writeFile(path.join(dist, 'style.css'), stylesheet);
await fs.cp(path.join(root, 'data'), path.join(dist, 'data'), { recursive: true });

for (const output of ['main.js', 'analysis/worker.js']) {
    const syntax = spawnSync(process.execPath, ['--check', path.join(dist, output)], {
        encoding: 'utf8',
    });
    if (syntax.status !== 0) throw new Error(syntax.stderr || syntax.stdout || `${output} did not parse`);
}

console.log('Radar3D shell built in frontend/radar3d/dist');
