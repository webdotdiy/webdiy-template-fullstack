import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { MiddlewareHandler } from 'hono';
import { handleNeonAuth, type NeonAuthBindings } from './neon-auth';
import { ownOrigin, sameOriginWrites } from './same-origin';

/*
 * Binding types stay structural (no Workers-only globals such as `Fetcher`):
 * the browser program type-checks this file through `import type { AppType }`
 * in `src/lib/api.ts`.
 */
type Bindings = NeonAuthBindings & {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
};

/*
 * Routes are chained off `new Hono()` so `AppType` carries every route's input
 * and output types to the typed client in `src/lib/api.ts`. A route registered
 * in a separate `app.get(...)` statement is invisible to the client types.
 *
 * Add routes as modules under `src/server/routes/` and chain them here:
 *   .route('/api/todos', todos)
 *
 * Neon Auth first-party proxy — sessions live as host-only cookies on THIS
 * origin. Answers 501 until the project's database/auth is provisioned.
 * Protect your own routes with `verifyAuthToken` from `./neon-auth/require-user`.
 */
/*
 * Every answer the Worker makes refuses to be shown in another site's frame
 * (`public/_headers` holds the same rule for the files the assets answer).
 * A WebSocket upgrade passes on untouched.
 */
const frameAncestorsSelf: MiddlewareHandler = async (c, next) => {
  await next();

  if (c.res.status === 101) {
    return;
  }

  try {
    c.res.headers.append('Content-Security-Policy', "frame-ancestors 'self'");
  } catch {
    c.res = new Response(c.res.body, c.res);
    c.res.headers.append('Content-Security-Policy', "frame-ancestors 'self'");
  }
};

const app = new Hono<{ Bindings: Bindings }>()
  .use('*', frameAncestorsSelf)
  .use('*', sameOriginWrites)
  .use('*', cors())
  .get('/api/health', (c) => c.json({ ok: true }))
  .all('/api/auth/*', (c) => handleNeonAuth(c.req.raw, c.env));

/*
 * An HTTPException below 500 (csrf()'s 403 among them) answers as it says.
 * Any other thrown error, a 5xx HTTPException included, goes to the log and
 * answers a generic 500, so its message never reaches the browser.
 */
app.onError((err, c) => {
  if (err instanceof HTTPException && err.status < 500) {
    const res = err.getResponse();
    return c.newResponse(res.body, res);
  }

  console.error(`[api] ${c.req.method} ${new URL(c.req.url).pathname} failed:`, err);
  return c.text('Internal Server Error', 500);
});

// Every non-API path falls through to the static assets (and the SPA's index.html).
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

/*
 * Inside the preview's box the dev server hands the Worker the box's own
 * address as the request URL. Every route gets the request with its URL on
 * the origin ownOrigin(request) names instead, so csrf(), redirects and
 * links read the preview's address. The URL changes only when ownOrigin
 * names another host (the published site's is its own). Build an absolute
 * address from the request URL, never from Host or X-Forwarded-*.
 */
function ownRequest(request: Request): Request {
  const url = new URL(request.url);
  const own = new URL(ownOrigin(request));

  return own.host === url.host
    ? request
    : new Request(`${own.origin}${url.pathname}${url.search}`, request);
}

type FetchArgs = Parameters<typeof app.fetch>;

export type AppType = typeof app;
export default {
  fetch: (request: FetchArgs[0], env: FetchArgs[1], ctx: FetchArgs[2]) =>
    app.fetch(ownRequest(request), env, ctx),
};
