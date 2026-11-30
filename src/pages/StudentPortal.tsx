import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  AlertTriangle,
  ArrowRight,
  Bike,
  Calendar,
  Camera,
  CheckCheck,
  Clock,
  CreditCard,
  History,
  LogOut,
  MapPin,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { PlaceAutocompleteInput, RideLiveMap, SelectedLocation } from '../components/MapsComponents.tsx';
import { UpiQrDisplay } from '../components/UpiQrDisplay.tsx';
import {
  apiFetch,
  compressImageFile,
  formatTime,
  getUpcomingDates,
  getWsUrl,
  playNotificationChime,
} from '../lib/client-utils.ts';
import { resolveCollegeInput } from '../lib/college-resolver.ts';
import { signOutSupabase, supabase, syncSupabaseSession } from '../lib/supabase.ts';

interface ChatMessage {
  id: number | string;
  senderRole: 'assistant' | 'student' | 'system';
  messageType: string;
  content: string;
  metadataJson?: Record<string, unknown> | null;
  status?: string;
  createdAt: string;
}

interface DriverInfo {
  id: number;
  fullName: string;
  phone: string;
  evBikeModel: string;
  vehicleRegNumber: string;
  photoUrl: string | null;
}

interface BookingItem {
  id: number;
  bookingCode: string;
  vehicleType: string;
  pickupAddress: string;
  pickupLat: number;
  pickupLng: number;
  dropAddress: string;
  dropLat: number;
  dropLng: number;
  rideDate: string;
  pickupTime: string;
  status: string;
  rejectionReason: string | null;
  otp: { otpCode: string; expiresAt: string } | null;
  driver: DriverInfo | null;
  latestLocation: { lat: number; lng: number; recordedAt: string } | null;
  createdAt: string;
}

interface StudentState {
  student: {
    id: number;
    profileId: number;
    fullName: string;
    phone: string;
    email: string;
    collegeName: string;
    collegeInputRaw?: string | null;
    collegeIdNumber: string;
    collegeIdPhotoUrl: string;
    selfieUrl: string;
    verificationStatus: 'pending' | 'approved' | 'rejected';
    rejectionReason: string | null;
  };
  activeSubscription: {
    id: number;
    planName: string;
    amountInr: number;
    durationDays: number;
    status: string;
    startsAt: string;
    expiresAt: string;
  } | null;
  payments: Array<{
    id: number;
    amountInr: number;
    utrNumber: string;
    screenshotUrl: string;
    status: string;
    adminNote: string | null;
    createdAt: string;
  }>;
  bookings: BookingItem[];
  cancellations: Array<{
    id: number;
    bookingId: number;
    reason: string;
    status: string;
    adminNote: string | null;
    createdAt: string;
  }>;
  sosAlerts: Array<{
    id: number;
    status: string;
    message: string;
    emergencyContactNotified: string | null;
    createdAt: string;
  }>;
  rideHistory: Array<{
    id: number;
    pickupAddress: string;
    dropAddress: string;
    rideDate: string;
    pickupTime: string;
    completedAt: string;
  }>;
  messages: ChatMessage[];
  settings: {
    upiId: string;
    upiPayeeName: string;
    upiQrImageUrl: string;
    subscriptionPriceInr: number;
    subscriptionDays: number;
    emergencyContactPhone: string;
  };
}

type GuestStep =
  | 'choose_action'
  | 'reg_name'
  | 'reg_phone'
  | 'reg_email'
  | 'reg_college'
  | 'reg_college_disambiguate'
  | 'reg_college_id'
  | 'reg_password'
  | 'reg_id_photo'
  | 'reg_selfie'
  | 'login_identifier'
  | 'login_password'
  | 'forgot_email'
  | 'forgot_phone'
  | 'forgot_waiting_approval'
  | 'forgot_new_password'
  | 'forgot_confirm_password';

type ActiveChatPanel = 'none' | 'pay' | 'book' | 'cancel';

let introShownInMemory = false;

export default function StudentPortal() {
  const [showIntro, setShowIntro] = useState(!introShownInMemory);
  const [soundEnabled, setSoundEnabled] = useState(false);

  // Auth & Backend State (kept strictly in React memory)
  const [token, setToken] = useState<string | null>(null);
  const [studentState, setStudentState] = useState<StudentState | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [syncFallbackActive, setSyncFallbackActive] = useState(false);

  // Guest onboarding state
  const [guestStep, setGuestStep] = useState<GuestStep>('choose_action');
  const [guestMessages, setGuestMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome-1',
      senderRole: 'assistant',
      messageType: 'text',
      content: "Welcome to UNIQRIDE! Let's create your student account. I'll guide you step by step.",
      createdAt: new Date().toISOString(),
    },
  ]);
  const [regDraft, setRegDraft] = useState({
    fullName: '',
    phone: '',
    email: '',
    collegeName: '',
    collegeInputRaw: '',
    collegeIdNumber: '',
    password: '',
    collegeIdPhotoData: '',
    selfieData: '',
  });
  const [collegeCandidates, setCollegeCandidates] = useState<string[]>([]);
  const [loginDraft, setLoginDraft] = useState({ identifier: '', password: '' });
  const [forgotDraft, setForgotDraft] = useState<{
    email: string;
    phone: string;
    requestId: number | null;
    requestSecret: string;
    newPassword: string;
  }>({ email: '', phone: '', requestId: null, requestSecret: '', newPassword: '' });

  // Shared chat controls
  const [inputText, setInputText] = useState('');
  const [isTyping, setIsTyping] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [unreadWhileScrolled, setUnreadWhileScrolled] = useState(0);

  // Guided action drawers inside chat
  const [activePanel, setActivePanel] = useState<ActiveChatPanel>('none');

  // Payment draft
  const [utrNumber, setUtrNumber] = useState('');
  const [paymentScreenshotData, setPaymentScreenshotData] = useState('');

  // Booking wizard draft (EV Bikes Only, up to 7 days)
  const [pickupLoc, setPickupLoc] = useState<SelectedLocation | null>(null);
  const [dropLoc, setDropLoc] = useState<SelectedLocation | null>(null);
  const [rideDate, setRideDate] = useState(getUpcomingDates(7)[0].value);
  const [pickupTime, setPickupTime] = useState('09:00');

  // Cancellation draft
  const [cancelBookingId, setCancelBookingId] = useState<number | null>(null);
  const [cancelReason, setCancelReason] = useState('');

  // SOS Countdown modal
  const [sosModalOpen, setSosModalOpen] = useState(false);
  const [sosCountdown, setSosCountdown] = useState<number | null>(null);
  const [sosSending, setSosSending] = useState(false);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  // Cinematic intro auto-dismiss
  useEffect(() => {
    if (!showIntro) return;
    const timer = setTimeout(() => {
      introShownInMemory = true;
      setShowIntro(false);
    }, 3200);
    return () => clearTimeout(timer);
  }, [showIntro]);

  const dismissIntro = () => {
    introShownInMemory = true;
    setShowIntro(false);
  };

  const scrollToBottom = useCallback(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    setUnreadWhileScrolled(0);
  }, []);

  const displayedMessages = useMemo(() => {
    return studentState ? studentState.messages : guestMessages;
  }, [studentState, guestMessages]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (isNearBottom) {
      scrollToBottom();
    } else if (displayedMessages.length > 0) {
      setUnreadWhileScrolled((c) => c + 1);
    }
  }, [displayedMessages.length, scrollToBottom]);

  const refreshStudentState = useCallback(async (authToken: string) => {
    try {
      const data = await apiFetch<StudentState>('/api/student/state', {}, authToken);
      setStudentState(data);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load student status.';
      if (msg.toLowerCase().includes('unauthorized')) {
        void signOutSupabase();
        setToken(null);
        setStudentState(null);
        setErrorBanner('Your session expired. Please sign in again.');
      } else {
        console.error('Refresh student state error:', err);
      }
    }
  }, []);

  // Keep Student JWT synchronized if Supabase Auth refreshes access token in background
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

  // WebSocket live connection when authenticated (with HTTP polling fallback when WS is unavailable, e.g. Vercel serverless)
  useEffect(() => {
    if (!token) {
      setWsConnected(false);
      setSyncFallbackActive(false);
      return;
    }

    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let unmounted = false;
    let hasEverConnected = false;
    let failedAttempts = 0;

    const connect = () => {
      if (unmounted) return;
      try {
        ws = new WebSocket(getWsUrl());
      } catch {
        setWsConnected(false);
        setSyncFallbackActive(true);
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
            setWsConnected(true);
            setSyncFallbackActive(false);
          } else if (msg.type === 'chat:message') {
            const incoming = msg.payload as ChatMessage;
            setStudentState((prev) => {
              if (!prev) return prev;
              if (prev.messages.some((m) => m.id === incoming.id)) return prev;
              return { ...prev, messages: [...prev.messages, incoming] };
            });
            if (incoming.senderRole !== 'student' && soundEnabledRef.current) {
              playNotificationChime();
            }
          } else if (msg.type === 'student:refresh') {
            void refreshStudentState(token);
          } else if (msg.type === 'driver:location') {
            const { bookingId, lat, lng, recordedAt } = msg.payload as {
              bookingId: number;
              lat: number;
              lng: number;
              recordedAt: string;
            };
            setStudentState((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                bookings: prev.bookings.map((b) =>
                  b.id === bookingId ? { ...b, latestLocation: { lat, lng, recordedAt } } : b
                ),
              };
            });
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        setWsConnected(false);
        setSyncFallbackActive(true);
        failedAttempts += 1;
        if (!unmounted && (hasEverConnected || failedAttempts < 2)) {
          reconnectTimer = setTimeout(connect, hasEverConnected ? 2500 : 4000);
        }
      };
    };

    connect();
    return () => {
      unmounted = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [token, refreshStudentState]);

  useEffect(() => {
    if (!token || wsConnected) return;
    const pollTimer = setInterval(() => {
      void refreshStudentState(token);
    }, 10000);
    return () => clearInterval(pollTimer);
  }, [token, wsConnected, refreshStudentState]);

  // Append guest assistant message with typing indicator
  const pushGuestAssistant = (content: string, messageType = 'text', metadataJson?: Record<string, unknown>) => {
    setIsTyping(true);
    setTimeout(() => {
      setIsTyping(false);
      setGuestMessages((prev) => [
        ...prev,
        {
          id: `g-ast-${Date.now()}-${Math.random()}`,
          senderRole: 'assistant',
          messageType,
          content,
          metadataJson: metadataJson ?? null,
          createdAt: new Date().toISOString(),
        },
      ]);
      if (soundEnabledRef.current) playNotificationChime();
    }, 320);
  };

  const pushGuestStudent = (content: string, messageType = 'text', metadataJson?: Record<string, unknown>) => {
    setGuestMessages((prev) => [
      ...prev,
      {
        id: `g-stu-${Date.now()}-${Math.random()}`,
        senderRole: 'student',
        messageType,
        content,
        metadataJson: metadataJson ?? null,
        status: 'read',
        createdAt: new Date().toISOString(),
      },
    ]);
  };

  const startGuestRegistration = () => {
    setErrorBanner(null);
    setCollegeCandidates([]);
    pushGuestStudent('Create Student Account');
    setGuestStep('reg_name');
    pushGuestAssistant('1. What is your full name?');
  };

  const startGuestLogin = () => {
    setErrorBanner(null);
    pushGuestStudent('Returning Student Login');
    setGuestStep('login_identifier');
    pushGuestAssistant('Enter your registered mobile number or email address.');
  };

  const startForgotPassword = () => {
    setErrorBanner(null);
    setForgotDraft({ email: '', phone: '', requestId: null, requestSecret: '', newPassword: '' });
    pushGuestStudent('Forgot Password');
    setGuestStep('forgot_email');
    pushGuestAssistant('Please enter your registered email address.');
  };

  const checkForgotPasswordApproval = useCallback(
    async (manualCheck = false) => {
      if (!forgotDraft.requestId || !forgotDraft.requestSecret || !forgotDraft.email || !forgotDraft.phone) {
        return;
      }
      try {
        const res = await apiFetch<{ status: string; adminNote?: string | null }>(
          '/api/student/forgot-password/status',
          {
            method: 'POST',
            body: JSON.stringify({
              requestId: forgotDraft.requestId,
              requestSecret: forgotDraft.requestSecret,
              email: forgotDraft.email,
              phone: forgotDraft.phone,
            }),
          }
        );

        if (res.status === 'approved') {
          setGuestStep('forgot_new_password');
          pushGuestAssistant(
            'Admin approved your password reset request! Your password reset option is now unlocked. Enter your new password (minimum 6 characters).'
          );
        } else if (res.status === 'rejected') {
          setForgotDraft({ email: '', phone: '', requestId: null, requestSecret: '', newPassword: '' });
          setGuestStep('choose_action');
          pushGuestAssistant(
            `Your password reset request was rejected by Admin.${res.adminNote ? ` Reason: ${res.adminNote}` : ''}`
          );
        } else if (res.status === 'expired' || res.status === 'completed') {
          setForgotDraft({ email: '', phone: '', requestId: null, requestSecret: '', newPassword: '' });
          setGuestStep('choose_action');
          pushGuestAssistant('Your password reset request is no longer active. Please start again if needed.');
        } else if (manualCheck) {
          pushGuestAssistant('Your request is still pending Admin approval. Please wait a moment.');
        }
      } catch (err: unknown) {
        if (manualCheck) {
          setErrorBanner(err instanceof Error ? err.message : 'Unable to check approval status.');
        }
      }
    },
    [forgotDraft]
  );

  useEffect(() => {
    if (studentState || guestStep !== 'forgot_waiting_approval') return;
    const timer = setInterval(() => {
      void checkForgotPasswordApproval(false);
    }, 3000);
    return () => clearInterval(timer);
  }, [studentState, guestStep, checkForgotPasswordApproval]);

  const selectCollegeCandidate = (fullName: string) => {
    setErrorBanner(null);
    setRegDraft((d) => ({ ...d, collegeName: fullName }));
    setCollegeCandidates([]);
    pushGuestStudent(fullName);
    setGuestStep('reg_college_id');
    pushGuestAssistant(`College verified: ${fullName}\n\n5. Enter your college ID / Roll Number.`);
  };

  const submitFinalRegistration = async (draftToSubmit: typeof regDraft) => {
    setIsSubmitting(true);
    setErrorBanner(null);
    try {
      const res = await apiFetch<StudentState & { token: string; refreshToken?: string | null }>(
        '/api/student/register',
        {
          method: 'POST',
          body: JSON.stringify(draftToSubmit),
        }
      );
      void syncSupabaseSession(res.token, res.refreshToken);
      setToken(res.token);
      setStudentState(res);
      if (soundEnabledRef.current) playNotificationChime();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Registration failed.';
      setErrorBanner(msg);
      pushGuestAssistant(`Registration could not be completed: ${msg}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleGuestFileUpload = async (file: File, kind: 'id' | 'selfie') => {
    setErrorBanner(null);
    try {
      const dataUri = await compressImageFile(file);
      if (kind === 'id') {
        const nextDraft = { ...regDraft, collegeIdPhotoData: dataUri };
        setRegDraft(nextDraft);
        pushGuestStudent('Uploaded College ID Photo', 'image', { imageUrl: dataUri });
        setGuestStep('reg_selfie');
        pushGuestAssistant('8. Upload your selfie for identity verification.');
      } else {
        const nextDraft = { ...regDraft, selfieData: dataUri };
        setRegDraft(nextDraft);
        pushGuestStudent('Uploaded Verification Selfie', 'image', { imageUrl: dataUri });
        await submitFinalRegistration(nextDraft);
      }
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to process photo.');
    }
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const val = inputText.trim();
    if (!val || isSubmitting) return;
    setErrorBanner(null);

    // Authenticated chat message
    if (token && studentState) {
      setInputText('');
      try {
        await apiFetch(
          '/api/student/chat',
          { method: 'POST', body: JSON.stringify({ content: val }) },
          token
        );
      } catch (err: unknown) {
        setErrorBanner(err instanceof Error ? err.message : 'Failed to send message.');
      }
      return;
    }

    // Guest onboarding state machine
    if (guestStep === 'choose_action') {
      const lower = val.toLowerCase();
      setInputText('');
      if (lower.includes('forgot') || lower.includes('reset password')) {
        startForgotPassword();
      } else if (lower.includes('login') || lower.includes('sign in')) {
        startGuestLogin();
      } else {
        startGuestRegistration();
      }
      return;
    }

    if (guestStep === 'reg_name') {
      if (val.length < 2) {
        setErrorBanner('Please enter your full name (at least 2 characters).');
        return;
      }
      setRegDraft((d) => ({ ...d, fullName: val }));
      pushGuestStudent(val);
      setInputText('');
      setGuestStep('reg_phone');
      pushGuestAssistant('2. What is your mobile number?');
      return;
    }

    if (guestStep === 'reg_phone') {
      const clean = val.replace(/\s+/g, '');
      if (!/^\+?[0-9]{10,14}$/.test(clean)) {
        setErrorBanner('Enter a valid 10-digit mobile number.');
        return;
      }
      setRegDraft((d) => ({ ...d, phone: clean }));
      pushGuestStudent(clean);
      setInputText('');
      setGuestStep('reg_email');
      pushGuestAssistant('3. What is your email address?');
      return;
    }

    if (guestStep === 'reg_email') {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) {
        setErrorBanner('Please enter a valid email address.');
        return;
      }
      setRegDraft((d) => ({ ...d, email: val.toLowerCase() }));
      pushGuestStudent(val.toLowerCase());
      setInputText('');
      setGuestStep('reg_college');
      pushGuestAssistant('4. Which college do you study at?');
      return;
    }

    if (guestStep === 'reg_college' || guestStep === 'reg_college_disambiguate') {
      if (val.length < 2) {
        setErrorBanner('Please enter your college name.');
        return;
      }
      const resolution = resolveCollegeInput(val);
      pushGuestStudent(val);
      setInputText('');

      if (resolution.status === 'resolved') {
        setRegDraft((d) => ({
          ...d,
          collegeName: resolution.fullName,
          collegeInputRaw:
            guestStep === 'reg_college_disambiguate' && d.collegeInputRaw
              ? d.collegeInputRaw
              : resolution.originalInput,
        }));
        setCollegeCandidates([]);
        setGuestStep('reg_college_id');
        if (resolution.wasExpanded) {
          pushGuestAssistant(
            `College verified: ${resolution.fullName}\n\n5. Enter your college ID / Roll Number.`
          );
        } else {
          pushGuestAssistant('5. Enter your college ID / Roll Number.');
        }
        return;
      }

      if (resolution.status === 'ambiguous') {
        setRegDraft((d) => ({ ...d, collegeInputRaw: resolution.originalInput }));
        setCollegeCandidates(resolution.candidates);
        setGuestStep('reg_college_disambiguate');
        pushGuestAssistant(
          `"${resolution.originalInput}" matches multiple colleges. Please select your exact college from the options below or enter its complete official full name.`
        );
        return;
      }

      setCollegeCandidates([]);
      setGuestStep('reg_college');
      pushGuestAssistant(
        `We could not identify "${val}" unambiguously. Please enter your complete official full college name (for example: Vignana Bharathi Institute of Technology).`
      );
      return;
    }

    if (guestStep === 'reg_college_id') {
      if (val.length < 2) {
        setErrorBanner('Please enter your valid College ID or Roll Number.');
        return;
      }
      setRegDraft((d) => ({ ...d, collegeIdNumber: val }));
      pushGuestStudent(val);
      setInputText('');
      setGuestStep('reg_password');
      pushGuestAssistant('6. Create your password (minimum 6 characters). Your password is encrypted and never stored in chat history.');
      return;
    }

    if (guestStep === 'reg_password') {
      if (val.length < 6) {
        setErrorBanner('Password must be at least 6 characters.');
        return;
      }
      setRegDraft((d) => ({ ...d, password: val }));
      pushGuestStudent('••••••••'); // Never store plain-text password in chat history
      setInputText('');
      setGuestStep('reg_id_photo');
      pushGuestAssistant('7. Upload your College ID photo using the upload button below.');
      return;
    }

    if (guestStep === 'login_identifier') {
      if (val.toLowerCase().includes('forgot')) {
        setInputText('');
        startForgotPassword();
        return;
      }
      setLoginDraft((d) => ({ ...d, identifier: val }));
      pushGuestStudent(val);
      setInputText('');
      setGuestStep('login_password');
      pushGuestAssistant('Enter your password to sign in securely.');
      return;
    }

    if (guestStep === 'login_password') {
      if (val.toLowerCase().includes('forgot password')) {
        setInputText('');
        startForgotPassword();
        return;
      }
      setInputText('');
      pushGuestStudent('••••••••');
      setIsSubmitting(true);
      try {
        const res = await apiFetch<StudentState & { token: string; refreshToken?: string | null }>(
          '/api/student/login',
          {
            method: 'POST',
            body: JSON.stringify({ identifier: loginDraft.identifier, password: val }),
          }
        );
        void syncSupabaseSession(res.token, res.refreshToken);
        setToken(res.token);
        setStudentState(res);
        if (soundEnabledRef.current) playNotificationChime();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Login failed.';
        setErrorBanner(msg);
        pushGuestAssistant(`Login failed: ${msg} Enter your registered phone or email to try again.`);
        setGuestStep('login_identifier');
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    if (guestStep === 'forgot_email') {
      const cleanEmail = val.toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        setErrorBanner('Please enter a valid registered email address.');
        return;
      }
      setForgotDraft((d) => ({ ...d, email: cleanEmail }));
      pushGuestStudent(cleanEmail);
      setInputText('');
      setGuestStep('forgot_phone');
      pushGuestAssistant('Please enter your registered mobile number.');
      return;
    }

    if (guestStep === 'forgot_phone') {
      const cleanPhone = val.replace(/\s+/g, '');
      if (!/^\+?[0-9]{10,14}$/.test(cleanPhone)) {
        setErrorBanner('Please enter a valid 10-digit registered mobile number.');
        return;
      }
      setForgotDraft((d) => ({ ...d, phone: cleanPhone }));
      pushGuestStudent(cleanPhone);
      setInputText('');
      setIsSubmitting(true);
      try {
        const res = await apiFetch<{ ok: boolean; requestId: number; requestSecret: string; status: string }>(
          '/api/student/forgot-password/request',
          {
            method: 'POST',
            body: JSON.stringify({ email: forgotDraft.email, phone: cleanPhone }),
          }
        );
        setForgotDraft((d) => ({
          ...d,
          phone: cleanPhone,
          requestId: res.requestId,
          requestSecret: res.requestSecret,
        }));
        setGuestStep('forgot_waiting_approval');
        pushGuestAssistant(
          'Your password reset request has been submitted. Please wait for Admin approval.'
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unable to submit password reset request.';
        setErrorBanner(msg);
        pushGuestAssistant(msg);
        setGuestStep('choose_action');
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    if (guestStep === 'forgot_waiting_approval') {
      setInputText('');
      await checkForgotPasswordApproval(true);
      return;
    }

    if (guestStep === 'forgot_new_password') {
      if (val.length < 6) {
        setErrorBanner('New password must be at least 6 characters long.');
        return;
      }
      setInputText('');
      setForgotDraft((d) => ({ ...d, newPassword: val }));
      pushGuestStudent('••••••••'); // Never store plain-text password in chat history
      setGuestStep('forgot_confirm_password');
      pushGuestAssistant('Please confirm your new password.');
      return;
    }

    if (guestStep === 'forgot_confirm_password') {
      setInputText('');
      pushGuestStudent('••••••••'); // Never store plain-text password in chat history
      if (val !== forgotDraft.newPassword) {
        setErrorBanner('Passwords do not match. Please enter your new password again.');
        setForgotDraft((d) => ({ ...d, newPassword: '' }));
        setGuestStep('forgot_new_password');
        pushGuestAssistant('Passwords did not match. Please enter your new password (minimum 6 characters).');
        return;
      }
      setIsSubmitting(true);
      try {
        await apiFetch<{ ok: boolean }>('/api/student/forgot-password/complete', {
          method: 'POST',
          body: JSON.stringify({
            requestId: forgotDraft.requestId,
            requestSecret: forgotDraft.requestSecret,
            email: forgotDraft.email,
            phone: forgotDraft.phone,
            newPassword: forgotDraft.newPassword,
            confirmPassword: val,
          }),
        });
        setForgotDraft({ email: '', phone: '', requestId: null, requestSecret: '', newPassword: '' });
        setGuestStep('choose_action');
        pushGuestAssistant(
          'Your password has been updated successfully! Tap "Returning Student Login" below to sign in with your new password.'
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to update password.';
        setErrorBanner(msg);
        pushGuestAssistant(msg);
        if (
          msg.toLowerCase().includes('expired') ||
          msg.toLowerCase().includes('rejected') ||
          msg.toLowerCase().includes('already been used') ||
          msg.toLowerCase().includes('unauthorized')
        ) {
          setForgotDraft({ email: '', phone: '', requestId: null, requestSecret: '', newPassword: '' });
          setGuestStep('choose_action');
        }
      } finally {
        setIsSubmitting(false);
      }
    }
  };

  // Payment submission
  const handlePaymentFileSelect = async (file: File) => {
    try {
      const dataUri = await compressImageFile(file);
      setPaymentScreenshotData(dataUri);
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to read screenshot.');
    }
  };

  const handleSubmitPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setErrorBanner(null);
    setIsSubmitting(true);
    try {
      await apiFetch(
        '/api/student/payments',
        {
          method: 'POST',
          body: JSON.stringify({
            utrNumber,
            screenshotData: paymentScreenshotData,
          }),
        },
        token
      );
      setUtrNumber('');
      setPaymentScreenshotData('');
      setActivePanel('none');
      await refreshStudentState(token);
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Payment submission failed.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // EV Bike Pre-Booking Submission
  const handleConfirmBooking = async () => {
    if (!token || !pickupLoc || !dropLoc) return;
    setErrorBanner(null);
    setIsSubmitting(true);
    try {
      await apiFetch(
        '/api/student/bookings',
        {
          method: 'POST',
          body: JSON.stringify({
            vehicleType: 'EV_BIKE',
            pickupAddress: pickupLoc.address,
            pickupLat: pickupLoc.lat,
            pickupLng: pickupLoc.lng,
            dropAddress: dropLoc.address,
            dropLat: dropLoc.lat,
            dropLng: dropLoc.lng,
            rideDate,
            pickupTime,
          }),
        },
        token
      );
      setPickupLoc(null);
      setDropLoc(null);
      setActivePanel('none');
      await refreshStudentState(token);
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Booking submission failed.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Cancellation request
  const handleSubmitCancellation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !cancelBookingId || !cancelReason.trim()) return;
    setIsSubmitting(true);
    setErrorBanner(null);
    try {
      await apiFetch(
        `/api/student/bookings/${cancelBookingId}/cancel`,
        { method: 'POST', body: JSON.stringify({ reason: cancelReason }) },
        token
      );
      setCancelReason('');
      setCancelBookingId(null);
      setActivePanel('none');
      await refreshStudentState(token);
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to request cancellation.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Quick chat queries backed by real DB state
  const handleQuickChatSummary = async (kind: 'bookings' | 'payments' | 'history') => {
    if (!studentState || !token) return;
    let text = '';
    if (kind === 'bookings') {
      if (studentState.bookings.length === 0) {
        text = 'You have no EV bike bookings yet. Tap "Book EV Ride" to pre-book up to 7 days in advance.';
      } else {
        const latest = studentState.bookings.slice(0, 3);
        text = latest
          .map(
            (b) =>
              `${b.bookingCode} (${b.rideDate} ${b.pickupTime}) · ${b.pickupAddress} → ${b.dropAddress} · Status: ${b.status.replace(/_/g, ' ').toUpperCase()}`
          )
          .join('\n');
      }
    } else if (kind === 'payments') {
      if (studentState.payments.length === 0) {
        text = 'No payment submissions yet. Current plan: ₹1,250 for 28 days.';
      } else {
        text = studentState.payments
          .slice(0, 4)
          .map((p) => `UTR ${p.utrNumber} · ₹${p.amountInr} · ${p.status.toUpperCase()}`)
          .join('\n');
      }
    } else {
      if (studentState.rideHistory.length === 0) {
        text = 'No completed EV bike rides in your ride history yet.';
      } else {
        text = studentState.rideHistory
          .slice(0, 5)
          .map((r) => `${r.rideDate} ${r.pickupTime}: ${r.pickupAddress} → ${r.dropAddress} (Covered by EV Pass)`)
          .join('\n');
      }
    }

    try {
      await apiFetch(
        '/api/student/chat',
        {
          method: 'POST',
          body: JSON.stringify({ content: `Show my ${kind}` }),
        },
        token
      );
      setStudentState((prev) =>
        prev
          ? {
              ...prev,
              messages: [
                ...prev.messages,
                {
                  id: `local-${Date.now()}`,
                  senderRole: 'assistant',
                  messageType: 'status_card',
                  content: text,
                  createdAt: new Date().toISOString(),
                },
              ],
            }
          : prev
      );
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to load summary.');
    }
  };

  // SOS Countdown & Trigger
  const executeSosAlert = useCallback(async () => {
    if (!token || sosSending) return;
    setSosSending(true);
    setSosCountdown(null);

    const activeBooking = studentState?.bookings.find((b) =>
      ['driver_accepted', 'ride_started'].includes(b.status)
    );

    const sendWithCoords = async (lat?: number, lng?: number) => {
      try {
        await apiFetch(
          '/api/student/sos',
          {
            method: 'POST',
            body: JSON.stringify({
              bookingId: activeBooking?.id,
              lat,
              lng,
              message: 'Emergency SOS triggered by student from UNIQRIDE chat.',
            }),
          },
          token
        );
        setSosModalOpen(false);
        await refreshStudentState(token);
      } catch (err: unknown) {
        setErrorBanner(err instanceof Error ? err.message : 'Failed to dispatch SOS.');
      } finally {
        setSosSending(false);
      }
    };

    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => void sendWithCoords(pos.coords.latitude, pos.coords.longitude),
        () => void sendWithCoords(),
        { enableHighAccuracy: true, timeout: 4000 }
      );
    } else {
      await sendWithCoords();
    }
  }, [token, sosSending, studentState, refreshStudentState]);

  useEffect(() => {
    if (sosCountdown === null) return;
    if (sosCountdown <= 0) {
      void executeSosAlert();
      return;
    }
    const timer = setTimeout(() => setSosCountdown((c) => (c !== null ? c - 1 : null)), 1000);
    return () => clearTimeout(timer);
  }, [sosCountdown, executeSosAlert]);

  const handleOpenSos = () => {
    setSosModalOpen(true);
    setSosCountdown(5);
  };

  const handleCancelSos = () => {
    setSosCountdown(null);
    setSosModalOpen(false);
  };

  const handleLogout = () => {
    void signOutSupabase();
    setToken(null);
    setStudentState(null);
    setActivePanel('none');
    setGuestStep('choose_action');
    setGuestMessages([
      {
        id: 'welcome-reset',
        senderRole: 'assistant',
        messageType: 'text',
        content: "Welcome to UNIQRIDE! Let's create your student account. I'll guide you step by step.",
        createdAt: new Date().toISOString(),
      },
    ]);
  };

  const activeLiveBooking = studentState?.bookings.find((b) => b.status === 'ride_started') || null;
  const cancellableBookings =
    studentState?.bookings.filter((b) =>
      ['pending_admin', 'driver_assigned', 'driver_accepted'].includes(b.status)
    ) || [];

  const upcomingDates = useMemo(() => getUpcomingDates(7), []);

  // Toggle sound permission cleanly
  const toggleSound = () => {
    const next = !soundEnabled;
    setSoundEnabled(next);
    if (next) {
      playNotificationChime();
    }
  };

  return (
    <div className="h-screen w-full flex flex-col bg-[#061A13] overflow-hidden">
      {/* Cinematic Intro Overlay */}
      <AnimatePresence>
        {showIntro && (
          <motion.div
            initial={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.55 } }}
            className="fixed inset-0 z-50 bg-[#061A13] text-white flex flex-col items-center justify-between p-6 md:p-10"
          >
            <img
              src="/src/assets/images/uniqride_ev_bike_hero_1795865083137.jpg"
              alt="UNIQRIDE electric campus bike"
              referrerPolicy="no-referrer"
              className="absolute inset-0 w-full h-full object-cover opacity-35"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[#061A13] via-[#061A13]/75 to-[#061A13]/85" />

            <div className="relative z-10 w-full max-w-5xl flex items-center justify-between">
              <span className="text-xs font-medium tracking-widest uppercase text-emerald-300/90">
                Campus Electric Mobility
              </span>
              <button
                type="button"
                onClick={dismissIntro}
                className="px-4 py-2 text-xs font-semibold text-white bg-white/10 hover:bg-white/20 border border-white/20 rounded-xl transition-colors min-h-[40px]"
              >
                Skip Intro
              </button>
            </div>

            <motion.div
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
              className="relative z-10 flex flex-col items-center text-center max-w-xl"
            >
              <motion.img
                initial={{ scale: 0.85, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ duration: 0.6 }}
                src="/src/assets/images/uniqride_assistant_avatar_1795865083036.jpg"
                alt="UNIQRIDE emblem"
                referrerPolicy="no-referrer"
                className="w-20 h-20 rounded-2xl object-cover shadow-2xl border border-emerald-400/30 mb-6"
              />
              <h1 className="font-display text-4xl md:text-6xl font-extrabold tracking-tight text-white">
                UNIQRIDE
              </h1>
              <p className="mt-3 text-sm md:text-base text-emerald-100/85 max-w-md leading-relaxed">
                Zero-emission student EV bike rides. Verified campus pass, pre-booked in one conversation.
              </p>
            </motion.div>

            <div className="relative z-10 flex items-center gap-3 text-xs text-emerald-200/75">
              <span>100% Electric Two-Wheelers</span>
              <span aria-hidden="true">·</span>
              <span>7-Day Advance Pre-Booking</span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Responsive WhatsApp-Style Workspace */}
      <div className="flex-1 flex overflow-hidden max-w-[1440px] w-full mx-auto bg-white md:my-3 md:rounded-2xl md:border md:border-emerald-950/15 shadow-2xl">
        {/* Desktop Context Sidebar (Strictly Student-only info, zero Admin/Driver links) */}
        <aside className="hidden lg:flex lg:w-80 xl:w-96 flex-col bg-[#0B291E] text-white border-r border-emerald-950/20">
          <div className="p-5 border-b border-white/10 flex items-center gap-3">
            <img
              src="/src/assets/images/uniqride_assistant_avatar_1795865083036.jpg"
              alt="UNIQRIDE"
              referrerPolicy="no-referrer"
              className="w-10 h-10 rounded-xl object-cover shrink-0"
            />
            <div className="min-w-0">
              <h2 className="font-display text-lg font-bold tracking-tight">UNIQRIDE</h2>
              <p className="text-xs text-emerald-200/80 truncate">Student Mobility Assistant</p>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-5 space-y-6">
            {studentState ? (
              <>
                <div className="space-y-1">
                  <p className="text-xs text-emerald-300/80 font-medium">Signed in Student</p>
                  <p className="text-base font-semibold text-white">{studentState.student.fullName}</p>
                  <p className="text-xs text-emerald-100/75">
                    {studentState.student.collegeName} · ID {studentState.student.collegeIdNumber}
                  </p>
                </div>

                <div className="bg-white/10 rounded-xl p-4 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-emerald-200">Account Status</span>
                    <span className="font-semibold text-white uppercase">
                      {studentState.student.verificationStatus}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-emerald-200">28-Day EV Pass</span>
                    <span className="font-semibold text-white">
                      {studentState.activeSubscription
                        ? `Active until ${new Date(studentState.activeSubscription.expiresAt).toLocaleDateString('en-IN')}`
                        : 'Inactive'}
                    </span>
                  </div>
                </div>

                <div className="space-y-2">
                  <p className="text-xs font-medium text-emerald-300/80">Quick Actions</p>
                  <button
                    type="button"
                    onClick={() => setActivePanel('book')}
                    disabled={
                      studentState.student.verificationStatus !== 'approved' ||
                      !studentState.activeSubscription
                    }
                    className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-semibold text-white transition-colors"
                  >
                    <span className="flex items-center gap-2">
                      <Bike className="w-4 h-4" />
                      Pre-Book EV Bike
                    </span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setActivePanel('pay')}
                    disabled={studentState.student.verificationStatus !== 'approved'}
                    className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium text-white transition-colors"
                  >
                    <span className="flex items-center gap-2">
                      <CreditCard className="w-4 h-4" />
                      Subscription (₹{studentState.settings.subscriptionPriceInr})
                    </span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={handleOpenSos}
                    className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-red-600/90 hover:bg-red-600 text-xs font-semibold text-white transition-colors"
                  >
                    <span className="flex items-center gap-2">
                      <ShieldAlert className="w-4 h-4" />
                      Emergency SOS
                    </span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </>
            ) : (
              <div className="space-y-4">
                <img
                  src="/src/assets/images/uniqride_ev_bike_hero_1795865083137.jpg"
                  alt="UNIQRIDE campus EV bike"
                  referrerPolicy="no-referrer"
                  className="w-full h-40 object-cover rounded-xl border border-white/10"
                />
                <div className="space-y-2 text-xs text-emerald-100/85 leading-relaxed">
                  <p className="font-semibold text-white text-sm">One Conversation, Complete Mobility</p>
                  <p>
                    Register with your College ID, activate the ₹1,250 28-Day EV Pass, pre-book electric two-wheelers up to 7 days ahead, and track your rider live inside this chat.
                  </p>
                </div>
              </div>
            )}
          </div>

          <div className="p-4 border-t border-white/10 text-[11px] text-emerald-200/70 flex items-center justify-between">
            <span>EV Bikes Only · Verified Campus</span>
            {studentState && (
              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex items-center gap-1 text-emerald-200 hover:text-white font-medium"
              >
                <LogOut className="w-3.5 h-3.5" />
                Sign out
              </button>
            )}
          </div>
        </aside>

        {/* Primary WhatsApp-Style Chat Window */}
        <main className="flex-1 flex flex-col min-w-0 bg-white">
          {/* Chat Header */}
          <header className="h-16 px-4 md:px-6 bg-[#0B291E] lg:bg-white text-white lg:text-emerald-950 border-b border-emerald-950/10 flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-3 min-w-0">
              <img
                src="/src/assets/images/uniqride_assistant_avatar_1795865083036.jpg"
                alt="UNIQRIDE Assistant"
                referrerPolicy="no-referrer"
                className="w-10 h-10 rounded-full object-cover border border-emerald-500/30 shrink-0"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="font-display text-sm md:text-base font-bold truncate">
                    UNIQRIDE Assistant
                  </h1>
                  <ShieldCheck className="w-4 h-4 text-emerald-500 shrink-0" />
                </div>
                <p className="text-xs text-emerald-200 lg:text-emerald-700 truncate">
                  {isTyping
                    ? 'typing...'
                    : token
                      ? wsConnected
                        ? 'Online · Live updates active'
                        : syncFallbackActive
                          ? 'Online · Auto-sync active'
                          : 'Connecting live channel...'
                      : 'Online · Guided student onboarding'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={toggleSound}
                title={soundEnabled ? 'Mute notification chimes' : 'Enable notification chimes'}
                className="min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center hover:bg-white/10 lg:hover:bg-emerald-950/5 transition-colors"
              >
                {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4 opacity-70" />}
              </button>
              {token && (
                <>
                  <button
                    type="button"
                    onClick={() => void refreshStudentState(token)}
                    title="Refresh chat status"
                    className="min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center hover:bg-white/10 lg:hover:bg-emerald-950/5 transition-colors"
                  >
                    <RefreshCw className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={handleOpenSos}
                    className="px-3 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 min-h-[40px]"
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    SOS
                  </button>
                </>
              )}
            </div>
          </header>

          {/* Error Banner */}
          {errorBanner && (
            <div className="px-4 py-2.5 bg-red-50 border-b border-red-200 text-red-900 text-xs flex items-center justify-between gap-3">
              <span>{errorBanner}</span>
              <button
                type="button"
                onClick={() => setErrorBanner(null)}
                className="p-1 hover:bg-red-100 rounded-lg"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Chat Message Stream */}
          <div
            ref={scrollContainerRef}
            className="flex-1 overflow-y-auto uniq-chat-bg px-3 md:px-6 py-4 space-y-3 relative"
          >
            {displayedMessages.map((msg) => {
              const isStudent = msg.senderRole === 'student';
              const meta = msg.metadataJson || {};
              return (
                <motion.div
                  key={msg.id}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.18 }}
                  className={`flex ${isStudent ? 'justify-end' : 'justify-start'}`}
                >
                  <div
                    className={`max-w-[88%] md:max-w-[74%] rounded-2xl px-4 py-2.5 shadow-sm ${
                      isStudent
                        ? 'bg-[#0B291E] text-white rounded-br-sm'
                        : 'bg-white text-slate-900 border border-emerald-950/10 rounded-bl-sm'
                    }`}
                  >
                    {/* Image Attachment inside Bubble */}
                    {msg.messageType === 'image' && typeof meta.imageUrl === 'string' && (
                      <div className="mb-2">
                        <img
                          src={meta.imageUrl}
                          alt="Uploaded attachment"
                          referrerPolicy="no-referrer"
                          className="max-h-48 rounded-xl object-cover border border-black/10"
                        />
                      </div>
                    )}

                    {/* Driver Details Card */}
                    {msg.messageType === 'driver_card' && (
                      <div className="mb-2 p-3 rounded-xl bg-emerald-950/5 border border-emerald-900/10 flex items-center gap-3">
                        {typeof meta.photoUrl === 'string' && meta.photoUrl && (
                          <img
                            src={meta.photoUrl}
                            alt="Driver"
                            referrerPolicy="no-referrer"
                            className="w-12 h-12 rounded-xl object-cover shrink-0"
                          />
                        )}
                        <div className="text-xs space-y-0.5">
                          <p className="font-bold text-emerald-950">{String(meta.driverName || '')}</p>
                          <p className="text-slate-600">{String(meta.driverPhone || '')}</p>
                          <p className="font-mono-tabular text-emerald-800 font-medium">
                            {String(meta.evBikeModel || '')} · {String(meta.vehicleRegNumber || '')}
                          </p>
                        </div>
                      </div>
                    )}

                    {/* OTP Card */}
                    {msg.messageType === 'otp_card' && typeof meta.otpCode === 'string' && (
                      <div className="mb-2 p-3.5 rounded-xl bg-[#0B291E] text-white flex items-center justify-between gap-4">
                        <div>
                          <p className="text-[11px] text-emerald-300 font-medium">Single-Use Ride OTP</p>
                          <p className="text-xs text-emerald-100/80">
                            Booking {String(meta.bookingCode || '')}
                          </p>
                        </div>
                        <span className="font-mono-tabular text-2xl font-bold tracking-[0.25em] text-white">
                          {meta.otpCode}
                        </span>
                      </div>
                    )}

                    {/* Live Tracking Map inside Chat */}
                    {msg.messageType === 'live_map' && typeof meta.bookingId === 'number' && (
                      <div className="mb-2 space-y-2 w-full min-w-[260px] sm:min-w-[340px]">
                        {(() => {
                          const liveBk = studentState?.bookings.find((b) => b.id === meta.bookingId);
                          const pickup = {
                            lat: Number(meta.pickupLat),
                            lng: Number(meta.pickupLng),
                            label: String(meta.pickupAddress || 'Pickup'),
                          };
                          const drop = {
                            lat: Number(meta.dropLat),
                            lng: Number(meta.dropLng),
                            label: String(meta.dropAddress || 'Drop'),
                          };
                          const isStillActive = liveBk?.status === 'ride_started';
                          return (
                            <>
                              <RideLiveMap
                                pickup={pickup}
                                drop={drop}
                                driverLocation={isStillActive ? liveBk?.latestLocation || null : null}
                                heightClass="h-48"
                              />
                              <p className="text-[11px] text-emerald-800 font-medium">
                                {isStillActive
                                  ? liveBk?.latestLocation
                                    ? `Live EV Bike GPS updated ${formatTime(liveBk.latestLocation.recordedAt)}`
                                    : 'Waiting for driver GPS signal...'
                                  : 'Ride ended · Live location sharing stopped'}
                              </p>
                            </>
                          );
                        })()}
                      </div>
                    )}

                    <p className="text-sm whitespace-pre-line leading-relaxed">{msg.content}</p>

                    <div
                      className={`mt-1 flex items-center justify-end gap-1.5 text-[11px] ${
                        isStudent ? 'text-emerald-200/80' : 'text-slate-400'
                      }`}
                    >
                      <span className="font-mono-tabular">{formatTime(msg.createdAt)}</span>
                      {isStudent && <CheckCheck className="w-3.5 h-3.5 text-emerald-400" />}
                    </div>
                  </div>
                </motion.div>
              );
            })}

            {/* Live Ride Banner Card if an active ride exists and not scrolled */}
            {activeLiveBooking && (
              <div className="bg-white border border-emerald-700/25 rounded-2xl p-3.5 shadow-sm space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-emerald-950">
                    Active Ride {activeLiveBooking.bookingCode} · Live GPS Tracking
                  </span>
                  <span className="font-mono-tabular text-emerald-700 font-semibold">IN PROGRESS</span>
                </div>
                <RideLiveMap
                  pickup={{
                    lat: activeLiveBooking.pickupLat,
                    lng: activeLiveBooking.pickupLng,
                    label: activeLiveBooking.pickupAddress,
                  }}
                  drop={{
                    lat: activeLiveBooking.dropLat,
                    lng: activeLiveBooking.dropLng,
                    label: activeLiveBooking.dropAddress,
                  }}
                  driverLocation={activeLiveBooking.latestLocation}
                  heightClass="h-48"
                />
              </div>
            )}

            {isTyping && (
              <div className="flex justify-start">
                <div className="bg-white border border-emerald-950/10 rounded-2xl rounded-bl-sm px-4 py-3 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-700 animate-bounce" />
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-700 animate-bounce [animation-delay:150ms]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-700 animate-bounce [animation-delay:300ms]" />
                </div>
              </div>
            )}

            <div ref={chatEndRef} />

            {unreadWhileScrolled > 0 && (
              <button
                type="button"
                onClick={scrollToBottom}
                className="sticky bottom-3 left-1/2 -translate-x-1/2 px-3.5 py-1.5 rounded-full bg-[#0B291E] text-white text-xs font-semibold shadow-lg"
              >
                {unreadWhileScrolled} new message(s) ↓
              </button>
            )}
          </div>

          {/* Guided Conversational Drawers (inside Chat) */}
          {activePanel === 'pay' && studentState && (
            <div className="border-t border-emerald-950/10 bg-emerald-50/70 p-4 max-h-[55vh] overflow-y-auto">
              <div className="max-w-2xl mx-auto space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="font-display text-sm font-bold text-emerald-950">
                      UNIQRIDE {studentState.settings.subscriptionDays}-Day EV Pass — ₹{studentState.settings.subscriptionPriceInr}
                    </h3>
                    <p className="text-xs text-slate-600">
                      Pay via UPI QR, then upload your payment screenshot and UTR number for Admin verification.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActivePanel('none')}
                    className="p-2 rounded-xl hover:bg-emerald-950/10"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-start">
                  <UpiQrDisplay
                    upiId={studentState.settings.upiId}
                    payeeName={studentState.settings.upiPayeeName}
                    amountInr={studentState.settings.subscriptionPriceInr}
                    qrImageUrl={studentState.settings.upiQrImageUrl}
                  />

                  <form onSubmit={handleSubmitPayment} className="bg-white border border-emerald-900/15 rounded-2xl p-4 space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-emerald-950 mb-1">
                        1. Upload Payment Screenshot
                      </label>
                      <label className="flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl border border-dashed border-emerald-700/40 bg-emerald-50/50 text-xs font-medium text-emerald-900 cursor-pointer hover:bg-emerald-50">
                        <Upload className="w-4 h-4" />
                        {paymentScreenshotData ? 'Screenshot Attached ✓' : 'Select Screenshot Image'}
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void handlePaymentFileSelect(f);
                          }}
                        />
                      </label>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-emerald-950 mb-1">
                        2. UTR / Transaction Reference Number
                      </label>
                      <input
                        type="text"
                        required
                        value={utrNumber}
                        onChange={(e) => setUtrNumber(e.target.value)}
                        placeholder="e.g. 432198765432"
                        className="w-full px-3 py-2 text-sm font-mono-tabular bg-white border border-emerald-900/15 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-600"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={isSubmitting || !paymentScreenshotData || !utrNumber.trim()}
                      className="w-full py-2.5 px-4 rounded-xl bg-[#0B291E] hover:bg-emerald-900 disabled:opacity-50 text-white text-xs font-semibold transition-colors min-h-[44px]"
                    >
                      {isSubmitting ? 'Submitting...' : 'Submit Payment for Admin Verification'}
                    </button>
                  </form>
                </div>
              </div>
            </div>
          )}

          {activePanel === 'book' && studentState && (
            <div className="border-t border-emerald-950/10 bg-emerald-50/70 p-4 max-h-[62vh] overflow-y-auto">
              <div className="max-w-2xl mx-auto space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="font-display text-sm font-bold text-emerald-950">
                      Pre-Book EV Bike Ride (Up to 7 Days Ahead)
                    </h3>
                    <p className="text-xs text-slate-600">
                      EV bikes only · No on-demand rides · Admin assigns a verified rider
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActivePanel('none')}
                    className="p-2 rounded-xl hover:bg-emerald-950/10"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <PlaceAutocompleteInput
                    label="1. Pickup Location"
                    placeholder="Search campus gate or hostel..."
                    value={pickupLoc}
                    onSelect={setPickupLoc}
                  />
                  <PlaceAutocompleteInput
                    label="2. Destination"
                    placeholder="Search academic block or drop point..."
                    value={dropLoc}
                    onSelect={setDropLoc}
                  />
                </div>

                {pickupLoc && dropLoc && (
                  <RideLiveMap pickup={pickupLoc} drop={dropLoc} heightClass="h-44" />
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-emerald-950 mb-1.5">
                      <Calendar className="w-3.5 h-3.5 inline mr-1" />
                      3. Ride Date (Today – +7 Days)
                    </label>
                    <div className="flex gap-1.5 overflow-x-auto pb-1">
                      {upcomingDates.map((d) => (
                        <button
                          key={d.value}
                          type="button"
                          onClick={() => setRideDate(d.value)}
                          className={`px-3 py-2 rounded-xl text-left shrink-0 border text-xs transition-colors ${
                            rideDate === d.value
                              ? 'bg-[#0B291E] text-white border-[#0B291E]'
                              : 'bg-white text-slate-800 border-emerald-900/15 hover:bg-emerald-50'
                          }`}
                        >
                          <div className="font-semibold">{d.label}</div>
                          <div className="text-[10px] opacity-80">{d.sub}</div>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-emerald-950 mb-1.5">
                      <Clock className="w-3.5 h-3.5 inline mr-1" />
                      4. Pickup Time
                    </label>
                    <input
                      type="time"
                      value={pickupTime}
                      onChange={(e) => setPickupTime(e.target.value)}
                      className="w-full px-3 py-2.5 text-sm font-mono-tabular bg-white border border-emerald-900/15 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-600"
                    />
                  </div>
                </div>

                {pickupLoc && dropLoc && (
                  <div className="bg-white border border-emerald-900/15 rounded-xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="text-xs space-y-1">
                      <p className="font-semibold text-emerald-950">
                        EV Bike Summary · {rideDate} at {pickupTime}
                      </p>
                      <p className="text-slate-600 truncate max-w-md">
                        {pickupLoc.address} → {dropLoc.address}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleConfirmBooking}
                      disabled={isSubmitting}
                      className="px-4 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white text-xs font-semibold whitespace-nowrap min-h-[44px]"
                    >
                      {isSubmitting ? 'Submitting...' : 'Confirm EV Bike Booking'}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {activePanel === 'cancel' && studentState && (
            <div className="border-t border-emerald-950/10 bg-amber-50/70 p-4">
              <form onSubmit={handleSubmitCancellation} className="max-w-2xl mx-auto space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-sm font-bold text-slate-900">Request Booking Cancellation</h3>
                  <button type="button" onClick={() => setActivePanel('none')} className="p-1.5">
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <select
                  value={cancelBookingId ?? ''}
                  onChange={(e) => setCancelBookingId(Number(e.target.value))}
                  required
                  className="w-full px-3 py-2.5 text-sm bg-white border border-slate-300 rounded-xl"
                >
                  <option value="">Select booking to cancel...</option>
                  {cancellableBookings.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.bookingCode} · {b.rideDate} {b.pickupTime} ({b.pickupAddress})
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  required
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  placeholder="Reason for cancellation..."
                  className="w-full px-3 py-2.5 text-sm bg-white border border-slate-300 rounded-xl"
                />
                <button
                  type="submit"
                  disabled={isSubmitting || !cancelBookingId || !cancelReason.trim()}
                  className="px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-semibold min-h-[44px]"
                >
                  Submit Cancellation Request
                </button>
              </form>
            </div>
          )}

          {/* Quick Reply Action Bar */}
          <div className="px-3 md:px-6 py-2 bg-white border-t border-emerald-950/10 flex items-center gap-2 overflow-x-auto shrink-0">
            {!studentState ? (
              guestStep === 'choose_action' ? (
                <>
                  <button
                    type="button"
                    onClick={startGuestRegistration}
                    className="px-4 py-2 rounded-xl bg-[#0B291E] text-white text-xs font-semibold whitespace-nowrap min-h-[40px]"
                  >
                    Create Student Account
                  </button>
                  <button
                    type="button"
                    onClick={startGuestLogin}
                    className="px-4 py-2 rounded-xl bg-emerald-50 text-emerald-950 border border-emerald-900/15 text-xs font-semibold whitespace-nowrap min-h-[40px]"
                  >
                    Returning Student Login
                  </button>
                  <button
                    type="button"
                    onClick={startForgotPassword}
                    className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold whitespace-nowrap min-h-[40px]"
                  >
                    Forgot Password
                  </button>
                </>
              ) : guestStep === 'reg_college_disambiguate' ? (
                <>
                  {collegeCandidates.map((candidate) => (
                    <button
                      key={candidate}
                      type="button"
                      onClick={() => selectCollegeCandidate(candidate)}
                      className="px-3.5 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-950 border border-emerald-900/15 text-xs font-semibold whitespace-nowrap min-h-[40px]"
                    >
                      {candidate}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      setCollegeCandidates([]);
                      setGuestStep('choose_action');
                      pushGuestAssistant('No problem! Would you like to Create a Student Account or Log In?');
                    }}
                    className="px-3 py-1.5 rounded-xl text-xs text-slate-600 hover:bg-slate-100 whitespace-nowrap"
                  >
                    Back to options
                  </button>
                </>
              ) : (guestStep === 'reg_id_photo' || guestStep === 'reg_selfie') ? (
                <div className="flex items-center gap-2">
                  <label className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#0B291E] text-white text-xs font-semibold cursor-pointer min-h-[40px]">
                    {guestStep === 'reg_id_photo' ? <Upload className="w-4 h-4" /> : <Camera className="w-4 h-4" />}
                    {guestStep === 'reg_id_photo' ? 'Upload College ID Photo' : 'Upload Selfie'}
                    <input
                      type="file"
                      accept="image/*"
                      capture={guestStep === 'reg_selfie' ? 'user' : undefined}
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleGuestFileUpload(f, guestStep === 'reg_id_photo' ? 'id' : 'selfie');
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => setGuestStep('choose_action')}
                    className="px-3 py-2 rounded-xl text-xs text-slate-600 hover:bg-slate-100 min-h-[40px]"
                  >
                    Restart
                  </button>
                </div>
              ) : (
                <>
                  {(guestStep === 'login_identifier' || guestStep === 'login_password') && (
                    <button
                      type="button"
                      onClick={startForgotPassword}
                      className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold whitespace-nowrap min-h-[40px]"
                    >
                      Forgot Password
                    </button>
                  )}
                  {guestStep === 'forgot_waiting_approval' && (
                    <button
                      type="button"
                      onClick={() => void checkForgotPasswordApproval(true)}
                      className="px-3.5 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-950 border border-emerald-900/15 text-xs font-semibold whitespace-nowrap min-h-[40px]"
                    >
                      Check Approval Status
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setCollegeCandidates([]);
                      setForgotDraft({ email: '', phone: '', requestId: null, requestSecret: '', newPassword: '' });
                      setGuestStep('choose_action');
                      pushGuestAssistant('No problem! Would you like to Create a Student Account or Log In?');
                    }}
                    className="px-3 py-1.5 rounded-xl text-xs text-slate-600 hover:bg-slate-100 whitespace-nowrap"
                  >
                    Back to options
                  </button>
                </>
              )
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setActivePanel(activePanel === 'book' ? 'none' : 'book')}
                  disabled={
                    studentState.student.verificationStatus !== 'approved' ||
                    !studentState.activeSubscription
                  }
                  className="px-3.5 py-2 rounded-xl bg-[#0B291E] text-white disabled:opacity-40 text-xs font-semibold whitespace-nowrap inline-flex items-center gap-1.5 min-h-[40px]"
                >
                  <Bike className="w-3.5 h-3.5" />
                  Book EV Ride
                </button>
                <button
                  type="button"
                  onClick={() => setActivePanel(activePanel === 'pay' ? 'none' : 'pay')}
                  disabled={studentState.student.verificationStatus !== 'approved'}
                  className="px-3.5 py-2 rounded-xl bg-emerald-50 text-emerald-950 border border-emerald-900/15 disabled:opacity-40 text-xs font-semibold whitespace-nowrap inline-flex items-center gap-1.5 min-h-[40px]"
                >
                  <CreditCard className="w-3.5 h-3.5" />
                  Subscription (₹{studentState.settings.subscriptionPriceInr})
                </button>
                <button
                  type="button"
                  onClick={() => void handleQuickChatSummary('bookings')}
                  className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-medium whitespace-nowrap inline-flex items-center gap-1.5 min-h-[40px]"
                >
                  <MapPin className="w-3.5 h-3.5" />
                  My Bookings
                </button>
                <button
                  type="button"
                  onClick={() => void handleQuickChatSummary('payments')}
                  className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-medium whitespace-nowrap min-h-[40px]"
                >
                  Payment History
                </button>
                <button
                  type="button"
                  onClick={() => void handleQuickChatSummary('history')}
                  className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-medium whitespace-nowrap inline-flex items-center gap-1.5 min-h-[40px]"
                >
                  <History className="w-3.5 h-3.5" />
                  Ride History
                </button>
                {cancellableBookings.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setActivePanel(activePanel === 'cancel' ? 'none' : 'cancel')}
                    className="px-3.5 py-2 rounded-xl bg-amber-50 text-amber-900 border border-amber-200 text-xs font-medium whitespace-nowrap min-h-[40px]"
                  >
                    Request Cancellation
                  </button>
                )}
              </>
            )}
          </div>

          {/* Chat Composer */}
          <form
            onSubmit={handleSendText}
            className="p-3 md:px-6 bg-white border-t border-emerald-950/10 flex items-center gap-2 shrink-0"
          >
            <input
              type={
                guestStep === 'reg_password' ||
                guestStep === 'login_password' ||
                guestStep === 'forgot_new_password' ||
                guestStep === 'forgot_confirm_password'
                  ? 'password'
                  : 'text'
              }
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              disabled={
                isSubmitting ||
                guestStep === 'reg_id_photo' ||
                guestStep === 'reg_selfie' ||
                guestStep === 'forgot_waiting_approval'
              }
              placeholder={
                guestStep === 'reg_password' || guestStep === 'login_password'
                  ? 'Enter password securely...'
                  : guestStep === 'forgot_waiting_approval'
                    ? 'Waiting for Admin approval...'
                    : guestStep === 'forgot_new_password'
                      ? 'Enter new password securely...'
                      : guestStep === 'forgot_confirm_password'
                        ? 'Confirm your new password...'
                        : guestStep === 'reg_id_photo' || guestStep === 'reg_selfie'
                          ? 'Use the upload button above...'
                          : 'Type a message or command...'
              }
              className="flex-1 px-4 py-2.5 text-sm bg-emerald-950/5 border border-emerald-950/10 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-600 min-h-[44px]"
            />
            <button
              type="submit"
              disabled={isSubmitting || !inputText.trim()}
              className="w-11 h-11 rounded-xl bg-[#0B291E] hover:bg-emerald-900 disabled:opacity-40 text-white flex items-center justify-center shrink-0 transition-colors"
              aria-label="Send message"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </main>
      </div>

      {/* SOS Confirmation & Countdown Modal */}
      {sosModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-6 space-y-4 shadow-2xl border border-red-200">
            <div className="flex items-center gap-3 text-red-700">
              <ShieldAlert className="w-7 h-7 shrink-0" />
              <div>
                <h3 className="font-display text-lg font-bold">Emergency SOS Alert</h3>
                <p className="text-xs text-slate-600">
                  Notifies Admin dispatch &amp; emergency contact immediately.
                </p>
              </div>
            </div>

            {sosCountdown !== null && (
              <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-center">
                <p className="text-xs font-medium text-red-900">Sending SOS automatically in</p>
                <p className="font-mono-tabular text-4xl font-extrabold text-red-700 mt-1">
                  {sosCountdown}s
                </p>
              </div>
            )}

            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleCancelSos}
                disabled={sosSending}
                className="flex-1 py-2.5 px-4 rounded-xl border border-slate-300 text-slate-800 text-xs font-semibold hover:bg-slate-50 min-h-[44px]"
              >
                Cancel SOS
              </button>
              <button
                type="button"
                onClick={() => void executeSosAlert()}
                disabled={sosSending}
                className="flex-1 py-2.5 px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold min-h-[44px]"
              >
                {sosSending ? 'Sending...' : 'Send SOS Now'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
