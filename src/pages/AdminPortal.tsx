import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bike,
  CheckCircle2,
  CreditCard,
  FileText,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Megaphone,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  UserPlus,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { apiFetch, compressImageFile, getWsUrl } from '../lib/client-utils.ts';
import { signOutSupabase } from '../lib/supabase.ts';
import type { AdminSession } from './AdminLoginPage.tsx';

interface AdminDashboardData {
  stats: {
    pendingStudents: number;
    totalStudents: number;
    pendingPayments: number;
    activeSubscriptions: number;
    pendingBookings: number;
    activeRides: number;
    pendingDrivers: number;
    onlineDrivers: number;
    activeSos: number;
    pendingCancellations: number;
    pendingPasswordResets?: number;
  };
  students: Array<{
    id: number;
    fullName: string;
    phone: string;
    email: string;
    collegeName: string;
    collegeIdNumber: string;
    collegeIdPhotoUrl: string;
    selfieUrl: string;
    verificationStatus: string;
    rejectionReason: string | null;
    activeSubscription: { id: number; expiresAt: string } | null;
    createdAt: string;
  }>;
  drivers: Array<{
    id: number;
    fullName: string;
    phone: string;
    email: string;
    evBikeModel: string;
    vehicleRegNumber: string;
    approvalStatus: string;
    isOnline: boolean;
    totalEarnings: number;
    totalRides: number;
    documents: Array<{ id: number; docType: string; fileUrl: string }>;
  }>;
  payments: Array<{
    id: number;
    studentId: number;
    studentName: string;
    studentPhone: string;
    amountInr: number;
    utrNumber: string;
    screenshotUrl: string;
    status: string;
    adminNote: string | null;
    createdAt: string;
  }>;
  bookings: Array<{
    id: number;
    bookingCode: string;
    studentName: string;
    studentPhone: string;
    pickupAddress: string;
    dropAddress: string;
    rideDate: string;
    pickupTime: string;
    status: string;
    driverId: number | null;
    driverName: string | null;
    driverReg: string | null;
  }>;
  cancellations: Array<{
    id: number;
    bookingCode: string;
    studentName: string;
    reason: string;
    status: string;
    rideDate: string;
    pickupTime: string;
  }>;
  sosAlerts: Array<{
    id: number;
    studentName: string;
    studentPhone: string;
    lat: number | null;
    lng: number | null;
    message: string;
    emergencyContactNotified: string | null;
    status: string;
    createdAt: string;
  }>;
  passwordResets: Array<{
    id: number;
    studentId: number;
    studentName: string;
    registeredEmail: string;
    registeredPhone: string;
    submittedEmail: string;
    submittedPhone: string;
    collegeName: string;
    collegeIdNumber: string;
    verificationStatus: string;
    status: string;
    adminNote: string | null;
    reviewedAt: string | null;
    approvalExpiresAt: string | null;
    usedAt: string | null;
    createdAt: string;
  }>;
  settings: {
    upiId: string;
    upiPayeeName: string;
    upiQrImageUrl: string;
    subscriptionPriceInr: number;
    subscriptionDays: number;
    emergencyContactPhone: string;
    serviceAnnouncement: string;
  };
}

type AdminTab =
  | 'overview'
  | 'students'
  | 'payments'
  | 'bookings'
  | 'drivers'
  | 'cancellations'
  | 'password_resets'
  | 'sos'
  | 'settings';

interface AdminPortalProps {
  session: AdminSession;
  onLogout: (reason?: string) => void;
}

export default function AdminPortal({ session, onLogout }: AdminPortalProps) {
  const token = session.token;
  const adminEmail = session.email;
  const isOwner = session.isOwner;

  // Authenticated Owner Controls modal (Create Admin / Reset PIN)
  const [showOwnerModal, setShowOwnerModal] = useState(false);
  const [ownerModalMode, setOwnerModalMode] = useState<'create' | 'reset'>('create');
  const [ownerModalMsg, setOwnerModalMsg] = useState<string | null>(null);
  const [ownerModalErr, setOwnerModalErr] = useState<string | null>(null);
  const [ownerModalLoading, setOwnerModalLoading] = useState(false);
  const [newAdminName, setNewAdminName] = useState('');
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [newAdminPassword, setNewAdminPassword] = useState('');
  const [newAdminConfirmPassword, setNewAdminConfirmPassword] = useState('');
  const [newAdminPin, setNewAdminPin] = useState('');
  const [newAdminConfirmPin, setNewAdminConfirmPin] = useState('');
  const [resetTargetEmail, setResetTargetEmail] = useState('');
  const [resetPinVal, setResetPinVal] = useState('');
  const [resetConfirmPinVal, setResetConfirmPinVal] = useState('');
  const [resetOptionalPass, setResetOptionalPass] = useState('');

  const [tab, setTab] = useState<AdminTab>('overview');
  const [data, setData] = useState<AdminDashboardData | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [selectedDriverMap, setSelectedDriverMap] = useState<Record<number, number>>({});

  // Settings form state
  const [upiId, setUpiId] = useState('');
  const [upiPayeeName, setUpiPayeeName] = useState('');
  const [subPrice, setSubPrice] = useState('1250');
  const [subDays, setSubDays] = useState('28');
  const [emergencyPhone, setEmergencyPhone] = useState('');
  const [upiQrData, setUpiQrData] = useState('');
  const [announcementText, setAnnouncementText] = useState('');

  const fetchDashboard = useCallback(
    async (authToken: string) => {
      try {
        const res = await apiFetch<AdminDashboardData>('/api/admin/dashboard', {}, authToken);
        setData(res);
        setUpiId(res.settings.upiId);
        setUpiPayeeName(res.settings.upiPayeeName);
        setSubPrice(String(res.settings.subscriptionPriceInr));
        setSubDays(String(res.settings.subscriptionDays));
        setEmergencyPhone(res.settings.emergencyContactPhone);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to refresh dashboard.';
        if (msg.toLowerCase().includes('unauthorized') || msg.toLowerCase().includes('forbidden')) {
          setData(null);
          setShowOwnerModal(false);
          onLogout(msg);
        } else {
          setActionMsg(msg);
        }
      }
    },
    [onLogout]
  );

  useEffect(() => {
    if (!token) return;
    void fetchDashboard(token);
  }, [token, fetchDashboard]);

  // WebSocket live updates for Admin (with polling fallback on serverless)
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
        void fetchDashboard(token);
      }, 15000);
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
          } else if (msg.type === 'admin:refresh' || msg.type === 'admin:sos') {
            void fetchDashboard(token);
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
  }, [token, fetchDashboard]);

  const handleLogout = async () => {
    try {
      if (token) {
        await apiFetch('/api/admin/logout', { method: 'POST' }, token);
      }
    } catch {
      // Always clear local session even if token already expired
    } finally {
      void signOutSupabase();
      setData(null);
      setShowOwnerModal(false);
      setActionMsg(null);
      onLogout('Signed out securely.');
    }
  };

  const closeOwnerModal = () => {
    setShowOwnerModal(false);
    setOwnerModalMsg(null);
    setOwnerModalErr(null);
    setNewAdminPassword('');
    setNewAdminConfirmPassword('');
    setNewAdminPin('');
    setNewAdminConfirmPin('');
    setResetPinVal('');
    setResetConfirmPinVal('');
    setResetOptionalPass('');
  };

  const handleOwnerCreateAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setOwnerModalErr(null);
    setOwnerModalMsg(null);

    if (newAdminPassword.length < 8) {
      setOwnerModalErr('Admin password must be at least 8 characters long.');
      return;
    }
    if (newAdminPassword !== newAdminConfirmPassword) {
      setOwnerModalErr('Admin passwords do not match.');
      return;
    }
    if (!/^\d{4}$/.test(newAdminPin.trim())) {
      setOwnerModalErr('Security PIN must be exactly 4 numeric digits.');
      return;
    }
    if (newAdminPin.trim() !== newAdminConfirmPin.trim()) {
      setOwnerModalErr('Security PIN confirmation does not match.');
      return;
    }

    setOwnerModalLoading(true);
    try {
      const res = await apiFetch<{ admin: { email: string } }>(
        '/api/admin/owner/create-admin',
        {
          method: 'POST',
          body: JSON.stringify({
            fullName: newAdminName.trim(),
            email: newAdminEmail.trim(),
            password: newAdminPassword,
            pin: newAdminPin.trim(),
          }),
        },
        token
      );
      setOwnerModalMsg(`Admin account created for ${res.admin.email}.`);
      setNewAdminName('');
      setNewAdminEmail('');
      setNewAdminPassword('');
      setNewAdminConfirmPassword('');
      setNewAdminPin('');
      setNewAdminConfirmPin('');
    } catch (err: unknown) {
      setNewAdminPin('');
      setNewAdminConfirmPin('');
      setOwnerModalErr(err instanceof Error ? err.message : 'Failed to create Admin account.');
    } finally {
      setOwnerModalLoading(false);
    }
  };

  const handleOwnerResetPinAuthenticated = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setOwnerModalErr(null);
    setOwnerModalMsg(null);

    if (!/^\d{4}$/.test(resetPinVal.trim())) {
      setOwnerModalErr('New Security PIN must be exactly 4 numeric digits.');
      return;
    }
    if (resetPinVal.trim() !== resetConfirmPinVal.trim()) {
      setOwnerModalErr('Security PIN confirmation does not match.');
      return;
    }
    if (resetOptionalPass && resetOptionalPass.length < 8) {
      setOwnerModalErr('New password must be at least 8 characters long.');
      return;
    }

    setOwnerModalLoading(true);
    try {
      const targetEmail = (resetTargetEmail.trim() || adminEmail).toLowerCase();
      const res = await apiFetch<{ ok: boolean; message?: string }>(
        '/api/admin/owner/reset-pin',
        {
          method: 'POST',
          body: JSON.stringify({
            targetEmail,
            newPin: resetPinVal.trim(),
            newPassword: resetOptionalPass || undefined,
          }),
        },
        token
      );
      setResetPinVal('');
      setResetConfirmPinVal('');
      setResetOptionalPass('');
      setOwnerModalMsg(res.message || 'Security PIN updated.');
      if (targetEmail === adminEmail.toLowerCase()) {
        // Current owner session tokenVersion was rotated by PIN reset
        setData(null);
        setShowOwnerModal(false);
        onLogout('Your Security PIN was updated. Please sign in with your new PIN.');
      }
    } catch (err: unknown) {
      setResetPinVal('');
      setResetConfirmPinVal('');
      setOwnerModalErr(err instanceof Error ? err.message : 'Failed to reset Security PIN.');
    } finally {
      setOwnerModalLoading(false);
    }
  };

  const runAction = async (fn: () => Promise<void>, successMessage: string) => {
    if (!token) return;
    setActionMsg(null);
    try {
      await fn();
      setActionMsg(successMessage);
      await fetchDashboard(token);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Action failed.';
      if (msg.toLowerCase().includes('unauthorized') || msg.toLowerCase().includes('forbidden')) {
        setData(null);
        setShowOwnerModal(false);
        onLogout(msg);
      } else {
        setActionMsg(msg);
      }
    }
  };

  const approvedDrivers = data?.drivers.filter((d) => d.approvalStatus === 'approved') || [];

  const navItems: Array<{ id: AdminTab; label: string; icon: React.ReactNode; count?: number }> = [
    { id: 'overview', label: 'Overview', icon: <LayoutDashboard className="w-4 h-4" /> },
    {
      id: 'students',
      label: 'Students',
      icon: <Users className="w-4 h-4" />,
      count: data?.stats.pendingStudents,
    },
    {
      id: 'payments',
      label: 'Payments',
      icon: <CreditCard className="w-4 h-4" />,
      count: data?.stats.pendingPayments,
    },
    {
      id: 'bookings',
      label: 'Bookings',
      icon: <Bike className="w-4 h-4" />,
      count: data?.stats.pendingBookings,
    },
    {
      id: 'drivers',
      label: 'Drivers',
      icon: <FileText className="w-4 h-4" />,
      count: data?.stats.pendingDrivers,
    },
    {
      id: 'cancellations',
      label: 'Cancellations',
      icon: <XCircle className="w-4 h-4" />,
      count: data?.stats.pendingCancellations,
    },
    {
      id: 'password_resets',
      label: 'Password Resets',
      icon: <KeyRound className="w-4 h-4" />,
      count: data?.stats.pendingPasswordResets,
    },
    {
      id: 'sos',
      label: 'SOS Alerts',
      icon: <ShieldAlert className="w-4 h-4" />,
      count: data?.stats.activeSos,
    },
    { id: 'settings', label: 'UPI & Settings', icon: <Settings className="w-4 h-4" /> },
  ];

  return (
    <div className="min-h-screen bg-[#F4F7F5] flex flex-col lg:flex-row">
      {/* Sidebar */}
      <aside className="lg:w-64 bg-[#0B291E] text-white flex flex-col shrink-0">
        <div className="p-5 border-b border-white/10 flex items-center justify-between">
          <div>
            <h1 className="font-display text-lg font-bold tracking-tight">UNIQRIDE Admin</h1>
            <p className="text-[11px] text-emerald-200/80 truncate">{adminEmail}</p>
          </div>
        </div>

        <nav className="flex lg:flex-col gap-1 p-3 overflow-x-auto lg:overflow-visible flex-1">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors ${
                tab === item.id
                  ? 'bg-emerald-600 text-white'
                  : 'text-emerald-100/80 hover:bg-white/10'
              }`}
            >
              <span className="flex items-center gap-2.5">
                {item.icon}
                {item.label}
              </span>
              {typeof item.count === 'number' && item.count > 0 && (
                <span className="font-mono-tabular px-1.5 py-0.5 rounded bg-white/20 text-[11px]">
                  {item.count}
                </span>
              )}
            </button>
          ))}
        </nav>

        <div className="p-4 border-t border-white/10 hidden lg:block space-y-1.5">
          {isOwner && (
            <button
              type="button"
              onClick={() => {
                setOwnerModalMsg(null);
                setOwnerModalErr(null);
                setResetTargetEmail(adminEmail);
                setShowOwnerModal(true);
              }}
              className="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium text-emerald-100 hover:bg-white/10"
            >
              <ShieldCheck className="w-4 h-4" />
              Owner Controls
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium text-emerald-200 hover:bg-white/10"
          >
            <LogOut className="w-4 h-4" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-14 px-6 bg-white border-b border-slate-200 flex items-center justify-between">
          <span className="text-sm font-semibold text-emerald-950 capitalize">{tab}</span>
          <div className="flex items-center gap-2 sm:gap-3">
            {actionMsg && <span className="text-xs font-medium text-emerald-700">{actionMsg}</span>}
            {isOwner && (
              <button
                type="button"
                onClick={() => {
                  setOwnerModalMsg(null);
                  setOwnerModalErr(null);
                  setResetTargetEmail(adminEmail);
                  setShowOwnerModal(true);
                }}
                className="lg:hidden inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-emerald-200 text-emerald-900 text-xs font-medium hover:bg-emerald-50"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                Owner
              </button>
            )}
            <button
              type="button"
              onClick={() => void fetchDashboard(token)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium hover:bg-slate-50"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="lg:hidden inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium hover:bg-slate-50"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign Out
            </button>
          </div>
        </header>

        <main className="flex-1 p-6 space-y-6 overflow-y-auto">
          {!data ? (
            <p className="text-sm text-slate-600">Loading admin data...</p>
          ) : (
            <>
              {tab === 'overview' && (
                <div className="space-y-6">
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    {[
                      { label: 'Pending Students', value: data.stats.pendingStudents },
                      { label: 'Pending Payments', value: data.stats.pendingPayments },
                      { label: 'Active Subscriptions', value: data.stats.activeSubscriptions },
                      { label: 'Pending Bookings', value: data.stats.pendingBookings },
                      { label: 'Active EV Rides', value: data.stats.activeRides },
                      { label: 'Online Drivers', value: data.stats.onlineDrivers },
                      { label: 'Pending Drivers', value: data.stats.pendingDrivers },
                      { label: 'Open SOS Alerts', value: data.stats.activeSos },
                    ].map((s) => (
                      <div key={s.label} className="bg-white border border-slate-200 rounded-xl p-4">
                        <p className="text-xs text-slate-500">{s.label}</p>
                        <p className="font-mono-tabular text-2xl font-bold text-emerald-950 mt-1">
                          {s.value}
                        </p>
                      </div>
                    ))}
                  </div>

                  {/* Service Announcement Broadcast */}
                  <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                    <div className="flex items-center gap-2 text-emerald-950">
                      <Megaphone className="w-4 h-4 text-emerald-700" />
                      <h2 className="font-display text-sm font-bold">
                        Broadcast Service Announcement to Student Chats
                      </h2>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={announcementText}
                        onChange={(e) => setAnnouncementText(e.target.value)}
                        placeholder="e.g. EV charging maintenance between 11 PM and 5 AM..."
                        className="flex-1 px-3.5 py-2 text-sm border border-slate-200 rounded-xl"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          void runAction(async () => {
                            await apiFetch(
                              '/api/admin/announcements',
                              { method: 'POST', body: JSON.stringify({ message: announcementText }) },
                              token
                            );
                            setAnnouncementText('');
                          }, 'Announcement sent to all student chats.')
                        }
                        className="px-4 py-2 rounded-xl bg-[#0B291E] text-white text-xs font-semibold whitespace-nowrap"
                      >
                        Broadcast Now
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {tab === 'students' && (
                <div className="space-y-4">
                  {data.students.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
                      No registered students yet.
                    </div>
                  ) : (
                    data.students.map((st) => (
                      <div
                        key={st.id}
                        className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                      >
                        <div className="space-y-1">
                          <div className="flex items-center gap-3">
                            <h3 className="font-semibold text-base text-emerald-950">{st.fullName}</h3>
                            <span className="text-xs font-mono-tabular uppercase font-semibold text-emerald-800">
                              {st.verificationStatus}
                            </span>
                          </div>
                          <p className="text-xs text-slate-600">
                            {st.phone} · {st.email} · {st.collegeName} (ID: {st.collegeIdNumber})
                          </p>
                          <p className="text-xs text-slate-500">
                            Subscription:{' '}
                            {st.activeSubscription
                              ? `Active until ${new Date(st.activeSubscription.expiresAt).toLocaleDateString('en-IN')}`
                              : 'Inactive'}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-3">
                          <a
                            href={st.collegeIdPhotoUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="block border border-slate-200 rounded-lg overflow-hidden"
                          >
                            <img
                              src={st.collegeIdPhotoUrl}
                              alt="College ID"
                              referrerPolicy="no-referrer"
                              className="w-20 h-14 object-cover"
                            />
                            <span className="block text-[10px] text-center py-0.5 bg-slate-50 text-slate-600">
                              College ID
                            </span>
                          </a>
                          <a
                            href={st.selfieUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="block border border-slate-200 rounded-lg overflow-hidden"
                          >
                            <img
                              src={st.selfieUrl}
                              alt="Selfie"
                              referrerPolicy="no-referrer"
                              className="w-16 h-14 object-cover"
                            />
                            <span className="block text-[10px] text-center py-0.5 bg-slate-50 text-slate-600">
                              Selfie
                            </span>
                          </a>

                          {st.verificationStatus !== 'approved' && (
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/students/${st.id}/verify`,
                                      { method: 'POST', body: JSON.stringify({ status: 'approved' }) },
                                      token
                                    ),
                                  `Approved ${st.fullName} and notified student chat.`
                                )
                              }
                              className="px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Approve
                            </button>
                          )}
                          {st.verificationStatus !== 'rejected' && (
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/students/${st.id}/verify`,
                                      {
                                        method: 'POST',
                                        body: JSON.stringify({
                                          status: 'rejected',
                                          reason: 'College ID or selfie unclear. Please re-submit.',
                                        }),
                                      },
                                      token
                                    ),
                                  `Rejected ${st.fullName} and notified student chat.`
                                )
                              }
                              className="px-3.5 py-2 rounded-xl border border-red-300 text-red-700 hover:bg-red-50 text-xs font-semibold"
                            >
                              Reject
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {tab === 'payments' && (
                <div className="space-y-4">
                  {data.payments.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
                      No payment submissions yet.
                    </div>
                  ) : (
                    data.payments.map((p) => (
                      <div
                        key={p.id}
                        className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4"
                      >
                        <div className="space-y-1">
                          <div className="flex items-center gap-3">
                            <span className="font-mono-tabular font-bold text-emerald-950">
                              UTR: {p.utrNumber}
                            </span>
                            <span className="font-mono-tabular text-sm font-bold text-emerald-700">
                              ₹{p.amountInr}
                            </span>
                            <span className="text-xs uppercase font-semibold text-slate-600">
                              {p.status}
                            </span>
                          </div>
                          <p className="text-xs text-slate-600">
                            {p.studentName} · {p.studentPhone}
                          </p>
                        </div>

                        <div className="flex items-center gap-3">
                          <a
                            href={p.screenshotUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="border border-slate-200 rounded-lg overflow-hidden"
                          >
                            <img
                              src={p.screenshotUrl}
                              alt="Payment proof"
                              referrerPolicy="no-referrer"
                              className="w-20 h-14 object-cover"
                            />
                          </a>

                          {p.status === 'pending' && (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  void runAction(
                                    () =>
                                      apiFetch(
                                        `/api/admin/payments/${p.id}/verify`,
                                        { method: 'POST', body: JSON.stringify({ status: 'approved' }) },
                                        token
                                      ),
                                    `Verified payment ${p.utrNumber} & activated 28-day EV Pass.`
                                  )
                                }
                                className="px-3.5 py-2 rounded-xl bg-emerald-700 text-white text-xs font-semibold"
                              >
                                Verify &amp; Activate Pass
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void runAction(
                                    () =>
                                      apiFetch(
                                        `/api/admin/payments/${p.id}/verify`,
                                        {
                                          method: 'POST',
                                          body: JSON.stringify({
                                            status: 'rejected',
                                            note: 'UTR not matched in bank statement.',
                                          }),
                                        },
                                        token
                                      ),
                                    `Rejected payment ${p.utrNumber}.`
                                  )
                                }
                                className="px-3.5 py-2 rounded-xl border border-red-300 text-red-700 text-xs font-semibold"
                              >
                                Reject
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {tab === 'bookings' && (
                <div className="space-y-4">
                  {data.bookings.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
                      No EV bike bookings yet.
                    </div>
                  ) : (
                    data.bookings.map((b) => (
                      <div
                        key={b.id}
                        className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                      >
                        <div className="space-y-1">
                          <div className="flex items-center gap-3">
                            <span className="font-mono-tabular font-bold text-emerald-950">
                              {b.bookingCode}
                            </span>
                            <span className="text-xs font-mono-tabular text-slate-600">
                              {b.rideDate} · {b.pickupTime}
                            </span>
                            <span className="text-xs font-semibold uppercase text-emerald-800">
                              {b.status.replace(/_/g, ' ')}
                            </span>
                          </div>
                          <p className="text-xs text-slate-700 font-medium">
                            {b.pickupAddress} → {b.dropAddress}
                          </p>
                          <p className="text-xs text-slate-500">
                            Student: {b.studentName} ({b.studentPhone})
                            {b.driverName ? ` · Assigned: ${b.driverName} (${b.driverReg})` : ''}
                          </p>
                        </div>

                        {['pending_admin', 'driver_rejected'].includes(b.status) && (
                          <div className="flex flex-wrap items-center gap-2">
                            <select
                              value={selectedDriverMap[b.id] || ''}
                              onChange={(e) =>
                                setSelectedDriverMap((m) => ({
                                  ...m,
                                  [b.id]: Number(e.target.value),
                                }))
                              }
                              className="px-3 py-2 text-xs border border-slate-300 rounded-xl bg-white"
                            >
                              <option value="">Select EV Driver...</option>
                              {approvedDrivers.map((d) => (
                                <option key={d.id} value={d.id}>
                                  {d.fullName} · {d.evBikeModel} ({d.isOnline ? 'Online' : 'Offline'})
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              disabled={!selectedDriverMap[b.id]}
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/bookings/${b.id}/assign`,
                                      {
                                        method: 'POST',
                                        body: JSON.stringify({ driverId: selectedDriverMap[b.id] }),
                                      },
                                      token
                                    ),
                                  `Assigned driver to ${b.bookingCode}.`
                                )
                              }
                              className="px-3.5 py-2 rounded-xl bg-[#0B291E] disabled:opacity-40 text-white text-xs font-semibold"
                            >
                              Approve &amp; Assign
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/bookings/${b.id}/assign`,
                                      {
                                        method: 'POST',
                                        body: JSON.stringify({
                                          reject: true,
                                          reason: 'No EV bike slot available at requested time.',
                                        }),
                                      },
                                      token
                                    ),
                                  `Rejected booking ${b.bookingCode}.`
                                )
                              }
                              className="px-3 py-2 rounded-xl border border-red-300 text-red-700 text-xs font-semibold"
                            >
                              Reject
                            </button>
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}

              {tab === 'drivers' && (
                <div className="space-y-4">
                  {data.drivers.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
                      No driver applications yet.
                    </div>
                  ) : (
                    data.drivers.map((d) => (
                      <div key={d.id} className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                          <div>
                            <div className="flex items-center gap-3">
                              <h3 className="font-semibold text-base text-emerald-950">{d.fullName}</h3>
                              <span className="text-xs uppercase font-semibold text-emerald-800">
                                {d.approvalStatus}
                              </span>
                              <span className="text-xs text-slate-500">
                                {d.isOnline ? 'Online' : 'Offline'}
                              </span>
                            </div>
                            <p className="text-xs text-slate-600">
                              {d.phone} · {d.email} · {d.evBikeModel} ({d.vehicleRegNumber})
                            </p>
                            <p className="text-xs font-mono-tabular text-slate-500 mt-0.5">
                              Completed Rides: {d.totalRides} · Earnings: ₹{d.totalEarnings}
                            </p>
                          </div>

                          <div className="flex items-center gap-2">
                            {d.approvalStatus !== 'approved' && (
                              <button
                                type="button"
                                onClick={() =>
                                  void runAction(
                                    () =>
                                      apiFetch(
                                        `/api/admin/drivers/${d.id}/approve`,
                                        { method: 'POST', body: JSON.stringify({ status: 'approved' }) },
                                        token
                                      ),
                                    `Approved driver ${d.fullName}.`
                                  )
                                }
                                className="px-3.5 py-2 rounded-xl bg-emerald-700 text-white text-xs font-semibold"
                              >
                                Approve Driver
                              </button>
                            )}
                            {d.approvalStatus !== 'rejected' && (
                              <button
                                type="button"
                                onClick={() =>
                                  void runAction(
                                    () =>
                                      apiFetch(
                                        `/api/admin/drivers/${d.id}/approve`,
                                        {
                                          method: 'POST',
                                          body: JSON.stringify({
                                            status: 'rejected',
                                            reason: 'Document verification failed.',
                                          }),
                                        },
                                        token
                                      ),
                                    `Rejected driver ${d.fullName}.`
                                  )
                                }
                                className="px-3.5 py-2 rounded-xl border border-red-300 text-red-700 text-xs font-semibold"
                              >
                                Reject
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-3 pt-2 border-t border-slate-100">
                          {d.documents.map((doc) => (
                            <a
                              key={doc.id}
                              href={doc.fileUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="border border-slate-200 rounded-lg overflow-hidden"
                            >
                              <img
                                src={doc.fileUrl}
                                alt={doc.docType}
                                referrerPolicy="no-referrer"
                                className="w-20 h-14 object-cover"
                              />
                              <span className="block text-[10px] text-center py-0.5 bg-slate-50 text-slate-600 capitalize">
                                {doc.docType.replace(/_/g, ' ')}
                              </span>
                            </a>
                          ))}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {tab === 'cancellations' && (
                <div className="space-y-4">
                  {data.cancellations.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
                      No cancellation requests.
                    </div>
                  ) : (
                    data.cancellations.map((c) => (
                      <div
                        key={c.id}
                        className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                      >
                        <div>
                          <p className="text-sm font-semibold text-emerald-950">
                            Booking {c.bookingCode} · {c.studentName}
                          </p>
                          <p className="text-xs text-slate-600">
                            {c.rideDate} {c.pickupTime} · Reason: {c.reason}
                          </p>
                          <p className="text-xs font-semibold uppercase text-slate-500 mt-1">{c.status}</p>
                        </div>
                        {c.status === 'pending' && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/cancellations/${c.id}/review`,
                                      { method: 'POST', body: JSON.stringify({ status: 'approved' }) },
                                      token
                                    ),
                                  `Approved cancellation for ${c.bookingCode}.`
                                )
                              }
                              className="px-3.5 py-2 rounded-xl bg-emerald-700 text-white text-xs font-semibold"
                            >
                              Approve Cancellation
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/cancellations/${c.id}/review`,
                                      {
                                        method: 'POST',
                                        body: JSON.stringify({
                                          status: 'rejected',
                                          note: 'Driver already en route.',
                                        }),
                                      },
                                      token
                                    ),
                                  `Rejected cancellation for ${c.bookingCode}.`
                                )
                              }
                              className="px-3.5 py-2 rounded-xl border border-red-300 text-red-700 text-xs font-semibold"
                            >
                              Reject
                            </button>
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}

              {tab === 'password_resets' && (
                <div className="space-y-4">
                  {!data.passwordResets || data.passwordResets.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
                      No password reset requests yet.
                    </div>
                  ) : (
                    data.passwordResets.map((pr) => (
                      <div
                        key={pr.id}
                        className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                      >
                        <div className="space-y-1">
                          <div className="flex items-center gap-3">
                            <h3 className="font-semibold text-base text-emerald-950">
                              {pr.studentName}
                            </h3>
                            <span className="text-xs font-mono-tabular uppercase font-semibold text-emerald-800">
                              {pr.status}
                            </span>
                          </div>
                          <p className="text-xs text-slate-700">
                            Registered Email: <span className="font-medium">{pr.registeredEmail}</span> ·
                            Registered Phone: <span className="font-mono-tabular font-medium">{pr.registeredPhone}</span>
                          </p>
                          <p className="text-xs text-slate-500">
                            {pr.collegeName} (ID: {pr.collegeIdNumber}) · Account: {pr.verificationStatus.toUpperCase()} · Requested{' '}
                            {new Date(pr.createdAt).toLocaleString('en-IN')}
                          </p>
                          {pr.status === 'approved' && pr.approvalExpiresAt && (
                            <p className="text-xs text-emerald-700 font-medium">
                              Unlocked until {new Date(pr.approvalExpiresAt).toLocaleTimeString('en-IN')}
                            </p>
                          )}
                          {pr.status === 'completed' && pr.usedAt && (
                            <p className="text-xs text-slate-500">
                              Password updated on {new Date(pr.usedAt).toLocaleString('en-IN')}
                            </p>
                          )}
                        </div>

                        {pr.status === 'pending' && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/password-resets/${pr.id}/review`,
                                      { method: 'POST', body: JSON.stringify({ status: 'approved' }) },
                                      token
                                    ),
                                  `Accepted password reset request for ${pr.studentName}.`
                                )
                              }
                              className="px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Accept
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/password-resets/${pr.id}/review`,
                                      {
                                        method: 'POST',
                                        body: JSON.stringify({
                                          status: 'rejected',
                                          note: 'Student details could not be verified by Admin.',
                                        }),
                                      },
                                      token
                                    ),
                                  `Rejected password reset request for ${pr.studentName}.`
                                )
                              }
                              className="px-3.5 py-2 rounded-xl border border-red-300 text-red-700 hover:bg-red-50 text-xs font-semibold"
                            >
                              Reject
                            </button>
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}

              {tab === 'sos' && (
                <div className="space-y-4">
                  {data.sosAlerts.length === 0 ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-500">
                      No SOS alerts triggered.
                    </div>
                  ) : (
                    data.sosAlerts.map((s) => (
                      <div
                        key={s.id}
                        className={`bg-white border rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${
                          s.status === 'active' ? 'border-red-400 bg-red-50/40' : 'border-slate-200'
                        }`}
                      >
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <AlertTriangle
                              className={`w-4 h-4 ${s.status === 'resolved' ? 'text-slate-400' : 'text-red-600'}`}
                            />
                            <span className="font-semibold text-sm text-slate-900">
                              SOS #{s.id} · {s.studentName} ({s.studentPhone})
                            </span>
                            <span className="text-xs font-mono-tabular uppercase font-bold text-red-700">
                              {s.status}
                            </span>
                          </div>
                          <p className="text-xs text-slate-700">{s.message}</p>
                          {s.lat !== null && s.lng !== null && (
                            <p className="text-xs font-mono-tabular text-slate-600">
                              GPS: {s.lat.toFixed(5)}, {s.lng.toFixed(5)} · Notified:{' '}
                              {s.emergencyContactNotified}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          {s.status === 'active' && (
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/sos/${s.id}/update`,
                                      { method: 'POST', body: JSON.stringify({ status: 'acknowledged' }) },
                                      token
                                    ),
                                  `Acknowledged SOS #${s.id}.`
                                )
                              }
                              className="px-3.5 py-2 rounded-xl bg-amber-600 text-white text-xs font-semibold"
                            >
                              Acknowledge
                            </button>
                          )}
                          {s.status !== 'resolved' && (
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  () =>
                                    apiFetch(
                                      `/api/admin/sos/${s.id}/update`,
                                      { method: 'POST', body: JSON.stringify({ status: 'resolved' }) },
                                      token
                                    ),
                                  `Resolved SOS #${s.id}.`
                                )
                              }
                              className="px-3.5 py-2 rounded-xl bg-[#0B291E] text-white text-xs font-semibold"
                            >
                              Mark Resolved
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {tab === 'settings' && (
                <div className="bg-white border border-slate-200 rounded-xl p-6 max-w-2xl space-y-4">
                  <h2 className="font-display text-base font-bold text-emerald-950">
                    UPI QR &amp; Subscription Configuration
                  </h2>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">UPI ID</label>
                      <input
                        type="text"
                        value={upiId}
                        onChange={(e) => setUpiId(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">Payee Name</label>
                      <input
                        type="text"
                        value={upiPayeeName}
                        onChange={(e) => setUpiPayeeName(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Subscription Price (INR)
                      </label>
                      <input
                        type="number"
                        value={subPrice}
                        onChange={(e) => setSubPrice(e.target.value)}
                        className="w-full px-3 py-2 text-sm font-mono-tabular border border-slate-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Duration (Days)
                      </label>
                      <input
                        type="number"
                        value={subDays}
                        onChange={(e) => setSubDays(e.target.value)}
                        className="w-full px-3 py-2 text-sm font-mono-tabular border border-slate-200 rounded-xl"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Emergency SOS Contact Number
                      </label>
                      <input
                        type="text"
                        value={emergencyPhone}
                        onChange={(e) => setEmergencyPhone(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-200 rounded-xl"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Upload Custom UPI QR Image (Optional)
                      </label>
                      <input
                        type="file"
                        accept="image/*"
                        onChange={async (e) => {
                          const f = e.target.files?.[0];
                          if (!f) return;
                          try {
                            const uri = await compressImageFile(f, 800);
                            setUpiQrData(uri);
                          } catch (err: unknown) {
                            setActionMsg(
                              err instanceof Error ? err.message : 'Invalid UPI QR image file.'
                            );
                          }
                        }}
                        className="text-xs"
                      />
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      void runAction(
                        () =>
                          apiFetch(
                            '/api/admin/settings',
                            {
                              method: 'POST',
                              body: JSON.stringify({
                                upiId,
                                upiPayeeName,
                                subscriptionPriceInr: Number(subPrice),
                                subscriptionDays: Number(subDays),
                                emergencyContactPhone: emergencyPhone,
                                upiQrImageData: upiQrData || undefined,
                              }),
                            },
                            token
                          ),
                        'Settings and UPI QR configuration saved.'
                      )
                    }
                    className="px-5 py-2.5 rounded-xl bg-[#0B291E] text-white text-xs font-semibold"
                  >
                    Save Settings
                  </button>
                </div>
              )}
            </>
          )}
        </main>
      </div>

      {/* System Owner Controls Modal */}
      {isOwner && showOwnerModal && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-200 p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-emerald-800" />
                <h2 className="font-display text-base font-bold text-emerald-950">
                  System Owner Controls
                </h2>
              </div>
              <button
                type="button"
                onClick={closeOwnerModal}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 p-1 bg-slate-100 rounded-xl">
              <button
                type="button"
                onClick={() => {
                  setOwnerModalMode('create');
                  setOwnerModalErr(null);
                  setOwnerModalMsg(null);
                }}
                className={`py-2 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 ${
                  ownerModalMode === 'create'
                    ? 'bg-white text-emerald-950 shadow-sm'
                    : 'text-slate-600'
                }`}
              >
                <UserPlus className="w-3.5 h-3.5" />
                Create Admin
              </button>
              <button
                type="button"
                onClick={() => {
                  setOwnerModalMode('reset');
                  setOwnerModalErr(null);
                  setOwnerModalMsg(null);
                }}
                className={`py-2 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 ${
                  ownerModalMode === 'reset'
                    ? 'bg-white text-emerald-950 shadow-sm'
                    : 'text-slate-600'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5" />
                Reset Admin PIN
              </button>
            </div>

            {ownerModalErr && (
              <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-900">
                {ownerModalErr}
              </div>
            )}
            {ownerModalMsg && (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
                {ownerModalMsg}
              </div>
            )}

            {ownerModalMode === 'create' ? (
              <form onSubmit={handleOwnerCreateAdmin} className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Admin Full Name
                  </label>
                  <input
                    type="text"
                    required
                    value={newAdminName}
                    onChange={(e) => setNewAdminName(e.target.value)}
                    placeholder="Operations Admin"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Admin Email
                  </label>
                  <input
                    type="email"
                    required
                    value={newAdminEmail}
                    onChange={(e) => setNewAdminEmail(e.target.value)}
                    placeholder="ops-admin@domain.com"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Admin Password (min 8 characters)
                  </label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={newAdminPassword}
                    onChange={(e) => setNewAdminPassword(e.target.value)}
                    placeholder="Enter strong password..."
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Confirm Admin Password
                  </label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={newAdminConfirmPassword}
                    onChange={(e) => setNewAdminConfirmPassword(e.target.value)}
                    placeholder="Re-enter password..."
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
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
                      value={newAdminPin}
                      onChange={(e) => setNewAdminPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                      placeholder="••••"
                      className="w-full px-3 py-2 text-sm font-mono-tabular tracking-[0.35em] text-center border border-slate-300 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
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
                      value={newAdminConfirmPin}
                      onChange={(e) =>
                        setNewAdminConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 4))
                      }
                      placeholder="••••"
                      className="w-full px-3 py-2 text-sm font-mono-tabular tracking-[0.35em] text-center border border-slate-300 rounded-xl"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={ownerModalLoading}
                  className="w-full py-2.5 rounded-xl bg-[#0B291E] hover:bg-emerald-900 text-white text-xs font-semibold"
                >
                  {ownerModalLoading ? 'Creating Admin...' : 'Create Admin Account'}
                </button>
              </form>
            ) : (
              <form onSubmit={handleOwnerResetPinAuthenticated} className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Admin Email
                  </label>
                  <input
                    type="email"
                    required
                    value={resetTargetEmail}
                    onChange={(e) => setResetTargetEmail(e.target.value)}
                    placeholder={adminEmail}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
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
                      value={resetPinVal}
                      onChange={(e) => setResetPinVal(e.target.value.replace(/\D/g, '').slice(0, 4))}
                      placeholder="••••"
                      className="w-full px-3 py-2 text-sm font-mono-tabular tracking-[0.35em] text-center border border-slate-300 rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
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
                      value={resetConfirmPinVal}
                      onChange={(e) =>
                        setResetConfirmPinVal(e.target.value.replace(/\D/g, '').slice(0, 4))
                      }
                      placeholder="••••"
                      className="w-full px-3 py-2 text-sm font-mono-tabular tracking-[0.35em] text-center border border-slate-300 rounded-xl"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    New Password (optional, min 8 characters)
                  </label>
                  <input
                    type="password"
                    minLength={8}
                    autoComplete="new-password"
                    value={resetOptionalPass}
                    onChange={(e) => setResetOptionalPass(e.target.value)}
                    placeholder="Leave blank to keep existing password"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl"
                  />
                </div>
                <button
                  type="submit"
                  disabled={ownerModalLoading}
                  className="w-full py-2.5 rounded-xl bg-[#0B291E] hover:bg-emerald-900 text-white text-xs font-semibold"
                >
                  {ownerModalLoading ? 'Updating PIN...' : 'Update Security PIN'}
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
