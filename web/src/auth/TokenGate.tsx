import { useEffect, useRef, useState, type SyntheticEvent, type ReactNode, type JSX } from "react";
import { ApiError, apiFetch } from "../api/client.js";
import { describePasskeyError, passkeySignInAvailable, signInWithPasskey } from "./passkeys.js";
import { draftsFollowToken, draftsSignedInAs } from "./draft-owner.js";
import { getPrincipal, getToken, onTokenChange, setToken, takeHashToken } from "./token-store.js";
import { AppLogo } from "../components/Layout.js";

function GateBrand({ subtitle }: { subtitle: string }): JSX.Element {
  return (
    <div className="token-gate__brand">
      <AppLogo />
      <h1>Wing MCP</h1>
      <p>{subtitle}</p>
    </div>
  );
}

export type GateState = "loading" | "authenticated" | "unauthenticated" | "error";

/**
 * What the gate does when the token changes (`token`: set in this tab or another, null: cleared):
 * cleared, back to the sign-in form; set while the form (or the server error) is shown, verified as at
 * load, so a tab left on the form follows another tab's sign-in; set while signed in, the drafts
 * judged (draftsFollowToken: another operator's token drops them). While loading, the check under way
 * sees the token changed once answered, and checks the new one in turn (verify); a token this tab's
 * own form or passkey stores (`ownSignIn`) is verified by them.
 */
export function gateOnTokenChange(token: string | null, state: GateState, ownSignIn = false): "sign-in-form" | "verify" | "judge-drafts" | "none" {
  if (token === null) {
    return "sign-in-form";
  }
  if (ownSignIn) {
    return "none";
  }
  if (state === "unauthenticated" || state === "error") {
    return "verify";
  }
  if (state === "authenticated") {
    return "judge-drafts";
  }
  return "none";
}

export function TokenGate({ children }: { children: ReactNode }): JSX.Element {
  const [state, setState] = useState<GateState>("loading");
  const [inputValue, setInputValue] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [passkeyAvailable, setPasskeyAvailable] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);

  useEffect(() => {
    void verify();
  }, []);

  // The sign-in form's own title, named as the app is everywhere else (Layout names each page once in).
  useEffect(() => {
    if (state === "unauthenticated" || state === "error") {
      document.title = "Sign in · Wing MCP";
    }
  }, [state]);

  // A 401 anywhere (an API call, the live socket's ticket) or a sign-out in another tab clears the
  // token: go back to the sign-in form instead of leaving the app stuck on calls that all fail. A
  // token set elsewhere (another tab's sign-in, a #token link opened there) is checked quietly, the
  // page kept: another operator's drops the drafts (draftsFollowToken).
  // On the sign-in form (or its "couldn't reach the server"), a sign-in in another tab signs this one
  // in too: it is verified as at load, rather than the form staying until a reload.
  const stateRef = useRef(state);
  stateRef.current = state;
  // Set while this tab's own form or passkey stores the token: they verify it themselves.
  const ownSignIn = useRef(false);
  const storeToken = (token: string, principal?: string | null): void => {
    ownSignIn.current = true;
    try {
      setToken(token, principal ?? null);
    } finally {
      ownSignIn.current = false;
    }
  };
  useEffect(
    () =>
      onTokenChange((token) => {
        const action = gateOnTokenChange(token, stateRef.current, ownSignIn.current);
        if (action === "sign-in-form") {
          setState((current) => (current === "loading" ? current : "unauthenticated"));
        } else if (action === "verify") {
          void verify();
        } else if (action === "judge-drafts" && token !== null) {
          void draftsFollowToken(token, (signal) => apiFetch("/api/auth/verify", { signal }));
        }
      }),
    [],
  );

  useEffect(() => {
    if (state === "unauthenticated") {
      void passkeySignInAvailable().then(setPasskeyAvailable);
    }
  }, [state]);

  async function handlePasskeySignIn(): Promise<void> {
    setFormError(null);
    setPasskeyBusy(true);
    try {
      const { token, principal } = await signInWithPasskey();
      storeToken(token, principal);
      await verify();
    } catch (err) {
      setFormError(describePasskeyError(err));
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function verify(): Promise<void> {
    setState("loading");

    takeHashToken(location, history);

    // Checked until the answer is for the token stored then: a token changed while it was checked
    // (another tab, ignored while loading: gateOnTokenChange) is checked in turn, rather than its
    // operator given the drafts on the strength of the old token's answer.
    for (;;) {
      const token = getToken();
      if (!token) {
        setState("unauthenticated");
        return;
      }

      try {
        await apiFetch("/api/auth/verify");
        if (getToken() !== token) {
          continue;
        }
        // Before the page shows: drafts another operator left at this desk are dropped (draft-owner.ts).
        draftsSignedInAs(getPrincipal());
        setState("authenticated");
      } catch (err) {
        // Changed meanwhile: what failed was the old token's check (cleared: the form, above).
        if (getToken() !== token) {
          continue;
        }
        // apiFetch already clears the stored token on a real 401. A network error or a
        // 5xx doesn't mean the token is invalid — don't force the user back through the
        // login form for what might be a transient blip.
        setState(err instanceof ApiError && err.status === 401 ? "unauthenticated" : "error");
      }
      return;
    }
  }

  function handleSubmit(event: SyntheticEvent): void {
    event.preventDefault();
    setFormError(null);
    const trimmed = inputValue.trim();
    if (!trimmed) {
      return;
    }
    storeToken(trimmed);
    void verify().then(() => {
      if (!getToken()) {
        setFormError("That token was rejected by the server.");
      }
    });
  }

  if (state === "loading") {
    return <div className="token-gate token-gate--loading">Checking authentication...</div>;
  }

  if (state === "error") {
    return (
      <div className="token-gate">
        <div className="token-gate__form">
          <GateBrand subtitle="Couldn't reach the server to verify your access token. Check your connection and try again." />
          <button type="button" onClick={() => void verify()}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (state === "unauthenticated") {
    return (
      <div className="token-gate">
        <form className="token-gate__form" onSubmit={handleSubmit}>
          <GateBrand subtitle="Sign in to control your Behringer WING." />
          {passkeyAvailable && (
            <>
              <button type="button" onClick={() => void handlePasskeySignIn()} disabled={passkeyBusy}>
                {passkeyBusy ? "Waiting for passkey..." : "Sign in with a passkey"}
              </button>
              <p className="token-gate__separator">or</p>
            </>
          )}
          <label className="token-gate__field">
            Access token
            <span className="token-gate__hint" id="token-gate-hint">
              Shown in the server startup banner, or printed by <code>wing-mcp-server --print-token</code>.
            </span>
            <input
              type="password"
              value={inputValue}
              onChange={(event) => setInputValue(event.target.value)}
              placeholder="Bearer token"
              aria-label="Access token"
              aria-describedby="token-gate-hint"
              autoComplete="current-password"
              autoFocus
            />
          </label>
          <button type="submit">Connect</button>
          {formError && <p className="error">{formError}</p>}
        </form>
      </div>
    );
  }

  return <>{children}</>;
}
