'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { BrandMark } from '../_components/BrandMark';
import { Button } from '../_components/ui/Button';

import {
  ApiError,
  getAuthProviders,
  getSessionStatus,
  postAuthLogin,
  type AuthProviderSummary,
} from '../_lib/api';
import { signalDesktopUiReady } from '../_lib/desktopShell';
import { sanitiseReturnPath } from '../_lib/returnPath';

type State =
  | { kind: 'loading' }
  | {
      kind: 'ready';
      providers: AuthProviderSummary[];
      activePasswordProviderId: string | null;
    }
  | { kind: 'no-providers' }
  | { kind: 'error'; message: string };

/**
 * Provider-aware login page (OB-49).
 *
 * Flow:
 *   1. On mount, hit /api/v1/auth/providers. If `setup_required` → redirect
 *      to /setup wizard.
 *   2. Render the active providers. Password-providers get an inline form;
 *      OIDC-providers get a button that does a server-rendered redirect to
 *      /api/v1/auth/login/<id>/start (which 302s to the IdP).
 *   3. On successful password login, redirect to `?return=` or '/'. The
 *      page sanitises `?return=` itself (`_lib/returnPath.ts`) to a
 *      same-origin path + query + fragment; the password login never hands
 *      it to the server.
 */
export default function LoginPage(): React.ReactElement {
  // Next 15 SSG bails when `useSearchParams()` is reached without a
  // surrounding Suspense boundary. Wrap the body so the build can render
  // a stable shell and hydrate the client-side query parsing post-mount.
  return (
    <Suspense fallback={<LoginPageShell />}>
      <LoginPageInner />
    </Suspense>
  );
}

function LoginPageShell(): React.ReactElement {
  const t = useTranslations('login');
  return (
    <main className="mx-auto max-w-[480px] px-6 py-16 text-center text-[color:var(--fg-muted)]">
      {t('shellLoading')}
    </main>
  );
}

function LoginPageInner(): React.ReactElement {
  const t = useTranslations('login');
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnPath = useMemo(
    () => sanitiseReturnPath(searchParams.get('return')),
    [searchParams],
  );

  // Explicit re-login request (SessionWatcher's "Relogin now" button). The
  // current session may still be valid, but the operator asked to mint a
  // fresh token — so skip the already-authenticated short-circuit below and
  // render the login form. Without this the page would bounce straight back
  // and the button would appear to do nothing.
  const forceReauth = searchParams.get('reauth') === '1';

  const [state, setState] = useState<State>({ kind: 'loading' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // OM-71 — the desktop shell waits for this before showing its own dialogs.
  // "Loading login…" is not a screen; the first non-loading state is.
  useEffect(() => {
    if (state.kind !== 'loading') signalDesktopUiReady();
  }, [state.kind]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Probe session + providers in parallel: most visitors are
        // logged-out, so the providers fetch is on the hot path. The only
        // cost is one wasted providers call in the rare already-authed case.
        const [session, providers] = await Promise.all([
          getSessionStatus(),
          getAuthProviders(),
        ]);
        if (cancelled) return;
        if (session.authenticated && !forceReauth) {
          // ?return=/login would re-enter this page and loop; the helper
          // already maps it (with any query or trailing slash, and /setup)
          // to '/'. Only reachable via hand-crafted URLs today.
          router.replace(returnPath);
          return;
        }
        if (providers.setup_required) {
          router.replace(
            `/setup?return=${encodeURIComponent(returnPath)}`,
          );
          return;
        }
        if (providers.providers.length === 0) {
          setState({ kind: 'no-providers' });
          return;
        }
        const password = providers.providers.find((p) => p.kind === 'password');
        setState({
          kind: 'ready',
          providers: providers.providers,
          activePasswordProviderId: password?.id ?? null,
        });
      } catch (err) {
        if (cancelled) return;
        setState({
          kind: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [returnPath, router, forceReauth]);

  async function handlePasswordSubmit(
    e: React.FormEvent<HTMLFormElement>,
    providerId: string,
  ): Promise<void> {
    e.preventDefault();
    setSubmitError(null);
    setSubmitting(true);
    try {
      await postAuthLogin(providerId, { email, password });
      // Cookie set by the server; bounce to the originally-requested path.
      window.location.href = returnPath;
    } catch (err) {
      const retryAfterS = signInRetryAfterSeconds(err);
      if (err instanceof ApiError && err.status === 401) {
        // `auth.user_disabled` only comes back once the password verified
        // (middleware #1311), so naming the reason here leaks nothing a
        // password-less attempt could read.
        setSubmitError(
          err.code === 'auth.user_disabled'
            ? t('accountDisabled')
            : t('incorrectCredentials'),
        );
      } else if (retryAfterS !== null) {
        setSubmitError(t('tooManyAttempts', { seconds: retryAfterS }));
      } else {
        setSubmitError(
          err instanceof Error ? err.message : String(err),
        );
      }
      setSubmitting(false);
    }
  }

  if (state.kind === 'loading') {
    return (
      <PageShell>
        <p className="text-sm opacity-70">{t('loadingProviders')}</p>
      </PageShell>
    );
  }

  if (state.kind === 'error') {
    return (
      <PageShell>
        <p className="text-sm text-[color:var(--danger)]">
          {t('errorPrefix')} {state.message}
        </p>
      </PageShell>
    );
  }

  if (state.kind === 'no-providers') {
    return (
      <PageShell>
        <p className="text-sm text-[color:var(--warning)]">
          {t.rich('noProviders', {
            envVar: (chunks) => <code>{chunks}</code>,
          })}
        </p>
      </PageShell>
    );
  }

  return (
    <PageShell>
      {state.activePasswordProviderId && (
        <form
          onSubmit={(e) =>
            handlePasswordSubmit(e, state.activePasswordProviderId as string)
          }
          className="flex flex-col gap-3"
        >
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('emailLabel')}</span>
            <input
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="rounded-md border border-[color:var(--border)] bg-transparent px-3 py-2 text-sm outline-none focus:border-[color:var(--accent)]"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('passwordLabel')}</span>
            <input
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="rounded-md border border-[color:var(--border)] bg-transparent px-3 py-2 text-sm outline-none focus:border-[color:var(--accent)]"
            />
          </label>
          {submitError && (
            <p className="text-sm text-[color:var(--danger)]">{submitError}</p>
          )}
          <Button type="submit" busy={submitting} busyLabel={t('submitting')}>
            {t('submit')}
          </Button>
        </form>
      )}

      {state.providers.some((p) => p.kind === 'oidc') && (
        <>
          {state.activePasswordProviderId && (
            <div className="my-4 flex items-center gap-3 text-xs opacity-50">
              <span className="h-px flex-1 bg-[color:var(--border)]" />
              <span>{t('or')}</span>
              <span className="h-px flex-1 bg-[color:var(--border)]" />
            </div>
          )}
          <div className="flex flex-col gap-2">
            {state.providers
              .filter((p) => p.kind === 'oidc')
              .map((p) => (
                <a
                  key={p.id}
                  href={`/bot-api/v1/auth/login/${encodeURIComponent(
                    p.id,
                  )}/start?return=${encodeURIComponent(returnPath)}`}
                  className="rounded-md border border-[color:var(--border)] px-4 py-2 text-center text-sm font-medium hover:bg-[color:var(--border)]/30"
                >
                  {t('continueWith', { provider: p.displayName })}
                </a>
              ))}
          </div>
        </>
      )}
    </PageShell>
  );
}

/** Refusals of the middleware's sign-in rate limiter: 429 and 503. */
const SIGN_IN_LIMIT_CODES: ReadonlySet<string> = new Set(['auth.rate_limited', 'auth.busy']);

/**
 * Seconds to wait when the sign-in rate limiter refused the attempt, or null
 * for any other error. The middleware always sends `retry_after_s`; a body
 * without a usable value still reads as "wait a second" rather than falling
 * back to the raw, untranslated error text.
 */
function signInRetryAfterSeconds(err: unknown): number | null {
  if (!(err instanceof ApiError) || err.code === null || !SIGN_IN_LIMIT_CODES.has(err.code)) {
    return null;
  }
  try {
    const parsed = JSON.parse(err.body) as { retry_after_s?: unknown };
    const seconds = parsed.retry_after_s;
    if (typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 1) return seconds;
  } catch {
    // Not JSON — use the minimum below.
  }
  return 1;
}

function PageShell({ children }: { children: React.ReactNode }): React.ReactElement {
  const t = useTranslations('login');
  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      {/* Lume modal-class surface: the login card is the lit object (§2.10
          elev.modal carries the accent-glow components). */}
      <div className="lume-surface-raised lume-border w-full max-w-sm rounded-lg p-6 shadow-[var(--shadow-lg)]">
        <header className="mb-6 flex flex-col leading-none">
          <h1 className="font-logo inline-flex items-center gap-3 text-3xl text-[color:var(--fg-strong)]">
            <BrandMark size={28} />
            idaria
          </h1>
          <span className="mt-2 text-[11px] uppercase tracking-[0.18em] text-[color:var(--fg-muted)]">
            {t('tagline')}
          </span>
        </header>
        {children}
      </div>
    </main>
  );
}
