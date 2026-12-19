import { useSyncExternalStore } from 'react';
import { createAuthClient } from '@neondatabase/neon-js/auth';
import { BetterAuthReactAdapter } from '@neondatabase/neon-js/auth/react';

/*
 * Browser auth client, pointed at this app's own `/api/auth/*` proxy —
 * never directly at the Neon Auth upstream. First-party cookies on the
 * app's origin are what make sessions work in every browser (Safari/ITP
 * blocks the third-party-cookie client-direct mode).
 *
 * Usage:
 *   await authClient.signUp.email({ email, password, name });
 *   await authClient.signIn.email({ email, password });
 *   const { data: session } = authClient.useSession();  // React hook
 *   await authClient.signOut();
 *
 * isPending is true until the browser's first answer. When the page comes
 * back into view the session is read again, and a signed-out answer stays
 * meanwhile, so a half-filled sign-in form keeps its step and code.
 *
 * useSession() follows a sign-in a moment after the await: right after
 * `await authClient.signIn...` its data is still null. So leave the sign-in
 * page once useSession().data is set (in an effect), never straight after
 * the await, or a page that checks the session sends the person back to
 * sign in.
 */

/** Whether this project has Neon Auth provisioned (false until the database integration is enabled). */
export const neonAuthEnabled = Boolean(import.meta.env.VITE_NEON_AUTH_URL);

/*
 * `createAuthClient` requires an ABSOLUTE base URL — a bare '/api/auth'
 * throws `BetterAuthError: Invalid base URL` at module init, taking the
 * whole app down. Resolve against the current origin in the browser; the
 * relative fallback keeps non-DOM evaluation (worker-side import of this
 * module's other exports) from touching `window`.
 */
const authBaseUrl =
  typeof window !== 'undefined' ? new URL('/api/auth', window.location.origin).toString() : '/api/auth';

const betterAuthClient = createAuthClient(authBaseUrl, { adapter: BetterAuthReactAdapter() });

type AuthSession = ReturnType<typeof betterAuthClient.useSession>;

interface SessionStore {
  get(): AuthSession;
  listen(onChange: () => void): () => void;
}

/*
 * Better Auth reads the session again each time the page comes back into view
 * (or the network comes back), and while signed out it marks that read pending
 * again: better-auth issue #12074. A component that shows a placeholder while
 * pending would then unmount a sign-in form on every return to the tab, losing
 * its step and the code typed so far. So while signed out, a read started by
 * a return keeps the last answer until the new one arrives. Every other read,
 * the one after a sign-in included, stays pending, so a guarded page waits for
 * the new session instead of sending the person back to sign in.
 *
 * Remove this (export the client as createAuthClient makes it) once the
 * installed better-auth carries better-auth PR #12778, which marks such reads
 * isRefetching instead; .github/checks/session.test.mjs fails when it does.
 */
const RETURN_READ_MS = 1000;

let returning = false;
let returnReadAt = Number.NEGATIVE_INFINITY;
let lastSettled: AuthSession | undefined;
let holdLastSettled = false;
let decidedFor: AuthSession | undefined;

interface SignalStore {
  listen(onChange: () => void): () => void;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const returned = () => {
    returning = true;
    setTimeout(() => {
      returning = false;
    }, 0);
  };

  // Capture: these run before Better Auth's own listeners for the same event.
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.visibilityState === 'visible') {
        returned();
      }
    },
    true,
  );
  window.addEventListener('online', returned, true);

  // Better Auth starts a read by flipping this signal. Flipped while a return is
  // being handled, the read is the return's; a return Better Auth skips (it
  // reads at most once in five seconds) flips nothing and marks no read.
  (betterAuthClient.$store.atoms.$sessionSignal as unknown as SignalStore).listen(() => {
    if (returning) {
      returnReadAt = Date.now();
    }
  });
}

function sessionStore(): SessionStore {
  return betterAuthClient.$store.atoms.session as unknown as SessionStore;
}

function settledSession(current: AuthSession): AuthSession {
  if (!current.isPending) {
    lastSettled = current;

    return current;
  }

  if (!lastSettled) {
    return current;
  }

  // Better Auth makes one pending value per read: decide once for each, and let
  // a return mark only the first read after it.
  if (current !== decidedFor) {
    decidedFor = current;
    holdLastSettled = lastSettled.data === null && Date.now() - returnReadAt < RETURN_READ_MS;
    returnReadAt = Number.NEGATIVE_INFINITY;
  }

  return holdLastSettled ? lastSettled : current;
}

function subscribeToSession(onChange: () => void): () => void {
  return sessionStore().listen(onChange);
}

function readSession(): AuthSession {
  return settledSession(sessionStore().get());
}

function useSession(): AuthSession {
  return useSyncExternalStore(subscribeToSession, readSession, readSession);
}

/** The browser's auth client; its useSession keeps a signed-out answer while a read started by a return to the page is under way. */
export const authClient: typeof betterAuthClient = new Proxy(betterAuthClient, {
  get(target, prop, receiver) {
    return prop === 'useSession' ? useSession : Reflect.get(target, prop, receiver);
  },
});

/**
 * A short-lived JWT for the signed-in user — attach as
 * `Authorization: Bearer <token>` on Data API queries and this app's own
 * protected /api/* routes. Null when signed out.
 */
export async function getAuthToken(): Promise<string | null> {
  const res = await fetch('/api/auth/token', { credentials: 'include' });

  if (!res.ok) {
    return null;
  }

  const data = (await res.json().catch(() => null)) as { token?: string } | null;

  return data?.token ?? null;
}
