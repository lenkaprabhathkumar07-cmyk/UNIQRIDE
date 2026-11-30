import React, { useCallback, useEffect, useRef, useState } from 'react';
import { signInWithPopup } from 'firebase/auth';
import {
  Bike,
  CheckCircle2,
  Clock,
  KeyRound,
  LogOut,
  MapPin,
  Navigation,
  Power,
  Upload,
} from 'lucide-react';
import { apiFetch, compressImageFile, getWsUrl } from '../lib/client-utils.ts';
import { auth, googleAuthProvider } from '../lib/firebase.ts';
import { signOutSupabase, supabase, syncSupabaseSession } from '../lib/supabase.ts';

interface DriverState {
  driver: {
    id: number;
    fullName: string;
    phone: string;
    email: string;
    avatarUrl: string | null;
    evBikeModel: string;
    vehicleRegNumber: string;
    approvalStatus: 'pending' | 'approved' | 'rejected';
    isOnline: boolean;
    rejectionReason: string | null;
    totalEarnings: number;
    totalRides: number;
  };
  bookings: Array<{
    id: number;
    bookingCode: string;
    studentName: string;
    studentPhone: string;
    collegeName: string;
    pickupAddress: string;
    dropAddress: string;
    rideDate: string;
    pickupTime: string;
    status: string;
  }>;
  rideHistory: Array<{
    id: number;
    pickupAddress: string;
    dropAddress: string;
    rideDate: string;
    pickupTime: string;
    driverPayoutInr: number;
    completedAt: string;
  }>;
}

export default function DriverPortal() {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [token, setToken] = useState<string | null>(null);
  const [state, setState] = useState<DriverState | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Login fields
  const [loginId, setLoginId] = useState('');
  const [loginPass, setLoginPass] = useState('');

  // Registration fields (all 10 required fields)
  const [regForm, setRegForm] = useState({
    fullName: '',
    phone: '',
    email: '',
    password: '',
    evBikeModel: '',
    vehicleRegNumber: '',
    profilePhotoData: '',
    drivingLicenceData: '',
    aadhaarData: '',
    rcDocumentData: '',
    vehiclePhotoData: '',
  });

  // OTP inputs per booking
  const [otpInputs, setOtpInputs] = useState<Record<number, string>>({});

  // Real browser GPS watch state
  const [gpsStatus, setGpsStatus] = useState<string>('Inactive');
  const [lastCoords, setLastCoords] = useState<{ lat: number; lng: number } | null>(null);
  const watchIdRef = useRef<number | null>(null);

  const refreshState = useCallback(async (authToken: string) => {
    try {
      const res = await apiFetch<DriverState>('/api/driver/state', {}, authToken);
      setState(res);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load driver console.';
      if (msg.toLowerCase().includes('unauthorized')) {
        void signOutSupabase();
        setToken(null);
        setState(null);
        setErrorMsg('Your session expired. Please sign in again.');
      } else {
        setErrorMsg(msg);
      }
    }
  }, []);

  // Keep Driver JWT synchronized if Supabase Auth refreshes access token in background
  useEffect(() => {
    if (!supabase || !token) return;
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'TOKEN_REFRESHED' && session?.access_token) {
        setToken(session.access_token);
      }
    });
    return () => {
      sub.subscription.unsubscribe();
    };
  }, [token]);

  // WebSocket live booking notifications (with polling fallback on serverless)
  useEffect(() => {
    if (!token) return;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let unmounted = false;
    let hasEverConnected = false;
    let failedAttempts = 0;

    const startPolling = () => {
      if (pollTimer) return;
      pollTimer = setInterval(() => {
        void refreshState(token);
      }, 12000);
    };

    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const connect = () => {
      if (unmounted) return;
      try {
        ws = new WebSocket(getWsUrl());
      } catch {
        startPolling();
        return;
      }
      ws.onopen = () => {
        failedAttempts = 0;
        ws?.send(JSON.stringify({ type: 'auth', token }));
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'auth:ok') {
            hasEverConnected = true;
            stopPolling();
          } else if (msg.type === 'driver:booking_assigned' || msg.type === 'driver:refresh') {
            void refreshState(token);
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        failedAttempts += 1;
        startPolling();
        if (!unmounted && (hasEverConnected || failedAttempts < 2)) {
          reconnectTimer = setTimeout(connect, hasEverConnected ? 3000 : 4000);
        }
      };
    };
    startPolling();
    connect();
    return () => {
      unmounted = true;
      stopPolling();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [token, refreshState]);

  // Real browser GPS sharing ONLY while a ride is active ('ride_started')
  const activeRide = state?.bookings.find((b) => b.status === 'ride_started') || null;

  useEffect(() => {
    if (!token || !activeRide) {
      if (watchIdRef.current !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      setGpsStatus('Inactive');
      return;
    }

    if (!navigator.geolocation) {
      setGpsStatus('Browser GPS unsupported');
      return;
    }

    setGpsStatus('Requesting location permission...');
    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        setLastCoords({ lat, lng });
        setGpsStatus('Live GPS sharing active');
        void apiFetch(
          '/api/driver/location',
          {
            method: 'POST',
            body: JSON.stringify({
              lat,
              lng,
              heading: pos.coords.heading ?? undefined,
              accuracy: pos.coords.accuracy ?? undefined,
              bookingId: activeRide.id,
            }),
          },
          token
        ).catch(() => {});
      },
      (err) => {
        setGpsStatus(`Location error: ${err.message}`);
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 }
    );

    return () => {
      if (watchIdRef.current !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };
  }, [token, activeRide]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLoading(true);
    try {
      const res = await apiFetch<DriverState & { token: string; refreshToken?: string | null }>(
        '/api/driver/login',
        {
          method: 'POST',
          body: JSON.stringify({ identifier: loginId, password: loginPass }),
        }
      );
      void syncSupabaseSession(res.token, res.refreshToken);
      setToken(res.token);
      setState(res);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Login failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleLogin = async () => {
    setErrorMsg(null);
    setLoading(true);
    try {
      const cred = await signInWithPopup(auth, googleAuthProvider);
      const idToken = await cred.user.getIdToken();
      const res = await apiFetch<DriverState & { token: string }>('/api/driver/firebase-login', {
        method: 'POST',
        body: JSON.stringify({ idToken }),
      });
      setToken(res.token);
      setState(res);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Google Sign-In failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleDocUpload = async (
    field:
      | 'profilePhotoData'
      | 'drivingLicenceData'
      | 'aadhaarData'
      | 'rcDocumentData'
      | 'vehiclePhotoData',
    file: File
  ) => {
    try {
      const uri = await compressImageFile(file);
      setRegForm((f) => ({ ...f, [field]: uri }));
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Invalid file.');
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLoading(true);
    try {
      const res = await apiFetch<DriverState & { token: string; refreshToken?: string | null }>(
        '/api/driver/register',
        {
          method: 'POST',
          body: JSON.stringify(regForm),
        }
      );
      void syncSupabaseSession(res.token, res.refreshToken);
      setToken(res.token);
      setState(res);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Registration failed.');
    } finally {
      setLoading(false);
    }
  };

  const toggleOnline = async () => {
    if (!token || !state) return;
    setErrorMsg(null);
    try {
      await apiFetch(
        '/api/driver/status',
        { method: 'POST', body: JSON.stringify({ isOnline: !state.driver.isOnline }) },
        token
      );
      await refreshState(token);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to toggle status.');
    }
  };

  const respondBooking = async (bookingId: number, action: 'accept' | 'reject') => {
    if (!token) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await apiFetch(
        `/api/driver/bookings/${bookingId}/respond`,
        { method: 'POST', body: JSON.stringify({ action }) },
        token
      );
      setStatusMsg(action === 'accept' ? 'Booking accepted! Student received OTP.' : 'Booking rejected.');
      await refreshState(token);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to respond.');
    }
  };

  const verifyOtpAndStart = async (bookingId: number) => {
    if (!token) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await apiFetch(
        `/api/driver/bookings/${bookingId}/verify-otp`,
        { method: 'POST', body: JSON.stringify({ otp: otpInputs[bookingId] || '' }) },
        token
      );
      setStatusMsg('OTP verified! Ride started and live GPS tracking is active.');
      await refreshState(token);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'OTP verification failed.');
    }
  };

  const completeRide = async (bookingId: number) => {
    if (!token) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await apiFetch(`/api/driver/bookings/${bookingId}/complete`, { method: 'POST' }, token);
      setStatusMsg('Ride completed! Live location sharing stopped and earnings credited.');
      await refreshState(token);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to complete ride.');
    }
  };

  if (!token || !state) {
    return (
      <div className="min-h-screen bg-[#061A13] flex items-center justify-center p-4">
        <div className="w-full max-w-xl bg-white rounded-2xl p-6 md:p-8 shadow-2xl space-y-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <img
                src="/src/assets/images/uniqride_assistant_avatar_1795865083036.jpg"
                alt="UNIQRIDE Driver"
                referrerPolicy="no-referrer"
                className="w-11 h-11 rounded-xl object-cover"
              />
              <div>
                <h1 className="font-display text-xl font-bold text-emerald-950">
                  UNIQRIDE EV Driver Portal
                </h1>
                <p className="text-xs text-slate-600">Electric two-wheeler rider console</p>
              </div>
            </div>
            <div className="flex bg-slate-100 p-1 rounded-xl text-xs font-semibold">
              <button
                type="button"
                onClick={() => {
                  setErrorMsg(null);
                  setMode('login');
                }}
                className={`px-3 py-1.5 rounded-lg ${mode === 'login' ? 'bg-white shadow-sm text-emerald-950' : 'text-slate-600'}`}
              >
                Login
              </button>
              <button
                type="button"
                onClick={() => {
                  setErrorMsg(null);
                  setMode('register');
                }}
                className={`px-3 py-1.5 rounded-lg ${mode === 'register' ? 'bg-white shadow-sm text-emerald-950' : 'text-slate-600'}`}
              >
                Register
              </button>
            </div>
          </div>

          {errorMsg && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-900">
              {errorMsg}
            </div>
          )}

          {mode === 'login' ? (
            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Phone Number or Email
                </label>
                <input
                  type="text"
                  required
                  value={loginId}
                  onChange={(e) => setLoginId(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Password</label>
                <input
                  type="password"
                  required
                  value={loginPass}
                  onChange={(e) => setLoginPass(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl"
                />
              </div>
              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 rounded-xl bg-[#0B291E] text-white text-sm font-semibold min-h-[44px]"
              >
                {loading ? 'Signing in...' : 'Sign In as EV Driver'}
              </button>
              <button
                type="button"
                onClick={() => void handleGoogleLogin()}
                className="w-full py-2.5 rounded-xl border border-slate-300 text-slate-800 text-sm font-semibold min-h-[44px]"
              >
                Sign In with Google
              </button>
            </form>
          ) : (
            <form onSubmit={handleRegister} className="space-y-4 max-h-[70vh] overflow-y-auto pr-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="text"
                  required
                  placeholder="Full Name"
                  value={regForm.fullName}
                  onChange={(e) => setRegForm((f) => ({ ...f, fullName: e.target.value }))}
                  className="px-3 py-2 text-sm border border-slate-300 rounded-xl"
                />
                <input
                  type="tel"
                  required
                  placeholder="Phone Number"
                  value={regForm.phone}
                  onChange={(e) => setRegForm((f) => ({ ...f, phone: e.target.value }))}
                  className="px-3 py-2 text-sm border border-slate-300 rounded-xl"
                />
                <input
                  type="email"
                  required
                  placeholder="Email Address"
                  value={regForm.email}
                  onChange={(e) => setRegForm((f) => ({ ...f, email: e.target.value }))}
                  className="px-3 py-2 text-sm border border-slate-300 rounded-xl"
                />
                <input
                  type="password"
                  required
                  minLength={6}
                  placeholder="Password (min 6 chars)"
                  value={regForm.password}
                  onChange={(e) => setRegForm((f) => ({ ...f, password: e.target.value }))}
                  className="px-3 py-2 text-sm border border-slate-300 rounded-xl"
                />
                <input
                  type="text"
                  required
                  placeholder="EV Bike Model (e.g. Ather 450X)"
                  value={regForm.evBikeModel}
                  onChange={(e) => setRegForm((f) => ({ ...f, evBikeModel: e.target.value }))}
                  className="px-3 py-2 text-sm border border-slate-300 rounded-xl"
                />
                <input
                  type="text"
                  required
                  placeholder="Vehicle Reg No. (e.g. KA01EV1234)"
                  value={regForm.vehicleRegNumber}
                  onChange={(e) => setRegForm((f) => ({ ...f, vehicleRegNumber: e.target.value }))}
                  className="px-3 py-2 text-sm border border-slate-300 rounded-xl uppercase"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                {(
                  [
                    ['profilePhotoData', 'Profile Photo'],
                    ['drivingLicenceData', 'Driving Licence'],
                    ['aadhaarData', 'Aadhaar / Identity Doc'],
                    ['rcDocumentData', 'RC Document'],
                    ['vehiclePhotoData', 'EV Bike Vehicle Photo'],
                  ] as const
                ).map(([key, label]) => (
                  <label
                    key={key}
                    className="flex items-center justify-between px-3 py-2.5 rounded-xl border border-dashed border-emerald-700/40 bg-emerald-50/40 cursor-pointer"
                  >
                    <span className="font-medium text-emerald-950">{label}</span>
                    <span className="inline-flex items-center gap-1 text-emerald-800 font-semibold">
                      <Upload className="w-3.5 h-3.5" />
                      {regForm[key] ? 'Attached ✓' : 'Upload'}
                    </span>
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleDocUpload(key, f);
                      }}
                    />
                  </label>
                ))}
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 rounded-xl bg-[#0B291E] text-white text-sm font-semibold min-h-[44px]"
              >
                {loading ? 'Submitting Application...' : 'Submit EV Driver Registration'}
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F4F7F5] flex flex-col">
      <header className="bg-[#0B291E] text-white px-4 md:px-8 h-16 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Bike className="w-6 h-6 text-emerald-400" />
          <div>
            <h1 className="font-display text-base font-bold">{state.driver.fullName}</h1>
            <p className="text-xs text-emerald-200/80">
              {state.driver.evBikeModel} · {state.driver.vehicleRegNumber}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {state.driver.approvalStatus === 'approved' && (
            <button
              type="button"
              onClick={() => void toggleOnline()}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 min-h-[40px] ${
                state.driver.isOnline
                  ? 'bg-emerald-500 text-emerald-950'
                  : 'bg-white/15 text-white'
              }`}
            >
              <Power className="w-3.5 h-3.5" />
              {state.driver.isOnline ? 'Online' : 'Offline'}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void signOutSupabase();
              setToken(null);
              setState(null);
            }}
            className="p-2 rounded-xl hover:bg-white/10"
            title="Sign Out"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto p-4 md:p-6 space-y-6">
        {errorMsg && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-900">
            {errorMsg}
          </div>
        )}
        {statusMsg && (
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
            {statusMsg}
          </div>
        )}

        {state.driver.approvalStatus !== 'approved' ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center space-y-3">
            <Clock className="w-10 h-10 text-amber-600 mx-auto" />
            <h2 className="font-display text-lg font-bold text-emerald-950">
              {state.driver.approvalStatus === 'pending'
                ? 'Waiting for Admin Approval'
                : 'Application Rejected'}
            </h2>
            <p className="text-sm text-slate-600 max-w-md mx-auto">
              {state.driver.approvalStatus === 'pending'
                ? 'Your profile, driving licence, Aadhaar, RC, and EV bike photos are under Admin review. You can go online and receive rides once approved.'
                : state.driver.rejectionReason || 'Your application was rejected by Admin.'}
            </p>
          </div>
        ) : (
          <>
            {/* Earnings & Stats */}
            <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
              <div className="bg-white border border-slate-200 rounded-xl p-4">
                <p className="text-xs text-slate-500">Total Earnings</p>
                <p className="font-mono-tabular text-2xl font-bold text-emerald-950 mt-1">
                  ₹{state.driver.totalEarnings}
                </p>
              </div>
              <div className="bg-white border border-slate-200 rounded-xl p-4">
                <p className="text-xs text-slate-500">Completed EV Rides</p>
                <p className="font-mono-tabular text-2xl font-bold text-emerald-950 mt-1">
                  {state.driver.totalRides}
                </p>
              </div>
              <div className="bg-white border border-slate-200 rounded-xl p-4 col-span-2 md:col-span-1">
                <p className="text-xs text-slate-500">Live GPS Status</p>
                <p className="text-sm font-semibold text-emerald-800 mt-1.5 flex items-center gap-1.5">
                  <Navigation className="w-4 h-4" />
                  {gpsStatus}
                </p>
                {lastCoords && (
                  <p className="text-[11px] font-mono-tabular text-slate-500 mt-0.5">
                    {lastCoords.lat.toFixed(5)}, {lastCoords.lng.toFixed(5)}
                  </p>
                )}
              </div>
            </div>

            {/* Assigned & Active Bookings */}
            <div className="space-y-3">
              <h2 className="font-display text-base font-bold text-emerald-950">
                Assigned EV Bike Rides
              </h2>
              {state.bookings.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-xl p-6 text-center text-sm text-slate-500">
                  No assigned rides yet. Keep your status Online to receive assignments from Admin.
                </div>
              ) : (
                state.bookings.map((b) => (
                  <div
                    key={b.id}
                    className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-3">
                          <span className="font-mono-tabular font-bold text-emerald-950">
                            {b.bookingCode}
                          </span>
                          <span className="text-xs font-mono-tabular text-slate-600">
                            {b.rideDate} · {b.pickupTime}
                          </span>
                          <span className="text-xs font-semibold uppercase text-emerald-700">
                            {b.status.replace(/_/g, ' ')}
                          </span>
                        </div>
                        <p className="text-sm font-medium text-slate-800 mt-1">
                          <MapPin className="w-3.5 h-3.5 inline mr-1 text-emerald-700" />
                          {b.pickupAddress} → {b.dropAddress}
                        </p>
                        <p className="text-xs text-slate-500 mt-0.5">
                          Student: {b.studentName} ({b.studentPhone}) · {b.collegeName}
                        </p>
                      </div>

                      {b.status === 'driver_assigned' && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void respondBooking(b.id, 'accept')}
                            className="px-4 py-2 rounded-xl bg-emerald-700 text-white text-xs font-semibold min-h-[40px]"
                          >
                            Accept Ride
                          </button>
                          <button
                            type="button"
                            onClick={() => void respondBooking(b.id, 'reject')}
                            className="px-4 py-2 rounded-xl border border-red-300 text-red-700 text-xs font-semibold min-h-[40px]"
                          >
                            Reject
                          </button>
                        </div>
                      )}

                      {b.status === 'driver_accepted' && (
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            maxLength={4}
                            placeholder="4-digit OTP"
                            value={otpInputs[b.id] || ''}
                            onChange={(e) =>
                              setOtpInputs((o) => ({ ...o, [b.id]: e.target.value }))
                            }
                            className="w-28 px-3 py-2 text-sm font-mono-tabular border border-slate-300 rounded-xl"
                          />
                          <button
                            type="button"
                            onClick={() => void verifyOtpAndStart(b.id)}
                            className="px-4 py-2 rounded-xl bg-[#0B291E] text-white text-xs font-semibold inline-flex items-center gap-1.5 min-h-[40px]"
                          >
                            <KeyRound className="w-3.5 h-3.5" />
                            Verify OTP &amp; Start
                          </button>
                        </div>
                      )}

                      {b.status === 'ride_started' && (
                        <button
                          type="button"
                          onClick={() => void completeRide(b.id)}
                          className="px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 min-h-[40px]"
                        >
                          <CheckCircle2 className="w-4 h-4" />
                          Complete Ride
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Ride History */}
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200">
                <h2 className="font-display text-sm font-bold text-emerald-950">Ride History</h2>
              </div>
              {state.rideHistory.length === 0 ? (
                <p className="p-6 text-center text-xs text-slate-500">No completed rides yet.</p>
              ) : (
                <div className="divide-y divide-slate-100">
                  {state.rideHistory.map((h) => (
                    <div
                      key={h.id}
                      className="px-5 py-3 flex items-center justify-between text-xs gap-4"
                    >
                      <div>
                        <p className="font-medium text-slate-900">
                          {h.pickupAddress} → {h.dropAddress}
                        </p>
                        <p className="text-slate-500 font-mono-tabular">
                          {h.rideDate} · {h.pickupTime}
                        </p>
                      </div>
                      <span className="font-mono-tabular font-bold text-emerald-700">
                        +₹{h.driverPayoutInr}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </main>
    </div>
  );
}
