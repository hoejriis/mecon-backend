import { useEffect, useRef, useState, type FormEvent } from 'react';
import { LOGIN_CODE_LENGTH } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { Header } from './Header';
import { SkipLink } from './SkipLink';

export function LoginScreen() {
  const { loginPhase, loginMessage, submitEmail, restartLogin } = useAuth();
  const [email, setEmail] = useState('');

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (email.trim()) void submitEmail(email);
  };

  const waiting = loginPhase === 'waiting';
  const codeStep = loginPhase === 'code' || loginPhase === 'confirming';
  return (
    <div className="shell">
      <SkipLink />
      <Header />
      <main className="content login" id="main" tabIndex={-1}>
        <h1>Sign in</h1>
        {waiting ? (
          <div className="state state-empty" role="status">
            <p className="state-title">Check your email</p>
            <p className="state-body">
              If this address has an account, a sign-in link is on its way. Open the link and approve
              the sign-in, then return here and type the code the page shows.
            </p>
            <button type="button" className="btn btn-secondary" onClick={restartLogin}>
              Use a different address
            </button>
          </div>
        ) : codeStep ? (
          <CodeStep />
        ) : loginPhase === 'ended' ? (
          <div className="login-form">
            <p className="notice" role="alert">
              {loginMessage}
            </p>
            <button type="button" className="btn" onClick={restartLogin}>
              Start again
            </button>
          </div>
        ) : (
          <form onSubmit={onSubmit} className="login-form">
            {loginPhase === 'expired' && loginMessage && (
              <p className="notice" role="alert">
                {loginMessage}
              </p>
            )}
            {loginPhase === 'error' && loginMessage && (
              <p className="notice" role="alert">
                {loginMessage}
              </p>
            )}
            <label htmlFor="login-email">Email address</label>
            <input
              id="login-email"
              type="email"
              autoComplete="email"
              inputMode="email"
              required
              maxLength={254}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <button type="submit" className="btn" disabled={loginPhase === 'sending'}>
              {loginPhase === 'sending' ? 'Sending…' : 'Email me a sign-in link'}
            </button>
            <p className="state-body">
              If this address has an account, a sign-in link is on its way.
            </p>
          </form>
        )}
      </main>
    </div>
  );
}

/** The confirmation code the approved link's page shows, typed into this Reader. */
function CodeStep() {
  const { loginPhase, loginMessage, codeAttemptsLeft, codeRetryAt, submitCode, restartLogin } = useAuth();
  const [code, setCode] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const confirming = loginPhase === 'confirming';
  const throttled = codeRetryAt !== null;

  useEffect(() => {
    input.current?.focus();
  }, []);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (code.trim() && !confirming && !throttled) void submitCode(code);
  };

  return (
    <form onSubmit={onSubmit} className="login-form" noValidate>
      <p className="state-title">Enter the code</p>
      <p className="state-body" id="login-code-help">
        The sign-in was approved. Type the {LOGIN_CODE_LENGTH}-character code shown on the page the
        link opened. Upper or lower case both work.
      </p>
      {loginMessage && (
        <p className="notice" role="alert">
          {loginMessage}
        </p>
      )}
      <label htmlFor="login-code">Confirmation code</label>
      <input
        id="login-code"
        ref={input}
        className="login-code"
        type="text"
        name="one-time-code"
        autoComplete="one-time-code"
        inputMode="text"
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        required
        maxLength={32}
        aria-describedby="login-code-help"
        aria-invalid={codeAttemptsLeft !== null ? true : undefined}
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
      <button type="submit" className="btn" disabled={confirming || throttled}>
        {confirming ? 'Checking…' : 'Sign in'}
      </button>
      <button type="button" className="btn btn-secondary" onClick={restartLogin}>
        Start again
      </button>
    </form>
  );
}
