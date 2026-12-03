# webdiy-template-fullstack

The default WebDIY template. Vite + React + TypeScript + Tailwind 4 + Hono, deployed to Cloudflare Workers via `@cloudflare/vite-plugin`. Frontend and backend bundle and deploy as one Worker.

## Stack

- **Frontend:** Vite 8, React 19, TypeScript, Tailwind 4, Radix Primitives, cva, motion
- **Backend:** Hono on Cloudflare Workers (same Worker as the frontend, via `@cloudflare/vite-plugin`)
- **Database + Auth:** Neon Postgres Data API + Neon Auth via a first-party proxy —
  pre-wired but inert until the project's database integration is provisioned
  (see "Neon" below)
- **Routing:** React Router 7 — import from `react-router` (`react-router-dom` is not installed; lint rejects it)
- **Forms:** React Hook Form + Zod
- **Server state:** TanStack Query
- **5 base components** in [src/components/ui/](src/components/ui) — Button, Input, Card, Dialog, Dropdown

## Setup

```bash
npm install
npm run dev
```

On WebDIY the database + auth are provisioned from the app (nothing to configure).
For standalone use, see "Neon" below and `.dev.vars.example`.

The dev server runs the Vite frontend and the Hono Worker together via `@cloudflare/vite-plugin`. Hits to `/api/*` route through Hono; other paths serve from the SPA.

## Commands

```bash
npm run dev        # vite — integrated dev server (frontend + worker)
npm run build      # tsc -b && vite build → dist/client + dist/<worker>/
npm run preview    # vite preview
npm run lint       # eslint
npm run cf-typegen # wrangler types — regenerate Cloudflare binding types
npm run deploy     # build + wrangler deploy
```

## Deployment

```bash
npx wrangler login
npm run deploy
```

On first deploy, set production secrets (standalone use only — WebDIY injects
them at publish):

```bash
npx wrangler secret put NEON_AUTH_COOKIE_SECRET
```

## Architecture

- [src/server/index.ts](src/server/index.ts) — Hono app entry. Routes `/api/*` and falls through to the `ASSETS` binding for static paths. Exports `AppType` for the typed client.
- [src/server/routes/](src/server/routes) — split routes per resource here and chain them in `src/server/index.ts` with `.route('/api/<name>', module)`.
- [src/lib/api.ts](src/lib/api.ts) — typed client (`hc<AppType>`) for this app's own `/api/*` routes.
- [src/components/ui/](src/components/ui) — base UI primitives styled per project. Customise variants via `cva` rather than overriding inline.
- [src/features/](src/features) — organise app code by feature (e.g. `src/features/todos/{TodoList.tsx, useTodos.ts, types.ts}`).
- [src/hooks/](src/hooks) — shared React hooks.
- [src/lib/cn.ts](src/lib/cn.ts) — `clsx + tailwind-merge` helper.
- [src/server/neon-auth/](src/server/neon-auth) — Neon Auth first-party proxy (mounted at `/api/auth/*`) + `require-user.ts` JWKS bearer verification. The `vendor/` subdirectory is third-party code — don't edit it.
- [src/lib/neon-auth.ts](src/lib/neon-auth.ts) / [src/lib/neon-data.ts](src/lib/neon-data.ts) — browser auth client (against the proxy) + Data API PostgREST client.
- [src/index.css](src/index.css) — design tokens. Replace the placeholder OKLCH palette before building components.
- [migrations/](migrations) — the app's SQL migrations. On WebDIY, the `applyMigration` tool records each applied change here.
- [vite.config.ts](vite.config.ts) — uses `@webdiy/starter-vite-preset` (registers `@cloudflare/vite-plugin` + sets the proxy-compat invariants).
- [wrangler.toml](wrangler.toml) — CF Workers deploy config.

## Design tokens

The placeholder palette in `src/index.css` is intentionally generic. Replace it with a register-aligned palette before writing components — every base component reads from semantic tokens (`bg-primary`, `text-foreground`, `border-border`).

Add new component variants by extending the `cva()` call in `src/components/ui/<name>.tsx`. Don't paper over with inline `className="bg-blue-600 ..."` at call sites.

## Neon (WebDIY-provisioned database + auth)

On WebDIY, enabling the project's database integration provisions a Neon Postgres
database + Neon Auth and delivers the config automatically: `VITE_NEON_AUTH_URL`,
`VITE_NEON_JWKS_URL`, and `VITE_NEON_DATA_API_URL` appear in `.env` (public endpoint
URLs) and `NEON_AUTH_COOKIE_SECRET` arrives as a Worker binding. Until then everything
below is inert — `/api/auth/*` answers 501.

- **Auth:** the worker proxies `/api/auth/*` to the Neon Auth upstream and re-mints
  session cookies first-party + host-only ([src/server/neon-auth/](src/server/neon-auth)).
  Browser side, use `authClient` from [src/lib/neon-auth.ts](src/lib/neon-auth.ts)
  (`signIn.email`, `signUp.email`, `useSession()`, `signOut`) — never call the Neon
  upstream directly from the browser (third-party cookies break in Safari).
- **Data:** `createDataClient()` from [src/lib/neon-data.ts](src/lib/neon-data.ts)
  queries the Data API with the signed-in user's JWT attached; Postgres validates it
  and **Row-Level Security is the entire permission layer** — every exposed table
  needs RLS policies (`auth.user_id()` is the current user's id).
- **Server-side writes:** when RLS cannot express the rule (writes across users,
  shared counters, anything needing a secret, webhooks), write through a Hono route:
  validate the body with `zValidator`, identify the caller with `verifyAuthToken`,
  and query with `neon(env.DATABASE_URL)` from `@neondatabase/serverless`.
  `DATABASE_URL` connects as the app's own role, `app_rw`, which carries no
  signed-in user: give each table the route touches a policy for it
  (`create policy server_access on <table> to app_rw using (true) with check (true)`)
  and scope user policies `to authenticated`. The route is then the permission
  check. Call it from the browser through `api` in [src/lib/api.ts](src/lib/api.ts).
  The pattern, unmounted, is
  [src/server/routes/example-server-write.ts](src/server/routes/example-server-write.ts).
- **Protecting your own routes:** `verifyAuthToken(request)` from
  [src/server/neon-auth/require-user.ts](src/server/neon-auth/require-user.ts); the
  browser obtains the bearer token via `getAuthToken()`.
- **App admins and "Delete my account":** call `requireAppAdmin(c)` before any admin route that uses DATABASE_URL, `requireRecentSignIn(c)` before deleting an account, and `neonAuthPost` for a POST to Neon's auth API (all in `src/server/neon-auth/app-admin.ts`). `sameOriginWrites` (`src/server/same-origin.ts`) is mounted on every path in `src/server/index.ts`; keep it. `framedOutsidePreview()` (`src/lib/framing.ts`) keeps destructive buttons off inside another site's frame.
- **Standalone use** (outside WebDIY): put the `VITE_NEON_*` URLs in `.env` and
  a self-generated `NEON_AUTH_COOKIE_SECRET` in `.dev.vars` (see `.dev.vars.example`).

## Cloudflare Workers compatibility

- **Use Hono.** Express / Fastify / NestJS appear to work in dev but will not deploy.
- **Use HTTP for Postgres** — the Neon Data API client, or `@neondatabase/serverless` for a raw connection string. `pg` / `mysql2` over native TCP do not work on Workers.
- **No filesystem writes.** Workers have no persistent local disk. Use R2 for blobs.
- **No native modules** (`bcrypt`, `sharp`, `canvas`). Use pure-JS alternatives or Workers-compatible services.

## Licence

The starter code this project began from is under the MIT licence ([LICENSE](LICENSE)). The vendored auth proxy in [src/server/neon-auth/vendor/](src/server/neon-auth/vendor) is from Neon's `neon-js` repository, under the Apache License 2.0 ([its licence](src/server/neon-auth/vendor/LICENSE)).

The UI components in src/components/ui/ are adapted from shadcn/ui (MIT, Copyright (c) 2023 shadcn).
