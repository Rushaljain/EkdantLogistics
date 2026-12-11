import React, { useState } from 'react';
import { Boxes, Eye, EyeOff, Lock, LogIn, Mail, AlertCircle } from 'lucide-react';
import { authenticateUser } from '../utils/authStore.ts';

interface LoginScreenProps {
  onAuthenticated?: () => void;
}

export function LoginScreen({ onAuthenticated }: LoginScreenProps): React.JSX.Element {
  const [username, setUsername] = useState<string>('');
  const [password, setPassword] = useState<string>('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      const res = await authenticateUser(username, password);
      if (!res.ok) {
        setErrorMsg(res.error);
        return;
      }
      onAuthenticated?.();
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-app text-content-primary flex items-center justify-center p-4 font-sans">
      <div className="w-full max-w-sm bg-surface border border-divider rounded-2xl shadow-xl overflow-hidden">
        {/* Top Brand Banner */}
        <div className="px-6 py-5 bg-surface-secondary border-b border-divider flex items-center space-x-3">
          <div className="w-10 h-10 rounded-xl bg-brand-primary flex items-center justify-center shadow-sm shrink-0">
            <Boxes className="w-5 h-5 text-white" />
          </div>
          <div>
            <h1 className="text-base font-bold text-content-primary tracking-tight">
              EKDANT LOGISTICS
            </h1>
            <p className="text-[11px] text-content-secondary font-medium">
              Sign in to continue
            </p>
          </div>
        </div>

        {/* Form Body */}
        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="p-6 space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="login-email" className="block text-xs font-semibold text-content-primary">
              Email Address
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-content-muted absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                id="login-email"
                data-testid="login-username-input"
                type="email"
                autoComplete="email"
                autoFocus
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  setErrorMsg(null);
                }}
                placeholder="name@company.com"
                className="w-full pl-9 pr-3 py-2 rounded-lg bg-input-bg border border-divider text-xs text-content-primary placeholder:text-content-muted focus:outline-none focus:border-brand-primary focus:ring-1 focus:ring-action-ring"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-password" className="block text-xs font-semibold text-content-primary">
              Password
            </label>
            <div className="relative">
              <Lock className="w-4 h-4 text-content-muted absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                id="login-password"
                data-testid="login-password-input"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setErrorMsg(null);
                }}
                placeholder="Enter your password"
                className="w-full pl-9 pr-9 py-2 rounded-lg bg-input-bg border border-divider text-xs text-content-primary placeholder:text-content-muted focus:outline-none focus:border-brand-primary focus:ring-1 focus:ring-action-ring"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-content-muted hover:text-content-primary cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {errorMsg && (
            <div
              role="alert"
              data-testid="login-error-banner"
              className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs flex items-center space-x-2"
            >
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          <button
            type="submit"
            data-testid="login-submit-btn"
            disabled={isSubmitting}
            className="w-full py-2.5 px-4 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-white text-xs font-semibold flex items-center justify-center space-x-2 shadow-sm transition-colors cursor-pointer disabled:opacity-60"
          >
            <LogIn className="w-4 h-4" />
            <span>{isSubmitting ? 'Signing in...' : 'Sign In'}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
