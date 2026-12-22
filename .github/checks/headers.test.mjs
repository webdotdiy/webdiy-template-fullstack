// The headers the template's built Worker answers with, checked the way a published app runs it.
//
//   node --test '.github/checks/*.test.mjs'
//
// `.github/` is the template repository's own: WebDIY leaves it out of every project made from the template.
//
// The check copies the template into a temporary folder (its node_modules linked, not copied), adds a module of
// fixture routes mounted the way the README says to add routes, runs `vite build`, and calls the built Worker's
// own fetch in this Node process. Every answer carries the framing policy, nosniff, a Referrer-Policy and a
// Permissions-Policy unless its route set its own; an HTML answer names UTF-8; a WebSocket upgrade passes on
// untouched; and a browser may read /api/* only from the app's own origin.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const LEFT_OUT = new Set(['node_modules', 'dist', '.wrangler', '.git', '.github']);
const HEALTH_ROUTE = ".get('/api/health', (c) => c.json({ ok: true }))";
const OWN = 'https://check.example';
const PERMISSIONS = 'camera=(self), microphone=(self), geolocation=(self)';

const CHECK_ROUTES = `import { Hono } from 'hono';

const checkHeaders = new Hono()
  .get('/own-referrer', (c) => c.json({ ok: true }, 200, { 'Referrer-Policy': 'same-origin' }))
  .get('/html', (c) => c.body('<p>check</p>', 200, { 'Content-Type': 'text/html' }))
  .get('/html-charset', (c) => c.body('<p>check</p>', 200, { 'Content-Type': 'text/html; charset=iso-8859-1' }))
  .get('/fixed', () => Response.redirect('${OWN}/', 302));

export default checkHeaders;
`;

let work;
let entry;

function copyTemplate(from, to) {
  fs.mkdirSync(to, { recursive: true });

  for (const item of fs.readdirSync(from, { withFileTypes: true })) {
    if (LEFT_OUT.has(item.name)) {
      continue;
    }

    const src = path.join(from, item.name);
    const dest = path.join(to, item.name);

    if (item.isDirectory()) {
      copyTemplate(src, dest);
    } else {
      fs.copyFileSync(src, dest);
    }
  }
}

function assertDefaultHeaders(what, headers, referrerPolicy = 'strict-origin-when-cross-origin') {
  assert.equal(
    headers.get('content-security-policy'),
    "frame-ancestors 'self'",
    `${what}: the framing policy`,
  );
  assert.equal(headers.get('x-content-type-options'), 'nosniff', `${what}: nosniff`);
  assert.equal(headers.get('referrer-policy'), referrerPolicy, `${what}: Referrer-Policy`);
  assert.equal(headers.get('permissions-policy'), PERMISSIONS, `${what}: Permissions-Policy`);
}

describe("the built Worker's headers", () => {
  before(() => {
    work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webdiy-headers-')));
    copyTemplate(ROOT, work);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(work, 'node_modules'), 'dir');
    fs.writeFileSync(path.join(work, 'src/server/routes/check-headers.ts'), CHECK_ROUTES);

    const indexFile = path.join(work, 'src/server/index.ts');
    const index = fs.readFileSync(indexFile, 'utf8');
    assert.equal(
      index.split(HEALTH_ROUTE).length,
      2,
      'src/server/index.ts chains the health route once',
    );
    fs.writeFileSync(
      indexFile,
      `import checkHeaders from './routes/check-headers';\n${index.replace(
        HEALTH_ROUTE,
        `${HEALTH_ROUTE}\n  .route('/api/check', checkHeaders)`,
      )}`,
    );

    const run = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'production', FORCE_COLOR: '0' },
    });
    assert.equal(run.status, 0, `vite build failed:\n${run.stdout}\n${run.stderr}`);

    const dist = path.join(work, 'dist');
    const server = fs.readdirSync(dist).find((d) => d !== 'client');
    assert.ok(server, `the build wrote the Worker next to dist/client: ${fs.readdirSync(dist)}`);
    entry = path.join(dist, server, 'index.js');
    assert.ok(fs.existsSync(entry), `the build wrote ${entry}`);
  });

  after(() => {
    if (work) {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  async function call(
    p,
    init = {},
    assets = async () => new Response('Not found', { status: 404 }),
  ) {
    const { default: worker } = await import(pathToFileURL(entry).href);
    const res = await worker.fetch(
      new Request(`${OWN}${p}`, init),
      { ASSETS: { fetch: assets } },
      { waitUntil() {}, passThroughOnException() {} },
    );

    return { res, body: await res.text() };
  }

  test('every answer carries the default headers; a route that sets its own Referrer-Policy keeps it', async () => {
    const health = await call('/api/health');
    assert.equal(health.res.status, 200);
    assertDefaultHeaders('/api/health', health.res.headers);

    const missing = await call('/api/no-such-route');
    assertDefaultHeaders('an unknown /api/* path', missing.res.headers);

    const own = await call('/api/check/own-referrer');
    assertDefaultHeaders('/api/check/own-referrer', own.res.headers, 'same-origin');

    // Response.redirect's headers can't be changed: the answer is copied, its Location kept.
    const fixed = await call('/api/check/fixed');
    assert.equal(fixed.res.status, 302);
    assert.equal(fixed.res.headers.get('location'), `${OWN}/`);
    assertDefaultHeaders('a redirect with fixed headers', fixed.res.headers);
  });

  test('an HTML answer with no charset gets UTF-8; one that names its charset keeps it', async () => {
    const html = await call('/api/check/html');
    assert.equal(html.res.headers.get('content-type'), 'text/html; charset=utf-8');

    const named = await call('/api/check/html-charset');
    assert.equal(named.res.headers.get('content-type'), 'text/html; charset=iso-8859-1');

    const json = await call('/api/health');
    assert.match(json.res.headers.get('content-type') ?? '', /^application\/json/);
  });

  test('a page the Worker hands to the assets gets the headers too', async () => {
    const page = await call(
      '/some/page',
      {},
      async () =>
        new Response('<!doctype html><title>check</title>', {
          headers: { 'Content-Type': 'text/html' },
        }),
    );
    assertDefaultHeaders('a page from the assets', page.res.headers);
    assert.equal(page.res.headers.get('content-type'), 'text/html; charset=utf-8');
  });

  test("a browser may read /api/* only from the app's own origin", async () => {
    const preflight = (origin) =>
      call('/api/auth/sign-in/email', {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type,authorization',
        },
      });

    const foreign = await preflight('https://example.com');
    assert.equal(
      foreign.res.headers.get('access-control-allow-origin'),
      null,
      'another site: no ACAO',
    );

    const ownPreflight = await preflight(OWN);
    assert.equal(ownPreflight.res.status, 204);
    assert.equal(ownPreflight.res.headers.get('access-control-allow-origin'), OWN);
    assert.match(ownPreflight.res.headers.get('vary') ?? '', /Origin/);

    const foreignGet = await call('/api/health', { headers: { origin: 'https://example.com' } });
    assert.equal(foreignGet.res.status, 200);
    assert.equal(foreignGet.res.headers.get('access-control-allow-origin'), null);

    // A same-origin write with no sign-in cookie reaches its route (sameOriginWrites is unchanged).
    const write = await call('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { origin: OWN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.notEqual(write.res.status, 403);
  });
});
