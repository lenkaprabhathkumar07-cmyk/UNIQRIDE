import React, { useCallback, useEffect, useState } from 'react';
import { signInWithPopup } from 'firebase/auth';
import { Eye, EyeOff, Lock, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../lib/client-utils.ts';
import { auth, googleAuthProvider } from '../lib/firebase.ts';
import { signOutSupabase } from '../lib/supabase.ts';

export interface AdminSession {
  token: string;
  email: string;
  fullName?: string;
  isOwner: boolean;
}

interface AdminLoginPageProps {
  onLoginSuccess: (session: AdminSession) => void;
  initialNotice?: string | null;
}

export default function AdminLoginPage({
  onLoginSuccess,
  initialNotice = null,
}: AdminLoginPageProps) {
  const [authStatus, setAuthStatus] = useState<{
    needsOwnerSetup: boolean;
    hasEnvCredentials: boolean;
  } | null>(null);

  // 3-Credential Admin Login state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginPin, setLoginPin] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showPin, setShowPin] = useState(false);

  // First-Run System Owner Setup state
  const [setupName, setSetupName] = useState('UNIQRIDE System Owner');
  const [setupEmail, setSetupEmail] = useState('');
  const [setupPassword, setSetupPassword] = useState('');
  const [setupConfirmPassword, setSetupConfirmPassword] = useState('');
  const [setupPin, setSetupPin] = useState('');
  const [setupConfirmPin, setSetupConfirmPin] = useState('');

  // System Owner PIN Reset recovery state
  const [showOwnerPinRecovery, setShowOwnerPinRecovery] = useState(false);
  const [recoveryTargetEmail, setRecoveryTargetEmail] = useState('');
  const [recoveryNewPin, setRecoveryNewPin] = useState('');
  const [recoveryConfirmPin, setRecoveryConfirmPin] = useState('');
  const [recoveryNewPassword, setRecoveryNewPassword] = useState('');

  const [authError, setAuthError] = useState<string | null>(null);
  const [authSuccess, setAuthSuccess] = useState<string | null>(initialNotice);
  const [authLoading, setAuthLoading] = useState(false);

  useEffect(() => {
    if (initialNotice) {
      setAuthSuccess(initialNotice);
    }
  }, [initialNotice]);

  const refreshAuthStatus = useCallback(() => {
    void apiFetch<{ needsOwnerSetup: boolean; hasEnvCredentials: boolean }>('/api/admin/auth-status')
      .then(setAuthStatus)
      .catch((err: unknown) => {
        setAuthError(
          err instanceof Error ? err.message : 'Unable to reach UNIQRIDE Admin API.'
        );
      });
  }, []);

  useEffect(() => {
    refreshAuthStatus();
  }, [refreshAuthStatus]);

  const handleAdminLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthSuccess(null);

    if (!/^\d{4}$/.test(loginPin.trim())) {
      setAuthError('Security PIN must be exactly 4 numeric digits.');
      return;
    }

    setAuthLoading(true);
    try {
      const res = await apiFetch<{
        token: string;
        admin: { email: string; fullName?: string; isOwner?: boolean };
      }>('/api/admin/login', {
        method: 'POST',
        body: JSON.stringify({
          email: loginEmail.trim(),
          password: loginPassword,
          pin: loginPin.trim(),
        }),
      });
      setLoginPassword('');
      setLoginPin('');
      setShowPassword(false);
      setShowPin(false);
      setShowOwnerPinRecovery(false);
      void signOutSupabase();
      onLoginSuccess({
        token: res.token,
        email: res.admin.email,
        fullName: res.admin.fullName,
        isOwner: Boolean(res.admin.isOwner),
      });
    } catch (err: unknown) {
      setLoginPin('');
      setAuthError(err instanceof Error ? err.message : 'Admin authentication failed.');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleOwnerSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthSuccess(null);

    if (setupPassword.length < 8) {
      setAuthError('Admin password must be at least 8 characters long.');
      return;
    }
    if (setupPassword !== setupConfirmPassword) {
      setAuthError('Admin passwords do not match.');
      return;
    }
    if (!/^\d{4}$/.test(setupPin.trim())) {
      setAuthError('Security PIN must be exactly 4 numeric digits.');
      return;
    }
    if (setupPin.trim() !== setupConfirmPin.trim()) {
      setAuthError('Security PIN confirmation does not match.');
      return;
    }

    setAuthLoading(true);
    try {
      const res = await apiFetch<{
        token: string;
        admin: { email: string; fullName?: string; isOwner?: boolean };
      }>('/api/admin/owner-setup', {
        method: 'POST',
        body: JSON.stringify({
          fullName: setupName.trim(),
          email: setupEmail.trim(),
          password: setupPassword,
          pin: setupPin.trim(),
        }),
      });
      setSetupPassword('');
      setSetupConfirmPassword('');
      setSetupPin('');
      setSetupConfirmPin('');
      refreshAuthStatus();
      void signOutSupabase();
      onLoginSuccess({
        token: res.token,
        email: res.admin.email,
        fullName: res.admin.fullName,
        isOwner: Boolean(res.admin.isOwner),
      });
    } catch (err: unknown) {
      setSetupPin('');
      setSetupConfirmPin('');
      setAuthError(err instanceof Error ? err.message : 'System Owner initialization failed.');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleOwnerRecoveryPinReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthSuccess(null);

    if (!/^\d{4}$/.test(recoveryNewPin.trim())) {
      setAuthError('New Security PIN must be exactly 4 numeric digits.');
      return;
    }
    if (recoveryNewPin.trim() !== recoveryConfirmPin.trim()) {
      setAuthError('New Security PIN confirmation does not match.');
      return;
    }
    if (recoveryNewPassword && recoveryNewPassword.length < 8) {
      setAuthError('New Admin password must be at least 8 characters long.');
      return;
    }

    setAuthLoading(true);
    try {
      const result = await signInWithPopup(auth, googleAuthProvider);
      const idToken = await result.user.getIdToken();
      const res = await apiFetch<{ ok: boolean; message?: string }>('/api/admin/owner/reset-pin', {
        method: 'POST',
        body: JSON.stringify({
          idToken,
          targetEmail: recoveryTargetEmail.trim() || undefined,
          newPin: recoveryNewPin.trim(),
          newPassword: recoveryNewPassword || undefined,
        }),
      });
      setRecoveryNewPin('');
      setRecoveryConfirmPin('');
      setRecoveryNewPassword('');
      setShowOwnerPinRecovery(false);
      setAuthSuccess(
        res.message || 'Security PIN reset by System Owner. Sign in with your 3 credentials.'
      );
    } catch (err: unknown) {
      setRecoveryNewPin('');
      setRecoveryConfirmPin('');
      setAuthError(err instanceof Error ? err.message : 'System Owner PIN reset failed.');
    } finally {
      setAuthLoading(false);
    }
  };

  const needsOwnerSetup = Boolean(authStatus?.needsOwnerSetup);

  return (
    <div className="min-h-screen bg-[#F6F9F7] lg:grid lg:grid-cols-12">
      {/* Desktop Left Brand & Architecture Panel (Dark Green) */}
      <aside className="hidden lg:flex lg:col-span-5 xl:col-span-5 bg-[#061A13] text-white flex-col justify-between p-10 xl:p-14 relative overflow-hidden">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_20%_15%,rgba(16,185,129,0.16),transparent_48%),radial-gradient(circle_at_85%_85%,rgba(16,185,129,0.10),transparent_45%)]"
        />

        <div className="relative z-10 flex items-center gap-3.5">
          <img
            src="/src/assets/images/uniqride_assistant_avatar_1795865083036.jpg"
            alt="UNIQRIDE"
            referrerPolicy="no-referrer"
            className="w-11 h-11 rounded-xl object-cover ring-1 ring-white/20"
          />
          <div>
            <span className="font-display text-xl font-bold tracking-tight text-white">
              UNIQRIDE
            </span>
            <p className="text-xs text-emerald-200/80 tracking-wide">
              Campus EV Mobility Console
            </p>
          </div>
        </div>

        <div className="relative z-10 space-y-8 my-auto py-8 max-w-md">
          <div className="space-y-4">
            <h2
              className="font-display text-3xl xl:text-4xl font-bold tracking-tight text-white leading-[1.15]"
              style={{ textWrap: 'balance' }}
            >
              Private Admin Dispatch &amp; Operations
            </h2>
            <p className="text-sm xl:text-[15px] text-emerald-100/80 leading-relaxed">
              Manage student verification, manual UPI approvals, EV bike driver dispatch, and live
              safety alerts from one protected console.
            </p>
          </div>

          <div className="border-t border-white/10 pt-6 space-y-5">
            <div>
              <h3 className="text-sm font-semibold text-white">
                Three-Credential Verification
              </h3>
              <p className="text-xs text-emerald-100/70 mt-1 leading-relaxed">
                Access requires your Admin Email, Password, and a separate 4-digit numeric Security
                PIN.
              </p>
            </div>
            <div>
              <h3 className="text-sm font-semibold text-white">
                Restricted Owner Provisioning
              </h3>
              <p className="text-xs text-emerald-100/70 mt-1 leading-relaxed">
                No public Admin signup. Account creation and PIN resets are restricted to the
                authorized system owner.
              </p>
            </div>
          </div>
        </div>

        <p className="relative z-10 text-xs text-emerald-200/60">
          UNIQRIDE Operations · Protected Administrative Access
        </p>
      </aside>

      {/* Right Authentication Workspace (Crisp White) */}
      <main className="lg:col-span-7 xl:col-span-7 flex flex-col justify-center items-center p-5 sm:p-8 md:p-12 min-h-screen">
        <div className="w-full max-w-[440px] space-y-6">
          {/* Mobile & Tablet Dark-Green Brand Header */}
          <div className="lg:hidden bg-[#061A13] text-white rounded-2xl p-5 flex items-center gap-3.5 shadow-lg">
            <img
              src="/src/assets/images/uniqride_assistant_avatar_1795865083036.jpg"
              alt="UNIQRIDE"
              referrerPolicy="no-referrer"
              className="w-11 h-11 rounded-xl object-cover ring-1 ring-white/20 shrink-0"
            />
            <div className="min-w-0">
              <p className="font-display text-lg font-bold tracking-tight text-white">
                UNIQRIDE Admin
              </p>
              <p className="text-xs text-emerald-200/80 truncate">
                Campus EV Mobility Operations
              </p>
            </div>
          </div>

          {/* Primary Login Card */}
          <section className="bg-white border border-emerald-950/10 rounded-2xl p-6 sm:p-8 shadow-[0_20px_50px_-24px_rgba(6,26,19,0.16)] space-y-6">
            <header className="space-y-1.5">
              <div className="hidden lg:flex items-center gap-2.5 pb-1">
                <span className="text-xs font-semibold text-emerald-800 tracking-wide">
                  UNIQRIDE Admin Portal
                </span>
              </div>
              <h1 className="font-display text-2xl font-bold tracking-tight text-[#061A13]">
                {needsOwnerSetup
                  ? 'Initialize System Owner'
                  : showOwnerPinRecovery
                    ? 'Reset Admin Security PIN'
                    : 'Admin Sign In'}
              </h1>
              <p className="text-sm text-slate-600">
                {needsOwnerSetup
                  ? 'Set up the authorized owner email, password, and 4-digit Security PIN.'
                  : showOwnerPinRecovery
                    ? 'Verify system owner identity via Google to set a new 4-digit PIN.'
                    : 'Verify your Admin Email, Password, and 4-digit Security PIN.'}
              </p>
            </header>

            {authError && (
              <div
                role="alert"
                className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-xs font-medium text-red-900 leading-relaxed"
              >
                {authError}
              </div>
            )}

            {authSuccess && (
              <div
                role="status"
                className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-medium text-emerald-900 leading-relaxed"
              >
                {authSuccess}
              </div>
            )}

            {needsOwnerSetup ? (
              <form onSubmit={handleOwnerSetup} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                    Owner Name
                  </label>
                  <input
                    type="text"
                    required
                    value={setupName}
                    onChange={(e) => setSetupName(e.target.value)}
                    placeholder="UNIQRIDE System Owner"
                    className="w-full px-3.5 py-2.5 min-h-[44px] text-sm text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800 transition-shadow"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                    Authorized Owner Email
                  </label>
                  <input
                    type="email"
                    required
                    autoComplete="email"
                    value={setupEmail}
                    onChange={(e) => setSetupEmail(e.target.value)}
                    placeholder="owner@domain.com"
                    className="w-full px-3.5 py-2.5 min-h-[44px] text-sm text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800 transition-shadow"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                    Password (min 8 characters)
                  </label>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      minLength={8}
                      autoComplete="new-password"
                      value={setupPassword}
                      onChange={(e) => setSetupPassword(e.target.value)}
                      placeholder="Create strong password"
                      className="w-full pl-3.5 pr-12 py-2.5 min-h-[44px] text-sm text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800 transition-shadow"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      aria-pressed={showPassword}
                      className="absolute right-1 top-1/2 -translate-y-1/2 w-10 h-10 flex items-center justify-center rounded-lg text-slate-500 hover:text-[#061A13] hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                    Confirm Password
                  </label>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={setupConfirmPassword}
                    onChange={(e) => setSetupConfirmPassword(e.target.value)}
                    placeholder="Re-enter password"
                    className="w-full px-3.5 py-2.5 min-h-[44px] text-sm text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800 transition-shadow"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                      4-Digit Security PIN
                    </label>
                    <div className="relative">
                      <input
                        type={showPin ? 'text' : 'password'}
                        inputMode="numeric"
                        pattern="[0-9]{4}"
                        minLength={4}
                        maxLength={4}
                        required
                        autoComplete="off"
                        value={setupPin}
                        onChange={(e) => setSetupPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                        placeholder="••••"
                        className="w-full pl-3 pr-10 py-2.5 min-h-[44px] text-sm font-mono-tabular tracking-[0.35em] text-center text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPin((prev) => !prev)}
                        aria-label={showPin ? 'Hide security PIN' : 'Show security PIN'}
                        aria-pressed={showPin}
                        className="absolute right-1 top-1/2 -translate-y-1/2 w-9 h-9 flex items-center justify-center rounded-lg text-slate-500 hover:text-[#061A13] hover:bg-slate-100"
                      >
                        {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                      Confirm 4-Digit PIN
                    </label>
                    <input
                      type={showPin ? 'text' : 'password'}
                      inputMode="numeric"
                      pattern="[0-9]{4}"
                      minLength={4}
                      maxLength={4}
                      required
                      autoComplete="off"
                      value={setupConfirmPin}
                      onChange={(e) =>
                        setSetupConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 4))
                      }
                      placeholder="••••"
                      className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono-tabular tracking-[0.35em] text-center text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={authLoading}
                  className="w-full py-3 px-4 rounded-xl bg-[#0B291E] hover:bg-[#061A13] disabled:opacity-60 text-white text-sm font-semibold min-h-[48px] flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <ShieldCheck className="w-4 h-4" />
                  {authLoading ? 'Initializing...' : 'Initialize System Owner & Enter'}
                </button>
              </form>
            ) : showOwnerPinRecovery ? (
              <form onSubmit={handleOwnerRecoveryPinReset} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                    Target Admin Email (optional)
                  </label>
                  <input
                    type="email"
                    value={recoveryTargetEmail}
                    onChange={(e) => setRecoveryTargetEmail(e.target.value)}
                    placeholder="owner@domain.com"
                    className="w-full px-3.5 py-2.5 min-h-[44px] text-sm text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                      New 4-Digit PIN
                    </label>
                    <input
                      type={showPin ? 'text' : 'password'}
                      inputMode="numeric"
                      pattern="[0-9]{4}"
                      minLength={4}
                      maxLength={4}
                      required
                      autoComplete="off"
                      value={recoveryNewPin}
                      onChange={(e) =>
                        setRecoveryNewPin(e.target.value.replace(/\D/g, '').slice(0, 4))
                      }
                      placeholder="••••"
                      className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono-tabular tracking-[0.35em] text-center text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                      Confirm New PIN
                    </label>
                    <input
                      type={showPin ? 'text' : 'password'}
                      inputMode="numeric"
                      pattern="[0-9]{4}"
                      minLength={4}
                      maxLength={4}
                      required
                      autoComplete="off"
                      value={recoveryConfirmPin}
                      onChange={(e) =>
                        setRecoveryConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 4))
                      }
                      placeholder="••••"
                      className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono-tabular tracking-[0.35em] text-center text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#061A13] mb-1.5">
                    New Password (optional, min 8 characters)
                  </label>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      minLength={8}
                      autoComplete="new-password"
                      value={recoveryNewPassword}
                      onChange={(e) => setRecoveryNewPassword(e.target.value)}
                      placeholder="Leave blank to keep existing password"
                      className="w-full pl-3.5 pr-12 py-2.5 min-h-[44px] text-sm text-[#061A13] bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      aria-pressed={showPassword}
                      className="absolute right-1 top-1/2 -translate-y-1/2 w-10 h-10 flex items-center justify-center rounded-lg text-slate-500 hover:text-[#061A13] hover:bg-slate-100"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={authLoading}
                  className="w-full py-3 px-4 rounded-xl bg-[#0B291E] hover:bg-[#061A13] disabled:opacity-60 text-white text-sm font-semibold min-h-[48px] transition-colors cursor-pointer"
                >
                  {authLoading ? 'Verifying System Owner...' : 'Verify System Owner & Reset PIN'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowOwnerPinRecovery(false);
                    setAuthError(null);
                  }}
                  className="w-full py-2 text-xs font-semibold text-emerald-900 hover:underline cursor-pointer"
                >
                  Back to Admin Sign In
                </button>
              </form>
            ) : (
              <form onSubmit={handleAdminLogin} className="space-y-4">
                <div>
                  <label
                    htmlFor="admin-email"
                    className="block text-xs font-semibold text-[#061A13] mb-1.5"
                  >
                    Admin Email
                  </label>
                  <input
                    id="admin-email"
                    type="email"
                    required
                    autoComplete="email"
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    placeholder="admin@uniqride.in"
                    className="w-full px-3.5 py-2.5 min-h-[46px] text-sm text-[#061A13] bg-white border border-slate-300 rounded-xl placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800 transition-shadow"
                  />
                </div>

                <div>
                  <label
                    htmlFor="admin-password"
                    className="block text-xs font-semibold text-[#061A13] mb-1.5"
                  >
                    Password
                  </label>
                  <div className="relative">
                    <input
                      id="admin-password"
                      type={showPassword ? 'text' : 'password'}
                      required
                      autoComplete="current-password"
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      placeholder="Enter your admin password"
                      className="w-full pl-3.5 pr-20 py-2.5 min-h-[46px] text-sm text-[#061A13] bg-white border border-slate-300 rounded-xl placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800 transition-shadow"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      aria-pressed={showPassword}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 h-9 px-2.5 inline-flex items-center gap-1.5 rounded-lg text-xs font-medium text-slate-600 hover:text-[#061A13] hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800 cursor-pointer"
                    >
                      {showPassword ? (
                        <>
                          <EyeOff className="w-4 h-4" />
                          <span>Hide</span>
                        </>
                      ) : (
                        <>
                          <Eye className="w-4 h-4" />
                          <span>Show</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label
                      htmlFor="admin-pin"
                      className="block text-xs font-semibold text-[#061A13]"
                    >
                      4-Digit Security PIN
                    </label>
                    <span className="text-[11px] text-slate-500">4 numeric digits</span>
                  </div>
                  <div className="relative">
                    <input
                      id="admin-pin"
                      type={showPin ? 'text' : 'password'}
                      inputMode="numeric"
                      pattern="[0-9]{4}"
                      minLength={4}
                      maxLength={4}
                      required
                      autoComplete="off"
                      value={loginPin}
                      onChange={(e) => setLoginPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                      placeholder="••••"
                      className="w-full pl-3.5 pr-20 py-2.5 min-h-[46px] text-base font-mono-tabular tracking-[0.45em] text-[#061A13] bg-white border border-slate-300 rounded-xl placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-800 focus:border-emerald-800 transition-shadow"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPin((prev) => !prev)}
                      aria-label={showPin ? 'Hide security PIN' : 'Show security PIN'}
                      aria-pressed={showPin}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 h-9 px-2.5 inline-flex items-center gap-1.5 rounded-lg text-xs font-medium text-slate-600 hover:text-[#061A13] hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800 cursor-pointer"
                    >
                      {showPin ? (
                        <>
                          <EyeOff className="w-4 h-4" />
                          <span>Hide</span>
                        </>
                      ) : (
                        <>
                          <Eye className="w-4 h-4" />
                          <span>Show</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                <div className="pt-1">
                  <button
                    type="submit"
                    disabled={authLoading}
                    className="w-full py-3 px-4 rounded-xl bg-[#0B291E] hover:bg-[#061A13] disabled:opacity-60 text-white text-sm font-semibold min-h-[48px] flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer"
                  >
                    <Lock className="w-4 h-4" />
                    {authLoading ? 'Verifying Credentials...' : 'Secure Admin Login'}
                  </button>
                </div>

                {!authStatus?.hasEnvCredentials && (
                  <div className="pt-1 text-center">
                    <button
                      type="button"
                      onClick={() => {
                        setShowOwnerPinRecovery(true);
                        setAuthError(null);
                        setAuthSuccess(null);
                      }}
                      className="text-xs font-medium text-emerald-900 hover:underline cursor-pointer"
                    >
                      System Owner: Reset Security PIN
                    </button>
                  </div>
                )}
              </form>
            )}

            <div className="border-t border-slate-100 pt-4 text-center">
              <p className="text-[11px] text-slate-500">
                Authorized System Owner Only · No Public Admin Signup
              </p>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
