import { useState, type FormEvent } from 'react';
import { KeyRound, LoaderCircle, ShieldCheck } from 'lucide-react';
import { api } from '../services/api';

interface Props {
  mode: 'setup' | 'login';
  onAuthenticated: () => void;
}

export default function AuthScreen({ mode, onAuthenticated }: Props) {
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const isSetup = mode === 'setup';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isSetup && password !== confirmation) {
      setError('The passwords do not match.');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      if (isSetup) await api.setupAdmin(password);
      else await api.login(password);
      onAuthenticated();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="auth-screen">
      <section className="auth-card" aria-labelledby="auth-title">
        <span className="auth-icon">{isSetup ? <ShieldCheck size={22} /> : <KeyRound size={21} />}</span>
        <span className="auth-eyebrow">{isSetup ? 'LOCAL ADMINISTRATOR' : 'PRIVATE ACCESS'}</span>
        <h1 id="auth-title">{isSetup ? 'Secure your camera space.' : 'Welcome back.'}</h1>
        <p>{isSetup ? 'Create an administrator password to protect camera settings and live streams.' : 'Sign in to continue to your private camera dashboard.'}</p>
        <form onSubmit={submit}>
          <label>
            Administrator password
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete={isSetup ? 'new-password' : 'current-password'}
              minLength={isSetup ? 12 : 1}
              maxLength={1024}
              required
              autoFocus
            />
          </label>
          {isSetup && (
            <label>
              Confirm password
              <input
                type="password"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                autoComplete="new-password"
                minLength={12}
                maxLength={1024}
                required
              />
            </label>
          )}
          {error && <div className="form-error" role="alert">{error}</div>}
          <button className="button button-primary auth-submit" type="submit" disabled={submitting}>
            {submitting ? <LoaderCircle className="spin" size={16} /> : <KeyRound size={16} />}
            {submitting ? 'Please wait…' : isSetup ? 'Create administrator password' : 'Sign in'}
          </button>
        </form>
        {isSetup && <span className="auth-note">Initial setup is available from this computer only. Use at least 12 characters.</span>}
      </section>
    </div>
  );
}
