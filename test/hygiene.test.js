// Repository hygiene: things a reviewer should never find in a public repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, extname, sep } from 'node:path';
import { ROOT } from './helpers.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'out']);
const TEXT_EXT = new Set(['.js', '.mjs', '.json', '.jsonl', '.md', '.html', '.css', '.yml', '.yaml', '.txt', '']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const files = walk(ROOT);
const textFiles = files.filter((f) => TEXT_EXT.has(extname(f)) || ['.gitignore', '.gitattributes', 'LICENSE'].some((n) => f.endsWith(n)));
const read = (f) => readFileSync(f, 'utf8');
const rel = (f) => relative(ROOT, f).split(sep).join('/');

test('repository has the expected layout', () => {
  for (const f of ['README.md', 'LICENSE', '.gitignore', '.gitattributes', 'package.json', 'docs/index.html', 'docs/css/app.css', 'docs/js/app.js', 'docs/js/timeline.js', 'docs/js/schema.js', 'cli/agent-trace.mjs', '.github/workflows/ci.yml']) {
    assert.ok(existsSync(join(ROOT, f)), `missing ${f}`);
  }
});

test('no em dash anywhere', () => {
  const dash = String.fromCharCode(0x2014);
  for (const f of textFiles) assert.ok(!read(f).includes(dash), `em dash in ${rel(f)}`);
});

test('no absolute Windows paths', () => {
  const re = /\b[A-Za-z]:[\\/](Users|Program Files|Windows|ProgramData)\b/i;
  for (const f of textFiles) assert.ok(!re.test(read(f)), `absolute path in ${rel(f)}`);
});

test('no email addresses or personal names', () => {
  const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/;
  // names are stored encoded so this file does not contain them either
  const names = ['Y2hheXc=', 'XGJjaGFzZVxi'].map((b) => new RegExp(Buffer.from(b, 'base64').toString(), 'i'));
  for (const f of textFiles) {
    const text = read(f);
    assert.ok(!email.test(text), `email-like text in ${rel(f)}: ${text.match(email)?.[0]}`);
    for (const re of names) assert.ok(!re.test(text), `personal name in ${rel(f)}`);
  }
});

test('README links only to allowed hosts', () => {
  const md = read(join(ROOT, 'README.md'));
  const urls = md.match(/https?:\/\/[^\s)"'<>\]]+/g) ?? [];
  assert.ok(urls.length > 0);
  const allowed = ['https://github.com/chasebuilds/', 'https://chasebuilds.github.io/', 'https://img.shields.io/'];
  for (const u of urls) assert.ok(allowed.some((a) => u.startsWith(a)), `link not allowed: ${u}`);
});

test('package.json declares no dependencies and only node scripts', () => {
  const pkg = JSON.parse(read(join(ROOT, 'package.json')));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  for (const cmd of Object.values(pkg.scripts)) assert.match(cmd, /^node /);
  for (const cmd of Object.values(pkg.scripts)) {
    const script = cmd.split(' ').find((p) => /\.m?js$/.test(p));
    if (script) assert.ok(existsSync(join(ROOT, script)), `script missing: ${script}`);
  }
});

test('the app loads nothing from the network', () => {
  for (const f of files.filter((x) => rel(x).startsWith('docs/') && ['.html', '.js', '.css'].includes(extname(x)))) {
    const text = read(f);
    const hits = (text.match(/(src|href)=["']https?:\/\/[^"']+|import[^;]*https?:\/\/|url\(\s*["']?https?:|fetch\(\s*["'`]https?:/g) ?? []);
    assert.deepEqual(hits, [], `network load in ${rel(f)}`);
  }
});

test('the app says it runs locally and uploads nothing', () => {
  assert.match(read(join(ROOT, 'docs/index.html')), /nothing is uploaded/i);
});

test('every local file index.html references exists', () => {
  const html = read(join(ROOT, 'docs/index.html'));
  const refs = [...html.matchAll(/(?:src|href)="([^"#:]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 2);
  for (const r of refs) assert.ok(existsSync(join(ROOT, 'docs', r)), `missing ${r}`);
});

test('every module import in docs/js and cli resolves', () => {
  for (const d of ['docs/js', 'cli', 'tools', 'test']) {
    const dir = join(ROOT, d);
    for (const name of readdirSync(dir)) {
      for (const m of read(join(dir, name)).matchAll(/^(?:import|export)[^\n]*from '(\.\.?\/[^']+)'/gm)) {
        assert.ok(existsSync(join(dir, m[1])), `${d}/${name} imports missing ${m[1]}`);
      }
    }
  }
});

test('app code has no stray console.log or debugger', () => {
  for (const f of files.filter((x) => rel(x).startsWith('docs/js/'))) {
    assert.ok(!/console\.log|debugger;/.test(read(f)), rel(f));
  }
});

function pngSize(file) {
  const b = readFileSync(file);
  assert.equal(b.toString('ascii', 1, 4), 'PNG');
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

test('social preview is a 1200x630 PNG and meta tags use absolute URLs', () => {
  assert.deepEqual(pngSize(join(ROOT, 'docs/og.png')), [1200, 630]);
  const html = read(join(ROOT, 'docs/index.html'));
  for (const p of ['og:image', 'og:url', 'twitter:image']) {
    const m = html.match(new RegExp(`(?:property|name)="${p}" content="([^"]+)"`));
    assert.ok(m, p);
    assert.match(m[1], /^https:\/\/chasebuilds\.github\.io\/agent-trace\//);
  }
});

test('hero GIF exists and is under 6 MB', () => {
  const b = readFileSync(join(ROOT, 'docs/media/hero.gif'));
  assert.equal(b.toString('ascii', 0, 4), 'GIF8');
  assert.ok(b.length < 6 * 1024 * 1024, `${(b.length / 1048576).toFixed(2)} MB`);
});
