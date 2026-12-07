import { useEffect, useState, type ReactNode } from "react";
import { api, errorMessage, type InviteInfo } from "../api/client";
import { Field } from "../components/Field";
import { Icon } from "../components/Icon";
import { LogoMark } from "../components/Logo";
import { refreshBootstrap } from "../state/actions";
import { navigate } from "../lib/router";
import { useStore } from "../state/store";

function AuthShell({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="auth">
      <header className="auth-brand">
        <LogoMark size={22} />
        <span>OpenBot</span>
      </header>
      <main className="auth-main">
        <div className="auth-column">
          <h1 className="auth-title">{title}</h1>
          {subtitle ? <p className="auth-sub">{subtitle}</p> : null}
          {children}
          {footer ? <div className="auth-foot">{footer}</div> : null}
        </div>
      </main>
    </div>
  );
}

function FormError({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
      <Icon name="alert" size={18} />
      <span>{error}</span>
    </div>
  );
}

function Submit({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <button type="submit" className="btn btn-primary btn-lg btn-block auth-submit" disabled={busy}>
      {busy ? <span className="spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

const MIN_PASSWORD = 10;

export function SetupScreen() {
  const [workspaceName, setWorkspaceName] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pwError, setPwError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < MIN_PASSWORD) {
      setPwError(`Use at least ${MIN_PASSWORD} characters.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.setup({ workspaceName: workspaceName.trim(), name: name.trim(), email: email.trim(), password });
      await refreshBootstrap();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <AuthShell
      title="Set up your workspace"
      subtitle="You will be the owner. After this you can invite your team and create AI employees."
    >
      <form onSubmit={submit} noValidate={false}>
        <Field label="Workspace name" help="Usually your company or team name. You can change it later.">
          {(p) => (
            <input {...p} className="input" required value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} placeholder="Northwind" autoFocus />
          )}
        </Field>
        <Field label="Your name">
          {(p) => <input {...p} className="input" required autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="Email">
          {(p) => <input {...p} className="input" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />}
        </Field>
        <Field label="Password" help={pwError ? undefined : `At least ${MIN_PASSWORD} characters.`} error={pwError}>
          {(p) => (
            <input
              {...p}
              className="input"
              type="password"
              required
              autoComplete="new-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setPwError(null);
              }}
            />
          )}
        </Field>
        <FormError error={error} />
        <Submit busy={busy}>Create workspace</Submit>
      </form>
    </AuthShell>
  );
}

export function SignInScreen() {
  const workspaceName = useStore((s) => s.boot?.workspaceName ?? "OpenBot");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login(email.trim(), password);
      await refreshBootstrap();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <AuthShell
      title={`Sign in to ${workspaceName}`}
      footer="New here? Ask a workspace admin for an invite link. Forgot your password? An admin can reset it from the server with openbot reset-password."
    >
      <form onSubmit={submit}>
        <Field label="Email">
          {(p) => (
            <input {...p} className="input" type="email" required autoComplete="email" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
          )}
        </Field>
        <Field label="Password">
          {(p) => (
            <input {...p} className="input" type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          )}
        </Field>
        <FormError error={error} />
        <Submit busy={busy}>Sign in</Submit>
      </form>
    </AuthShell>
  );
}

export function LocalModeScreen() {
  return (
    <AuthShell
      title="Open OpenBot from the desktop app"
      subtitle="This workspace runs on this computer in individual mode. The desktop app signs you in automatically when it opens this window."
    >
      <div className="notice">
        <Icon name="info" size={18} />
        <span>If you opened this address in a browser, close it and start OpenBot from your applications menu instead.</span>
      </div>
    </AuthShell>
  );
}

export function InviteScreen({ token }: { token: string }) {
  const me = useStore((s) => s.me);
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pwError, setPwError] = useState<string | null>(null);

  useEffect(() => {
    api
      .inviteInfo(token)
      .then((i) => {
        setInfo(i);
        if (i.email) setEmail(i.email);
      })
      .catch((err) => setLoadError(errorMessage(err)));
  }, [token]);

  if (me) {
    return (
      <AuthShell title="You are already signed in" subtitle={`You are signed in as ${me.name}. Sign out first to accept this invite with another account.`}>
        <button type="button" className="btn btn-primary btn-lg btn-block auth-submit" onClick={() => navigate("/", { replace: true })}>
          Go to the workspace
        </button>
      </AuthShell>
    );
  }

  if (loadError) {
    return (
      <AuthShell title="This invite link does not work" subtitle={loadError}>
        <p className="help">Ask the person who invited you for a new link. Invite links expire after a while and work only once.</p>
      </AuthShell>
    );
  }

  if (!info) {
    return (
      <AuthShell title="Opening your invite">
        <div className="auth-loading">
          <span className="spinner" aria-hidden="true" /> Checking the link
        </div>
      </AuthShell>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < MIN_PASSWORD) {
      setPwError(`Use at least ${MIN_PASSWORD} characters.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.acceptInvite(token, { name: name.trim(), email: email.trim(), password });
      navigate("/", { replace: true });
      await refreshBootstrap();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <AuthShell title={`Join ${info.workspaceName}`} subtitle="Create your account to start working with your team and its AI employees.">
      <form onSubmit={submit}>
        <Field label="Your name">
          {(p) => <input {...p} className="input" required autoFocus autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="Email" help={info.email ? "This invite is for this email address." : undefined}>
          {(p) => (
            <input
              {...p}
              className="input"
              type="email"
              required
              autoComplete="email"
              value={email}
              readOnly={!!info.email}
              onChange={(e) => setEmail(e.target.value)}
            />
          )}
        </Field>
        <Field label="Password" help={pwError ? undefined : `At least ${MIN_PASSWORD} characters.`} error={pwError}>
          {(p) => (
            <input
              {...p}
              className="input"
              type="password"
              required
              autoComplete="new-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setPwError(null);
              }}
            />
          )}
        </Field>
        <FormError error={error} />
        <Submit busy={busy}>Create account and join</Submit>
      </form>
    </AuthShell>
  );
}
