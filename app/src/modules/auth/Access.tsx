import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import {
  authErrorMessage,
  registerPasskey,
  restoreSession,
  signInWithPasskey,
  signInWithPassword,
  signOut,
  subscribeToSession,
  type Session,
} from "../../core/auth-api";
import { Button } from "../../shared/components/ui/button";

function SignIn({
  zone,
  onSignIn,
}: {
  zone: Session["zone"];
  onSignIn: (session: Session) => void;
}) {
  const field = useId();
  const password = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const passkeys = browserSupportsWebAuthn();

  async function submit(action: () => Promise<Session>) {
    setBusy(true);
    setFailure("");
    try {
      const session = await action();
      if (session.authenticated) onSignIn(session);
      else setFailure("Sign-in did not start a session. Try again.");
    } catch (error) {
      setFailure(authErrorMessage(error, "Could not sign in. Try again."));
    } finally {
      setBusy(false);
    }
  }

  function submitPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = password.current!;
    const value = input.value;
    input.value = "";
    void submit(() => signInWithPassword(value));
  }

  return (
    <main className="page-width page-main">
      <section className="panel mx-auto max-w-md space-y-4 p-5">
        <img src="/icons/pocket.svg" alt="" width={48} height={48} className="rounded-lg" />
        <h1 className="text-2xl font-semibold tracking-tight">Sign in to Pocket</h1>
        {passkeys ? (
          <Button disabled={busy} onClick={() => void submit(signInWithPasskey)}>
            Sign in with a passkey
          </Button>
        ) : (
          <p>This browser does not support passkeys here.</p>
        )}
        {zone === "private" && (
          <form className="space-y-3 border-t border-border pt-4" onSubmit={submitPassword}>
            <label htmlFor={field} className="block text-sm font-medium">
              Pocket password
            </label>
            <input
              ref={password}
              id={field}
              className="min-h-12 w-full rounded-md border border-border bg-background px-3 text-base"
              type="password"
              autoComplete="current-password"
              required
            />
            <Button type="submit" disabled={busy}>
              Sign in with password
            </Button>
          </form>
        )}
        {failure && (
          <p role="alert" className="text-sm text-fail">
            {failure}
          </p>
        )}
      </section>
    </main>
  );
}

function OpenAuthenticatedPage() {
  useEffect(() => window.location.reload(), []);
  return (
    <main className="page-width page-main">
      <p role="status">Opening Pocket…</p>
    </main>
  );
}

export function AuthGate({
  children,
}: {
  children: (session: Session, update: (session: Session) => void) => ReactNode;
}) {
  const location = useLocation();
  const [session, setSession] = useState<Session>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const authenticated = session?.authenticated === true;

  useEffect(() => subscribeToSession(setSession), []);
  useEffect(() => {
    let active = true;
    void restoreSession().then(
      (current) => {
        if (active) setSession(current);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [attempt]);

  useEffect(() => {
    if (!authenticated) return;
    let active = true;
    function check() {
      if (document.visibilityState !== "visible") return;
      void restoreSession().then(
        (current) => {
          if (active) setSession(current);
        },
        () => {},
      );
    }
    const timer = window.setInterval(check, 60_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [authenticated]);

  useEffect(() => {
    if (!authenticated) {
      document.title = "Pocket";
      void navigator.clearAppBadge?.().catch(() => {});
    }
  }, [authenticated]);

  if (!session) {
    return (
      <main className="page-width page-main space-y-3">
        {failed ? (
          <>
            <p role="alert">Could not check your Pocket session.</p>
            <Button
              onClick={() => {
                setFailed(false);
                setAttempt((value) => value + 1);
              }}
            >
              Try again
            </Button>
          </>
        ) : (
          <p role="status">Checking Pocket session…</p>
        )}
      </main>
    );
  }
  if (!session.authenticated) return <SignIn zone={session.zone} onSignIn={setSession} />;
  // Reload the public shell so authenticated pages get their configured image policy.
  if (document.querySelector('meta[name="pocket-sign-in-shell"]')) return <OpenAuthenticatedPage />;
  if (location.pathname === "/" || location.pathname === "/sign-in") {
    const next = new URLSearchParams(location.search).get("next");
    if (next?.startsWith("/") && !next.startsWith("//") && !next.includes("\\")) {
      const target = new URL(next, window.location.origin);
      if (
        target.origin === window.location.origin &&
        target.pathname !== "/" &&
        !target.pathname.startsWith("//")
      ) {
        return (
          <Navigate
            to={`${target.pathname}${target.search}${target.hash || location.hash}`}
            replace
          />
        );
      }
    }
  }
  if (location.pathname === "/sign-in") return <Navigate to="/" replace />;
  return children(session, setSession);
}

export function AccessPage({
  session,
  update,
}: {
  session: Session;
  update: (session: Session) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();

  async function act(action: "register" | "logout") {
    setBusy(true);
    setNotice(undefined);
    try {
      if (action === "register") {
        await registerPasskey();
        setNotice({ text: "Passkey added. You can now use it to sign in to Pocket." });
      } else {
        const current = await signOut();
        update(current);
        if (current.authenticated) setNotice({ text: "Private Serve access is still active." });
      }
    } catch (error) {
      setNotice({
        error: true,
        text: authErrorMessage(
          error,
          action === "register"
            ? "Could not add the passkey. Try again."
            : "Could not sign out. Try again.",
        ),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Pocket access</h1>
      <div className="panel max-w-md space-y-4 p-4">
        {session.zone === "private" && (
          <>
            <p>Add a passkey here, then use it to sign in from either Pocket entry.</p>
            {browserSupportsWebAuthn() ? (
              <Button disabled={busy} onClick={() => void act("register")}>
                Add a passkey
              </Button>
            ) : (
              <p>This browser does not support passkeys here.</p>
            )}
          </>
        )}
        <div>
          <Button disabled={busy} onClick={() => void act("logout")}>
            Sign out
          </Button>
        </div>
        {notice && (
          <p
            role={notice.error ? "alert" : "status"}
            className={notice.error ? "text-fail" : undefined}
          >
            {notice.text}
          </p>
        )}
      </div>
    </section>
  );
}
