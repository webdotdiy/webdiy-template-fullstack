// What the template's built Worker answers when a route throws, checked the way a published app runs it.
//
//   node --test '.github/checks/*.test.mjs'
//
// `.github/` is the template repository's own: WebDIY leaves it out of every project made from the template.
//
// The check copies the template into a temporary folder (its node_modules linked, not copied), adds a module of
// fixture routes that throw, mounted the way the README says to add routes, runs `vite build`, and calls the
// built Worker's own fetch in this Node process. An HTTPException below 500 answers as it says; any other error,
// a 5xx HTTPException included, answers a generic 500 and is logged, so a message a route puts in it (which may
// name a table, a column or a value) never reaches the browser.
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
const SECRET = 'check: a message naming the table secret_orders';

const CHECK_ROUTES = `import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

const checkErrors = new Hono()
  .get('/conflict', () => {
    throw new HTTPException(409, { message: 'check conflict' });
  })
  .get('/unauthorized', () => {
    throw new HTTPException(401, {
      res: new Response('Sign in first.', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Bearer' },
      }),
    });
  })
  .get('/http-500', () => {
    throw new HTTPException(500, { message: '${SECRET}' });
  })
  .get('/http-503', () => {
    throw new HTTPException(503, { message: '${SECRET}', cause: new Error('the cause') });
  })
  .get('/throws', () => {
    throw new Error('${SECRET}');
  });

export default checkErrors;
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

/** Runs `fn` with console.error recorded; returns what it logged. */
async function logged(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => {
    lines.push(
      args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' '),
    );
  };

  try {
    await fn();
  } finally {
    console.error = original;
  }

  return lines;
}

describe("the built Worker's answer to a thrown error", () => {
  before(() => {
    work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webdiy-on-error-')));
    copyTemplate(ROOT, work);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(work, 'node_modules'), 'dir');
    fs.writeFileSync(path.join(work, 'src/server/routes/check-errors.ts'), CHECK_ROUTES);

    const indexFile = path.join(work, 'src/server/index.ts');
    const index = fs.readFileSync(indexFile, 'utf8');
    assert.equal(
      index.split(HEALTH_ROUTE).length,
      2,
      'src/server/index.ts chains the health route once',
    );
    fs.writeFileSync(
      indexFile,
      `import checkErrors from './routes/check-errors';\n${index.replace(
        HEALTH_ROUTE,
        `${HEALTH_ROUTE}\n  .route('/api/check', checkErrors)`,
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

  async function call(p) {
    const { default: worker } = await import(pathToFileURL(entry).href);
    let res;
    const lines = await logged(async () => {
      res = await worker.fetch(
        new Request(`https://check.example${p}`, { headers: { origin: 'https://check.example' } }),
        { ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } },
        { waitUntil() {}, passThroughOnException() {} },
      );
    });

    return { res, body: await res.text(), lines };
  }

  test("an HTTPException below 500 answers as it says, its headers and the Worker's own kept", async () => {
    const conflict = await call('/api/check/conflict');
    assert.equal(conflict.res.status, 409);
    assert.equal(conflict.body, 'check conflict');
    assert.match(
      conflict.res.headers.get('content-security-policy') ?? '',
      /frame-ancestors 'self'/,
    );
    assert.equal(conflict.res.headers.get('access-control-allow-origin'), 'https://check.example');
    assert.deepEqual(conflict.lines, [], 'nothing logged');

    const unauthorized = await call('/api/check/unauthorized');
    assert.equal(unauthorized.res.status, 401);
    assert.equal(unauthorized.body, 'Sign in first.');
    assert.equal(unauthorized.res.headers.get('www-authenticate'), 'Bearer');
  });

  test('a 5xx HTTPException and any other error answer a generic 500; the message is only in the log', async () => {
    for (const p of ['/api/check/http-500', '/api/check/http-503', '/api/check/throws']) {
      const { res, body, lines } = await call(p);
      assert.equal(res.status, 500, p);
      assert.equal(body, 'Internal Server Error', p);
      assert.ok(!body.includes('secret_orders'), `${p}: the message stays on the server`);
      assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/, p);
      assert.equal(
        lines.filter((l) => l.includes(`[api] GET ${p} failed:`) && l.includes(SECRET)).length,
        1,
        `${p}: logged once, with its message:\n${lines.join('\n')}`,
      );
    }
  });

  test('a route that throws nothing answers as before: the health route', async () => {
    const health = await call('/api/health');
    assert.equal(health.res.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });
  });
});
