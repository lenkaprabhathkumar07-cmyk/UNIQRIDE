import React, { useCallback, useEffect, useState } from 'react';
import { signInWithPopup } from 'firebase/auth';
import { Lock, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../lib/client-utils.ts';
import { auth, googleAuthProvider } from '../lib/firebase.ts';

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
      .catch(() => {});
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
      setShowOwnerPinRecovery(false);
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
    <div className="min-h-screen bg-[#061A13] flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-2xl p-6 md:p-8 shadow-2xl space-y-5">
        <div className="flex items-center gap-3">
          <img
            src="/src/assets/images/uniqride_assistant_avatar_1795865083036.jpg"
            alt="UNIQRIDE"
            referrerPolicy="no-referrer"
            className="w-11 h-11 rounded-xl object-cover"
          />
          <div>
            <h1 className="font-display text-xl font-bold text-emerald-950">UNIQRIDE Admin Login</h1>
            <p className="text-xs text-slate-600">
              {needsOwnerSetup
                ? 'System Owner Initialization'
                : showOwnerPinRecovery
                  ? 'System Owner Security PIN Reset'
                  : '3-Factor Admin Authentication'}
            </p>
          </div>
        </div>

        {authError && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-900">
            {authError}
          </div>
        )}

        {authSuccess && (
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
            {authSuccess}
          </div>
        )}

        {needsOwnerSetup ? (
          <form onSubmit={handleOwnerSetup} className="space-y-3">
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-[11px] text-emerald-900">
              First-run setup: Only the authorized system owner can initialize the primary Admin
              credentials.
            </div>
            <div>
              <label className="block text-xs font-semibold text-emerald-950 mb-1">Owner Name</label>
              <input
                type="text"
                required
                value={setupName}
                onChange={(e) => setSetupName(e.target.value)}
                placeholder="UNIQRIDE System Owner"
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-emerald-950 mb-1">
                Authorized Owner Email
              </label>
              <input
                type="email"
                required
                autoComplete="email"
                value={setupEmail}
                onChange={(e) => setSetupEmail(e.target.value)}
                placeholder="owner@domain.com"
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-emerald-950 mb-1">
                Admin Password (min 8 characters)
              </label>
              <input
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                value={setupPassword}
                onChange={(e) => setSetupPassword(e.target.value)}
                placeholder="Enter strong password..."
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-emerald-950 mb-1">
                Confirm Admin Password
              </label>
              <input
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                value={setupConfirmPassword}
                onChange={(e) => setSetupConfirmPassword(e.target.value)}
                placeholder="Re-enter password..."
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-emerald-950 mb-1">
                  4-Digit Security PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]{4}"
                  minLength={4}
                  maxLength={4}
                  required
                  autoComplete="off"
                  value={setupPin}
                  onChange={(e) => setSetupPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  placeholder="••••"
                  className="w-full px-3.5 py-2.5 text-sm font-mono-tabular tracking-[0.35em] text-center border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-emerald-950 mb-1">
                  Confirm 4-Digit PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]{4}"
                  minLength={4}
                  maxLength={4}
                  required
                  autoComplete="off"
                  value={setupConfirmPin}
                  onChange={(e) => setSetupConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  placeholder="••••"
                  className="w-full px-3.5 py-2.5 text-sm font-mono-tabular tracking-[0.35em] text-center border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={authLoading}
              className="w-full py-2.5 px-4 rounded-xl bg-[#0B291E] hover:bg-emerald-900 text-white text-sm font-semibold min-h-[44px] flex items-center justify-center gap-2"
            >
              <ShieldCheck className="w-4 h-4" />
              {authLoading ? 'Initializing...' : 'Initialize System Owner & Enter'}
            </button>
          </form>
        ) : showOwnerPinRecovery ? (
          <form onSubmit={handleOwnerRecoveryPinReset} className="space-y-3">
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-[11px] text-slate-700">
              Only the authorized System Owner can reset an Admin Security PIN using verified Google
              owner authentication.
            </div>
            <div>
              <label className="block text-xs font-semibold text-emerald-950 mb-1">
                Target Admin Email (optional, defaults to owner)
              </label>
              <input
                type="email"
                value={recoveryTargetEmail}
                onChange={(e) => setRecoveryTargetEmail(e.target.value)}
                placeholder="admin@domain.com"
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-emerald-950 mb-1">
                  New 4-Digit PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]{4}"
                  minLength={4}
                  maxLength={4}
                  required
                  autoComplete="off"
                  value={recoveryNewPin}
                  onChange={(e) => setRecoveryNewPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  placeholder="••••"
                  className="w-full px-3.5 py-2.5 text-sm font-mono-tabular tracking-[0.35em] text-center border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-emerald-950 mb-1">
                  Confirm New PIN
                </label>
                <input
                  type="password"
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
                  className="w-full px-3.5 py-2.5 text-sm font-mono-tabular tracking-[0.35em] text-center border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold text-emerald-950 mb-1">
                New Password (optional, min 8 characters)
              </label>
              <input
                type="password"
                minLength={8}
                autoComplete="new-password"
                value={recoveryNewPassword}
                onChange={(e) => setRecoveryNewPassword(e.target.value)}
                placeholder="Leave blank to keep existing password"
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
              />
            </div>
            <button
              type="submit"
              disabled={authLoading}
              className="w-full py-2.5 px-4 rounded-xl bg-[#0B291E] hover:bg-emerald-900 text-white text-sm font-semibold min-h-[44px]"
            >
              {authLoading ? 'Verifying System Owner...' : 'Verify System Owner & Reset PIN'}
            </button>
            <button
              type="button"
              onClick={() => {
                setShowOwnerPinRecovery(false);
                setAuthError(null);
              }}
              className="w-full py-2 text-xs font-medium text-slate-600 hover:text-emerald-950"
            >
              Back to Admin Sign In
            </button>
          </form>
        ) : (
          <form onSubmit={handleAdminLogin} className="space-y-3.5">
            <div>
              <label className="block text-xs font-semibold text-emerald-950 mb-1">
                1. Admin Email
              </label>
              <input
                type="email"
                required
                autoComplete="email"
                value={loginEmail}
                onChange={(e) => setLoginEmail(e.target.value)}
                placeholder="admin@domain.com"
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-emerald-950 mb-1">
                2. Admin Password
              </label>
              <input
                type="password"
                required
                autoComplete="current-password"
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                placeholder="Enter admin password..."
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-emerald-950 mb-1">
                3. 4-Digit Security PIN
              </label>
              <input
                type="password"
                inputMode="numeric"
                pattern="[0-9]{4}"
                minLength={4}
                maxLength={4}
                required
                autoComplete="off"
                value={loginPin}
                onChange={(e) => setLoginPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                placeholder="••••"
                className="w-full px-3.5 py-2.5 text-sm font-mono-tabular tracking-[0.4em] text-center border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700"
              />
            </div>
            <button
              type="submit"
              disabled={authLoading}
              className="w-full py-2.5 px-4 rounded-xl bg-[#0B291E] hover:bg-emerald-900 text-white text-sm font-semibold min-h-[44px] flex items-center justify-center gap-2"
            >
              <Lock className="w-4 h-4" />
              {authLoading ? 'Verifying Credentials...' : 'Sign In to Admin Console'}
            </button>

            {!authStatus?.hasEnvCredentials && (
              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={() => {
                    setShowOwnerPinRecovery(true);
                    setAuthError(null);
                    setAuthSuccess(null);
                  }}
                  className="text-xs font-medium text-emerald-800 hover:underline"
                >
                  System Owner: Reset Security PIN
                </button>
              </div>
            )}
          </form>
        )}

        <p className="text-[11px] text-slate-500 text-center">
          Authorized System Owner Only · No Public Admin Signup
        </p>
      </div>
    </div>
  );
}
