import crypto from 'crypto';
import { Router } from 'express';
import {
  generateBookingCode,
  hashPassword,
  saveBase64Image,
  signSessionToken,
  verifyPassword,
} from '../lib/auth-utils.ts';
import { resolveCollegeInput } from '../lib/college-resolver.ts';
import { createEphemeralAuthClient, requireSupabaseAdmin } from '../lib/supabase-admin.ts';
import {
  appendStudentChatMessage,
  AuthedRequest,
  checkAndSendExpiryReminder,
  createNotification,
  ensureSupabaseAuthUser,
  getOrCreateStudentConversation,
  getPublicSettings,
  mapBookingRow,
  mapCancellationRow,
  mapChatMessageRow,
  mapDriverLocationRow,
  mapPaymentRow,
  mapRideHistoryRow,
  mapSosAlertRow,
  mapStudentRow,
  mapSubscriptionRow,
  requireAuth,
} from './helpers.ts';
import { broadcastToAdmin, broadcastToStudent } from './ws.ts';

export const studentRouter = Router();

const ipResetAttempts = new Map<string, number[]>();

function isIpRateLimited(ip: string, maxAttempts = 12, windowMs = 15 * 60 * 1000): boolean {
  const now = Date.now();
  const recent = (ipResetAttempts.get(ip) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= maxAttempts) {
    ipResetAttempts.set(ip, recent);
    return true;
  }
  recent.push(now);
  ipResetAttempts.set(ip, recent);
  return false;
}

async function hydrateStudentState(studentId: number) {
  const supabaseAdmin = requireSupabaseAdmin();

  const { data: studentRow, error: studentErr } = await supabaseAdmin
    .from('students')
    .select('*')
    .eq('id', studentId)
    .maybeSingle();
  if (studentErr) throw new Error(studentErr.message);
  if (!studentRow) return null;

  const { data: profileRow, error: profileErr } = await supabaseAdmin
    .from('profiles')
    .select('id, full_name, phone, email, avatar_url')
    .eq('id', studentRow.profile_id)
    .maybeSingle();
  if (profileErr) throw new Error(profileErr.message);
  if (!profileRow) return null;

  const conv = await getOrCreateStudentConversation(studentId);

  const [msgRes, subRes, payRes, bookingRes, cancelRes, sosRes, histRes, settings] =
    await Promise.all([
      supabaseAdmin
        .from('chat_messages')
        .select('*')
        .eq('conversation_id', conv.id)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true }),
      supabaseAdmin
        .from('subscriptions')
        .select('*')
        .eq('student_id', studentId)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('payments')
        .select('*')
        .eq('student_id', studentId)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('bookings')
        .select('*')
        .eq('student_id', studentId)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('cancellation_requests')
        .select('*')
        .eq('student_id', studentId)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('sos_alerts')
        .select('*')
        .eq('student_id', studentId)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('ride_history')
        .select('*')
        .eq('student_id', studentId)
        .order('completed_at', { ascending: false }),
      getPublicSettings(),
    ]);

  if (msgRes.error) throw new Error(msgRes.error.message);
  if (subRes.error) throw new Error(subRes.error.message);
  if (payRes.error) throw new Error(payRes.error.message);
  if (bookingRes.error) throw new Error(bookingRes.error.message);
  if (cancelRes.error) throw new Error(cancelRes.error.message);
  if (sosRes.error) throw new Error(sosRes.error.message);
  if (histRes.error) throw new Error(histRes.error.message);

  const messages = (msgRes.data || []).map(mapChatMessageRow);
  const subList = (subRes.data || []).map(mapSubscriptionRow);
  const now = new Date();
  const activeSubscription =
    subList.find((s) => s.status === 'active' && s.expiresAt && new Date(s.expiresAt) > now) || null;
  const paymentList = (payRes.data || []).map(mapPaymentRow);
  const bookingRows = (bookingRes.data || []).map(mapBookingRow);

  const bookingIds = bookingRows.map((b) => b.id);
  const driverIds = Array.from(
    new Set(bookingRows.map((b) => b.driverId).filter((d): d is number => typeof d === 'number'))
  );

  let otps: any[] = [];
  let driverRows: any[] = [];
  let driverProfiles: any[] = [];
  let driverDocs: any[] = [];
  let activeLocations: any[] = [];

  if (bookingIds.length > 0) {
    const [otpRes, locRes] = await Promise.all([
      supabaseAdmin
        .from('booking_otp')
        .select('id, booking_id, otp_code, is_used, expires_at')
        .in('booking_id', bookingIds),
      supabaseAdmin
        .from('driver_locations')
        .select('*')
        .in('booking_id', bookingIds)
        .order('recorded_at', { ascending: false }),
    ]);
    if (otpRes.error) throw new Error(otpRes.error.message);
    if (locRes.error) throw new Error(locRes.error.message);
    otps = otpRes.data || [];
    activeLocations = (locRes.data || []).map(mapDriverLocationRow);
  }

  if (driverIds.length > 0) {
    const [drvRes, docRes] = await Promise.all([
      supabaseAdmin.from('drivers').select('*').in('id', driverIds),
      supabaseAdmin
        .from('driver_documents')
        .select('driver_id, doc_type, file_url')
        .in('driver_id', driverIds)
        .eq('doc_type', 'profile_photo'),
    ]);
    if (drvRes.error) throw new Error(drvRes.error.message);
    if (docRes.error) throw new Error(docRes.error.message);
    driverRows = drvRes.data || [];
    driverDocs = docRes.data || [];

    const drvProfileIds = Array.from(new Set(driverRows.map((d) => d.profile_id)));
    if (drvProfileIds.length > 0) {
      const { data: profs, error: profErr } = await supabaseAdmin
        .from('profiles')
        .select('id, full_name, phone')
        .in('id', drvProfileIds);
      if (profErr) throw new Error(profErr.message);
      driverProfiles = profs || [];
    }
  }

  const enrichedBookings = bookingRows.map((b) => {
    const otp = otps.find((o) => o.booking_id === b.id);
    const drv = driverRows.find((d) => d.id === b.driverId);
    const drvProf = drv ? driverProfiles.find((p) => p.id === drv.profile_id) : null;
    const drvPhoto = driverDocs.find(
      (doc) => doc.driver_id === b.driverId && doc.doc_type === 'profile_photo'
    );
    const latestLoc = activeLocations.find((l) => l.bookingId === b.id) || null;

    let activeOtp: { otpCode: string; expiresAt: string } | null = null;
    if (otp && !otp.is_used && new Date(otp.expires_at) > now) {
      // Prefer the otp_card message metadata so booking_otp never has to store plaintext OTPs
      const matchingCard = [...messages]
        .reverse()
        .find(
          (m) =>
            m.messageType === 'otp_card' &&
            Number(m.metadataJson?.bookingId) === b.id &&
            typeof m.metadataJson?.otpCode === 'string'
        );
      const otpCode =
        (matchingCard?.metadataJson?.otpCode as string | undefined) ||
        (typeof otp.otp_code === 'string' ? otp.otp_code : undefined);
      if (otpCode) {
        activeOtp = { otpCode, expiresAt: otp.expires_at };
      }
    }

    return {
      ...b,
      otp: activeOtp,
      driver:
        drv && drvProf
          ? {
              id: drv.id,
              fullName: drvProf.full_name,
              phone: drvProf.phone,
              evBikeModel: drv.ev_bike_model,
              vehicleRegNumber: drv.vehicle_reg_number,
              photoUrl: drvPhoto?.file_url || null,
            }
          : null,
      latestLocation: latestLoc,
    };
  });

  const mappedStudent = mapStudentRow(studentRow);

  return {
    student: {
      id: mappedStudent.id,
      profileId: profileRow.id,
      fullName: profileRow.full_name,
      phone: profileRow.phone,
      email: profileRow.email,
      collegeName: mappedStudent.collegeName,
      collegeInputRaw: mappedStudent.collegeInputRaw,
      collegeIdNumber: mappedStudent.collegeIdNumber,
      collegeIdPhotoUrl: mappedStudent.collegeIdPhotoUrl,
      selfieUrl: mappedStudent.selfieUrl,
      verificationStatus: mappedStudent.verificationStatus,
      rejectionReason: mappedStudent.rejectionReason,
      createdAt: mappedStudent.createdAt,
    },
    activeSubscription,
    subscriptions: subList,
    payments: paymentList,
    bookings: enrichedBookings,
    cancellations: (cancelRes.data || []).map(mapCancellationRow),
    sosAlerts: (sosRes.data || []).map(mapSosAlertRow),
    rideHistory: (histRes.data || []).map(mapRideHistoryRow),
    conversation: conv,
    messages,
    settings,
  };
}

// POST /api/student/resolve-college
studentRouter.post('/resolve-college', (req, res) => {
  const input = String(req.body?.input || '');
  const result = resolveCollegeInput(input);
  return res.json(result);
});

// POST /api/student/register
studentRouter.post('/register', async (req, res) => {
  let supabaseAdmin: ReturnType<typeof requireSupabaseAdmin> | null = null;
  let createdAuthUserId: string | null = null;
  let createdProfileId: number | null = null;

  try {
    supabaseAdmin = requireSupabaseAdmin();
    const {
      fullName,
      phone,
      email,
      collegeName,
      collegeInputRaw,
      collegeIdNumber,
      password,
      collegeIdPhotoData,
      selfieData,
    } = req.body || {};

    if (
      !fullName?.trim() ||
      !phone?.trim() ||
      !email?.trim() ||
      !collegeName?.trim() ||
      !collegeIdNumber?.trim() ||
      !password ||
      !collegeIdPhotoData ||
      !selfieData
    ) {
      return res.status(400).json({ error: 'All student registration fields and photos are required.' });
    }

    const trimmedName = String(fullName).trim();
    if (trimmedName.length < 2) {
      return res.status(400).json({ error: 'Full name must be at least 2 characters long.' });
    }
    const trimmedCollegeId = String(collegeIdNumber).trim();
    if (trimmedCollegeId.length < 2) {
      return res.status(400).json({ error: 'College ID number must be at least 2 characters long.' });
    }

    const collegeResolution = resolveCollegeInput(String(collegeName));
    if (collegeResolution.status !== 'resolved') {
      return res.status(400).json({
        error: 'Please enter or select your complete official full college name before registering.',
      });
    }
    const verifiedCollegeName = collegeResolution.fullName;
    const rawCollegeInput = String(collegeInputRaw || collegeName).trim();

    const cleanPhone = String(phone).replace(/\s+/g, '');
    if (!/^\+?[0-9]{10,14}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    const [byEmailRes, byPhoneRes] = await Promise.all([
      supabaseAdmin.from('profiles').select('id').eq('email', cleanEmail).limit(1),
      supabaseAdmin.from('profiles').select('id').eq('phone', cleanPhone).limit(1),
    ]);

    if (byEmailRes.error) throw new Error(byEmailRes.error.message);
    if (byPhoneRes.error) throw new Error(byPhoneRes.error.message);
    if ((byEmailRes.data && byEmailRes.data.length > 0) || (byPhoneRes.data && byPhoneRes.data.length > 0)) {
      return res.status(409).json({
        error: 'An account with this mobile number or email address already exists. Please log in instead.',
      });
    }

    const collegeIdPhotoUrl = await saveBase64Image(collegeIdPhotoData, 'student_college_id');
    const selfieUrl = await saveBase64Image(selfieData, 'student_selfie');
    const passwordStr = String(password);
    const passwordHash = hashPassword(passwordStr);

    // 1. Create Supabase Auth user (email_confirm: true because UNIQRIDE onboarding uses Admin document verification)
    const { data: authCreated, error: authCreateErr } = await supabaseAdmin.auth.admin.createUser({
      email: cleanEmail,
      password: passwordStr,
      email_confirm: true,
      user_metadata: {
        role: 'student',
        full_name: trimmedName,
      },
    });
    if (authCreateErr || !authCreated?.user) {
      if (authCreateErr?.message?.toLowerCase().includes('already')) {
        return res.status(409).json({
          error: 'An account with this email address already exists in Supabase Auth. Please log in instead.',
        });
      }
      throw new Error(authCreateErr?.message || 'Failed to create Supabase Auth account.');
    }
    createdAuthUserId = authCreated.user.id;

    // 2. Insert profile -> student -> chat_conversation -> initial chat_messages
    const { data: profile, error: profErr } = await supabaseAdmin
      .from('profiles')
      .insert({
        auth_user_id: createdAuthUserId,
        uid: createdAuthUserId,
        role: 'student',
        full_name: trimmedName,
        phone: cleanPhone,
        email: cleanEmail,
        password_hash: passwordHash,
        avatar_url: selfieUrl,
      })
      .select('*')
      .single();
    if (profErr || !profile) {
      throw new Error(profErr?.message || 'Failed to create student profile.');
    }
    createdProfileId = profile.id;

    const { data: student, error: stuErr } = await supabaseAdmin
      .from('students')
      .insert({
        profile_id: profile.id,
        college_name: verifiedCollegeName,
        college_input_raw: rawCollegeInput,
        college_id_number: String(collegeIdNumber).trim(),
        college_id_photo_url: collegeIdPhotoUrl,
        selfie_url: selfieUrl,
        verification_status: 'pending',
      })
      .select('*')
      .single();
    if (stuErr || !student) {
      throw new Error(stuErr?.message || 'Failed to create student record.');
    }

    const { data: conv, error: convErr } = await supabaseAdmin
      .from('chat_conversations')
      .insert({
        student_id: student.id,
        current_step: 'awaiting_verification',
        state_json: {},
        unread_count: 1,
      })
      .select('*')
      .single();
    if (convErr || !conv) {
      throw new Error(convErr?.message || 'Failed to create student conversation.');
    }

    const { error: msgErr } = await supabaseAdmin.from('chat_messages').insert([
      {
        conversation_id: conv.id,
        sender_role: 'assistant',
        message_type: 'text',
        content: "Welcome to UNIQRIDE! Let's create your student account. I'll guide you step by step.",
        status: 'read',
      },
      {
        conversation_id: conv.id,
        sender_role: 'assistant',
        message_type: 'status_card',
        content:
          'Your registration has been submitted successfully. Your account is waiting for verification.',
        metadata_json: {
          event: 'verification_pending',
          verificationStatus: 'pending',
          collegeName: student.college_name,
          collegeIdNumber: student.college_id_number,
        },
        status: 'delivered',
      },
    ]);
    if (msgErr) throw new Error(msgErr.message);

    // Clear rollback handles once core records succeed
    const finalAuthId = createdAuthUserId;
    createdAuthUserId = null;
    createdProfileId = null;

    await createNotification({
      recipientRole: 'admin',
      title: 'New Student Verification Request',
      body: `${profile.full_name} (${student.college_name}) registered and is awaiting document verification.`,
      eventType: 'student_registered',
    });
    broadcastToAdmin('admin:refresh', { reason: 'student_registered', studentId: student.id });

    // 3. Mint real Supabase Auth JWT + refreshToken via signInWithPassword
    const authClient = createEphemeralAuthClient();
    const { data: signInData } = await authClient.auth.signInWithPassword({
      email: cleanEmail,
      password: passwordStr,
    });

    const token =
      signInData?.session?.access_token ||
      signSessionToken({
        profileId: profile.id,
        role: 'student',
        email: profile.email,
      });
    const refreshToken = signInData?.session?.refresh_token || null;

    const state = await hydrateStudentState(student.id);
    return res.status(201).json({
      token,
      refreshToken,
      authUserId: finalAuthId,
      ...state,
    });
  } catch (error: any) {
    // Compensating rollback to avoid orphan Auth users or partial profiles
    if (createdProfileId && supabaseAdmin) {
      try {
        await supabaseAdmin.from('profiles').delete().eq('id', createdProfileId);
      } catch {
        // ignore rollback cleanup failure
      }
    }
    if (createdAuthUserId && supabaseAdmin) {
      try {
        await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId);
      } catch {
        // ignore rollback cleanup failure
      }
    }
    console.error('Student register error:', error);
    return res.status(500).json({ error: error.message || 'Registration failed.' });
  }
});

// POST /api/student/login
studentRouter.post('/login', async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { identifier, password } = req.body || {};
    if (!identifier?.trim() || !password) {
      return res.status(400).json({ error: 'Phone/email and password are required.' });
    }
    const clean = String(identifier).trim();
    const isEmail = clean.includes('@');
    const passwordStr = String(password);

    let query = supabaseAdmin.from('profiles').select('*').eq('role', 'student');
    query = isEmail ? query.eq('email', clean.toLowerCase()) : query.eq('phone', clean.replace(/\s+/g, ''));

    const { data: profile, error: profErr } = await query.maybeSingle();
    if (profErr) throw new Error(profErr.message);

    if (!profile) {
      return res.status(401).json({ error: 'Invalid phone/email or password.' });
    }

    const authClient = createEphemeralAuthClient();
    let { data: signInData, error: signInErr } = await authClient.auth.signInWithPassword({
      email: profile.email,
      password: passwordStr,
    });

    // Legacy scrypt migration path: verify local password_hash and lazily sync into Supabase Auth
    if (signInErr || !signInData?.session) {
      if (!profile.password_hash || !verifyPassword(passwordStr, profile.password_hash)) {
        return res.status(401).json({ error: 'Invalid phone/email or password.' });
      }
      const syncedAuthId = await ensureSupabaseAuthUser({
        existingAuthUserId: profile.auth_user_id,
        email: profile.email,
        password: passwordStr,
        fullName: profile.full_name,
        role: 'student',
      });
      if (profile.auth_user_id !== syncedAuthId) {
        await supabaseAdmin
          .from('profiles')
          .update({
            auth_user_id: syncedAuthId,
            uid: syncedAuthId,
            updated_at: new Date().toISOString(),
          })
          .eq('id', profile.id);
      }
      const retry = await authClient.auth.signInWithPassword({
        email: profile.email,
        password: passwordStr,
      });
      signInData = retry.data;
    }

    const { data: student, error: stuErr } = await supabaseAdmin
      .from('students')
      .select('id')
      .eq('profile_id', profile.id)
      .maybeSingle();
    if (stuErr) throw new Error(stuErr.message);
    if (!student) {
      return res.status(404).json({ error: 'Student profile not found.' });
    }

    await checkAndSendExpiryReminder(student.id);

    const token =
      signInData?.session?.access_token ||
      signSessionToken({
        profileId: profile.id,
        role: 'student',
        email: profile.email,
      });
    const refreshToken = signInData?.session?.refresh_token || null;

    const state = await hydrateStudentState(student.id);
    return res.json({ token, refreshToken, ...state });
  } catch (error: any) {
    console.error('Student login error:', error);
    return res.status(500).json({ error: error.message || 'Login failed. Please try again.' });
  }
});

// POST /api/student/forgot-password/request
studentRouter.post('/forgot-password/request', async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isIpRateLimited(clientIp, 12, 15 * 60 * 1000)) {
      return res
        .status(429)
        .json({ error: 'Too many password reset requests. Please wait 15 minutes and try again.' });
    }

    const { email, phone } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = String(phone || '').replace(/\s+/g, '');

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid registered email address.' });
    }
    if (!/^\+?[0-9]{10,14}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid registered 10-digit mobile number.' });
    }

    const { data: profile, error: profErr } = await supabaseAdmin
      .from('profiles')
      .select('id, full_name, email, phone')
      .eq('role', 'student')
      .eq('email', cleanEmail)
      .eq('phone', cleanPhone)
      .maybeSingle();
    if (profErr) throw new Error(profErr.message);

    if (!profile) {
      return res.status(404).json({
        error: 'No registered student account matches both that email address and mobile number.',
      });
    }

    const { data: student, error: stuErr } = await supabaseAdmin
      .from('students')
      .select('id, college_name')
      .eq('profile_id', profile.id)
      .maybeSingle();
    if (stuErr) throw new Error(stuErr.message);
    if (!student) {
      return res.status(404).json({
        error: 'No registered student account matches both that email address and mobile number.',
      });
    }

    const fifteenMinAgoIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data: recentRequests, error: recentErr } = await supabaseAdmin
      .from('password_reset_requests')
      .select('id')
      .eq('student_id', student.id)
      .gte('created_at', fifteenMinAgoIso);
    if (recentErr) throw new Error(recentErr.message);

    if ((recentRequests || []).length >= 5) {
      return res.status(429).json({
        error: 'Too many password reset requests for this account. Please wait 15 minutes before trying again.',
      });
    }

    const requestSecret = crypto.randomBytes(32).toString('hex');
    const clientChallengeHash = hashPassword(requestSecret);

    // Expire previous pending/approved reset requests for this student
    await supabaseAdmin
      .from('password_reset_requests')
      .update({ status: 'expired' })
      .eq('student_id', student.id)
      .in('status', ['pending', 'approved']);

    const { data: created, error: createErr } = await supabaseAdmin
      .from('password_reset_requests')
      .insert({
        student_id: student.id,
        profile_id: profile.id,
        submitted_email: cleanEmail,
        submitted_phone: cleanPhone,
        status: 'pending',
        client_challenge_hash: clientChallengeHash,
      })
      .select('*')
      .single();
    if (createErr || !created) throw new Error(createErr?.message || 'Failed to create reset request.');

    await createNotification({
      recipientRole: 'admin',
      title: 'Password Reset Request Submitted',
      body: `${profile.full_name} (${profile.email} · ${profile.phone}) requested a password reset approval.`,
      eventType: 'password_reset_requested',
    });
    broadcastToAdmin('admin:refresh', {
      reason: 'password_reset_requested',
      requestId: created.id,
      studentId: student.id,
    });

    return res.status(201).json({
      ok: true,
      requestId: created.id,
      requestSecret,
      status: created.status,
    });
  } catch (error: any) {
    console.error('Forgot password request error:', error);
    return res.status(500).json({ error: 'Unable to submit password reset request right now.' });
  }
});

// POST /api/student/forgot-password/status
studentRouter.post('/forgot-password/status', async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { requestId, requestSecret, email, phone } = req.body || {};
    const idNum = Number(requestId);
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = String(phone || '').replace(/\s+/g, '');
    const cleanSecret = String(requestSecret || '').trim();

    if (!idNum || !cleanSecret || !cleanEmail || !cleanPhone) {
      return res.status(400).json({ error: 'Invalid password reset status check.' });
    }

    const { data: row, error } = await supabaseAdmin
      .from('password_reset_requests')
      .select('*')
      .eq('id', idNum)
      .eq('submitted_email', cleanEmail)
      .eq('submitted_phone', cleanPhone)
      .maybeSingle();
    if (error) throw new Error(error.message);

    if (!row || !verifyPassword(cleanSecret, row.client_challenge_hash)) {
      return res.status(404).json({ error: 'Password reset request not found.' });
    }

    if (row.status === 'approved' && row.approval_expires_at && new Date(row.approval_expires_at) <= new Date()) {
      await supabaseAdmin
        .from('password_reset_requests')
        .update({ status: 'expired' })
        .eq('id', row.id);
      return res.json({ status: 'expired' });
    }

    return res.json({
      status: row.status,
      adminNote: row.admin_note,
      approvalExpiresAt: row.approval_expires_at,
    });
  } catch (error: any) {
    console.error('Forgot password status error:', error);
    return res.status(500).json({ error: 'Failed to check password reset request status.' });
  }
});

// POST /api/student/forgot-password/complete
studentRouter.post('/forgot-password/complete', async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isIpRateLimited(clientIp, 12, 15 * 60 * 1000)) {
      return res.status(429).json({ error: 'Too many requests. Please wait before trying again.' });
    }

    const { requestId, requestSecret, email, phone, newPassword, confirmPassword } = req.body || {};
    const idNum = Number(requestId);
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = String(phone || '').replace(/\s+/g, '');
    const cleanSecret = String(requestSecret || '').trim();
    const passwordStr = String(newPassword || '');
    const confirmStr = String(confirmPassword || '');

    if (!idNum || !cleanSecret || !cleanEmail || !cleanPhone) {
      return res.status(400).json({ error: 'Valid password reset authorization is required.' });
    }
    if (passwordStr.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
    }
    if (passwordStr !== confirmStr) {
      return res.status(400).json({ error: 'New password and confirmation password do not match.' });
    }

    const { data: profile, error: profErr } = await supabaseAdmin
      .from('profiles')
      .select('id, auth_user_id, full_name, email')
      .eq('role', 'student')
      .eq('email', cleanEmail)
      .eq('phone', cleanPhone)
      .maybeSingle();
    if (profErr) throw new Error(profErr.message);
    if (!profile) {
      return res.status(404).json({ error: 'Matching registered student account not found.' });
    }

    const { data: student, error: stuErr } = await supabaseAdmin
      .from('students')
      .select('id')
      .eq('profile_id', profile.id)
      .maybeSingle();
    if (stuErr) throw new Error(stuErr.message);
    if (!student) {
      return res.status(404).json({ error: 'Matching registered student account not found.' });
    }

    const { data: row, error: rowErr } = await supabaseAdmin
      .from('password_reset_requests')
      .select('*')
      .eq('id', idNum)
      .eq('student_id', student.id)
      .eq('profile_id', profile.id)
      .eq('submitted_email', cleanEmail)
      .eq('submitted_phone', cleanPhone)
      .maybeSingle();
    if (rowErr) throw new Error(rowErr.message);

    if (!row || !verifyPassword(cleanSecret, row.client_challenge_hash)) {
      return res.status(403).json({ error: 'Unauthorized password reset request.' });
    }
    if (row.used_at !== null || row.status === 'completed') {
      return res.status(409).json({ error: 'This password reset authorization has already been used.' });
    }
    if (row.status !== 'approved') {
      return res.status(403).json({
        error:
          row.status === 'rejected'
            ? 'This password reset request was rejected by Admin.'
            : row.status === 'expired'
              ? 'This password reset request has expired. Please submit a new request.'
              : 'Admin approval is required before setting a new password.',
      });
    }
    if (!row.approval_expires_at || new Date(row.approval_expires_at) <= new Date()) {
      await supabaseAdmin
        .from('password_reset_requests')
        .update({ status: 'expired' })
        .eq('id', row.id);
      return res.status(410).json({
        error: 'Admin approval window has expired. Please submit a new Forgot Password request.',
      });
    }

    // Consume reset authorization atomically first
    const { data: consumed, error: consumeErr } = await supabaseAdmin
      .from('password_reset_requests')
      .update({ status: 'completed', used_at: new Date().toISOString() })
      .eq('id', row.id)
      .eq('status', 'approved')
      .is('used_at', null)
      .select('id')
      .maybeSingle();
    if (consumeErr) throw new Error(consumeErr.message);
    if (!consumed) {
      return res.status(409).json({ error: 'This password reset authorization has already been used.' });
    }

    // Update password in both Supabase Auth and profiles.password_hash
    const authUserId = await ensureSupabaseAuthUser({
      existingAuthUserId: profile.auth_user_id,
      email: profile.email,
      password: passwordStr,
      fullName: profile.full_name,
      role: 'student',
    });

    const newHash = hashPassword(passwordStr);
    const { error: updateProfErr } = await supabaseAdmin
      .from('profiles')
      .update({
        auth_user_id: authUserId,
        uid: authUserId,
        password_hash: newHash,
        updated_at: new Date().toISOString(),
      })
      .eq('id', profile.id);
    if (updateProfErr) throw new Error(updateProfErr.message);

    await appendStudentChatMessage({
      studentId: student.id,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: 'Your UNIQRIDE password has been updated successfully after Admin approval.',
      metadataJson: { event: 'password_reset_completed' },
    });

    broadcastToAdmin('admin:refresh', { reason: 'password_reset_completed', requestId: idNum });
    return res.json({ ok: true });
  } catch (error: any) {
    console.error('Forgot password complete error:', error);
    return res.status(500).json({ error: error.message || 'Failed to update password.' });
  }
});

// GET /api/student/state
studentRouter.get('/state', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    if (!req.auth?.studentId) {
      return res.status(404).json({ error: 'Student account not found.' });
    }
    await checkAndSendExpiryReminder(req.auth.studentId);
    const state = await hydrateStudentState(req.auth.studentId);
    return res.json(state);
  } catch (error: any) {
    console.error('Student state error:', error);
    return res.status(500).json({ error: 'Failed to load student chat state.' });
  }
});

// POST /api/student/chat
studentRouter.post('/chat', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });

    const { content, messageType, metadataJson } = req.body || {};
    if (!content?.trim()) {
      return res.status(400).json({ error: 'Message content cannot be empty.' });
    }

    const safeMessageType = messageType === 'image' ? 'image' : 'text';

    const userMsg = await appendStudentChatMessage({
      studentId,
      senderRole: 'student',
      messageType: safeMessageType,
      content: String(content).trim(),
      metadataJson,
    });

    const lower = String(content).trim().toLowerCase();
    let replyMsg = null;

    const state = await hydrateStudentState(studentId);
    if (state) {
      if (lower.includes('status') || lower.includes('verification') || lower.includes('subscription')) {
        const subText = state.activeSubscription
          ? `Active 28-Day EV Pass until ${new Date(state.activeSubscription.expiresAt!).toLocaleDateString('en-IN')}.`
          : 'No active subscription.';
        replyMsg = await appendStudentChatMessage({
          studentId,
          senderRole: 'assistant',
          messageType: 'status_card',
          content: `Account verification: ${state.student.verificationStatus.toUpperCase()}. ${subText}`,
          metadataJson: {
            event: 'status_summary',
            verificationStatus: state.student.verificationStatus,
            subscriptionStatus: state.activeSubscription ? 'active' : 'inactive',
          },
        });
      } else if (lower.includes('help') || lower.includes('support')) {
        replyMsg = await appendStudentChatMessage({
          studentId,
          senderRole: 'assistant',
          messageType: 'text',
          content:
            'You can use the quick actions below anytime to book an EV bike (up to 7 days in advance), check your subscription or ride history, request a cancellation, or trigger SOS support.',
        });
      }
    }

    return res.json({ userMsg, replyMsg });
  } catch (error: any) {
    console.error('Student chat error:', error);
    return res.status(500).json({ error: 'Failed to send message.' });
  }
});

// POST /api/student/chat/read
studentRouter.post('/chat/read', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });
    const conv = await getOrCreateStudentConversation(studentId);
    await supabaseAdmin.from('chat_conversations').update({ unread_count: 0 }).eq('id', conv.id);
    await supabaseAdmin
      .from('chat_messages')
      .update({ status: 'read' })
      .eq('conversation_id', conv.id)
      .eq('sender_role', 'assistant');
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: 'Failed to mark messages read.' });
  }
});

// POST /api/student/payments
studentRouter.post('/payments', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });

    const { data: student, error: stuErr } = await supabaseAdmin
      .from('students')
      .select('id, verification_status')
      .eq('id', studentId)
      .maybeSingle();
    if (stuErr) throw new Error(stuErr.message);

    if (!student || student.verification_status !== 'approved') {
      return res.status(403).json({
        error: 'Your student verification must be approved by Admin before submitting a subscription payment.',
      });
    }

    const { utrNumber, screenshotData } = req.body || {};
    const cleanUtr = String(utrNumber || '').trim().toUpperCase();
    if (!cleanUtr || cleanUtr.length < 6) {
      return res
        .status(400)
        .json({ error: 'Please enter a valid UTR / transaction reference number (min 6 characters).' });
    }
    if (!screenshotData) {
      return res.status(400).json({ error: 'Please upload your UPI payment screenshot.' });
    }

    const { data: dup, error: dupErr } = await supabaseAdmin
      .from('payments')
      .select('id')
      .eq('utr_number', cleanUtr)
      .maybeSingle();
    if (dupErr) throw new Error(dupErr.message);
    if (dup) {
      return res.status(409).json({ error: 'This UTR number has already been submitted.' });
    }

    const settings = await getPublicSettings();
    const screenshotUrl = await saveBase64Image(screenshotData, 'payment_proof');

    const { data: paymentRow, error: payErr } = await supabaseAdmin
      .from('payments')
      .insert({
        student_id: studentId,
        amount_inr: settings.subscriptionPriceInr,
        utr_number: cleanUtr,
        screenshot_url: screenshotUrl,
        status: 'pending',
      })
      .select('*')
      .single();
    if (payErr || !paymentRow) throw new Error(payErr?.message || 'Failed to save payment.');

    const payment = mapPaymentRow(paymentRow);

    await appendStudentChatMessage({
      studentId,
      senderRole: 'student',
      messageType: 'image',
      content: `Submitted UPI payment screenshot · UTR: ${cleanUtr} · Amount: ₹${settings.subscriptionPriceInr}`,
      metadataJson: { imageUrl: screenshotUrl, utrNumber: cleanUtr },
    });

    await appendStudentChatMessage({
      studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: `Subscription payment submitted (UTR: ${cleanUtr}). Your payment is pending Admin verification. Your 28-day EV pass will activate once verified.`,
      metadataJson: {
        event: 'payment_submitted',
        paymentId: payment.id,
        utrNumber: cleanUtr,
        amountInr: payment.amountInr,
        status: 'pending',
      },
    });

    await createNotification({
      recipientRole: 'admin',
      title: 'New Subscription Payment Submitted',
      body: `UTR ${cleanUtr} for ₹${settings.subscriptionPriceInr} awaiting verification.`,
      eventType: 'payment_submitted',
    });
    broadcastToAdmin('admin:refresh', { reason: 'payment_submitted', paymentId: payment.id });

    return res.status(201).json({ payment });
  } catch (error: any) {
    console.error('Payment submit error:', error);
    return res.status(500).json({ error: error.message || 'Failed to submit payment.' });
  }
});

// POST /api/student/bookings
studentRouter.post('/bookings', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });

    const { data: student, error: stuErr } = await supabaseAdmin
      .from('students')
      .select('id, verification_status')
      .eq('id', studentId)
      .maybeSingle();
    if (stuErr) throw new Error(stuErr.message);

    if (!student || student.verification_status !== 'approved') {
      return res.status(403).json({ error: 'Student account must be verified before booking rides.' });
    }

    const { data: activeSub, error: subErr } = await supabaseAdmin
      .from('subscriptions')
      .select('id, expires_at')
      .eq('student_id', studentId)
      .eq('status', 'active')
      .order('expires_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (subErr) throw new Error(subErr.message);

    if (!activeSub || !activeSub.expires_at || new Date(activeSub.expires_at) <= new Date()) {
      return res
        .status(403)
        .json({ error: 'An active 28-day UNIQRIDE subscription is required to pre-book EV bike rides.' });
    }

    const { pickupAddress, pickupLat, pickupLng, dropAddress, dropLat, dropLng, rideDate, pickupTime, vehicleType } =
      req.body || {};

    if (vehicleType && vehicleType !== 'EV_BIKE') {
      return res
        .status(400)
        .json({ error: 'Only EV bikes are allowed on UNIQRIDE. No cars, autos, or petrol bikes.' });
    }

    const cleanPickupAddress = String(pickupAddress || '').trim();
    const cleanDropAddress = String(dropAddress || '').trim();
    const cleanRideDate = String(rideDate || '').trim();
    const cleanPickupTime = String(pickupTime || '').trim();

    if (
      cleanPickupAddress.length < 2 ||
      cleanDropAddress.length < 2 ||
      typeof pickupLat !== 'number' ||
      !Number.isFinite(pickupLat) ||
      pickupLat < -90 ||
      pickupLat > 90 ||
      typeof pickupLng !== 'number' ||
      !Number.isFinite(pickupLng) ||
      pickupLng < -180 ||
      pickupLng > 180 ||
      typeof dropLat !== 'number' ||
      !Number.isFinite(dropLat) ||
      dropLat < -90 ||
      dropLat > 90 ||
      typeof dropLng !== 'number' ||
      !Number.isFinite(dropLng) ||
      dropLng < -180 ||
      dropLng > 180 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(cleanRideDate) ||
      !/^\d{2}:\d{2}$/.test(cleanPickupTime)
    ) {
      return res
        .status(400)
        .json({ error: 'Valid pickup, destination, coordinates, ride date (YYYY-MM-DD), and pickup time (HH:MM) are required.' });
    }

    // Validate 7-day pre-booking window (today up to +7 days in IST)
    const fmtIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const nowMs = Date.now();
    const todayStr = fmtIst.format(new Date(nowMs));
    const maxDateStr = fmtIst.format(new Date(nowMs + 7 * 24 * 60 * 60 * 1000));

    if (cleanRideDate < todayStr || cleanRideDate > maxDateStr) {
      return res.status(400).json({
        error: `Pre-booking is allowed only from today (${todayStr}) up to 7 days in advance (${maxDateStr}).`,
      });
    }

    const bookingCode = generateBookingCode();
    const { data: bookingRow, error: bookErr } = await supabaseAdmin
      .from('bookings')
      .insert({
        booking_code: bookingCode,
        student_id: studentId,
        vehicle_type: 'EV_BIKE',
        pickup_address: String(pickupAddress).trim(),
        pickup_lat: pickupLat,
        pickup_lng: pickupLng,
        drop_address: String(dropAddress).trim(),
        drop_lat: dropLat,
        drop_lng: dropLng,
        ride_date: String(rideDate),
        pickup_time: String(pickupTime),
        status: 'pending_admin',
      })
      .select('*')
      .single();
    if (bookErr || !bookingRow) throw new Error(bookErr?.message || 'Failed to create booking.');

    const booking = mapBookingRow(bookingRow);

    await appendStudentChatMessage({
      studentId,
      senderRole: 'assistant',
      messageType: 'booking_summary',
      content: `Booking request submitted (${booking.bookingCode}). Awaiting Admin approval and EV bike driver assignment.`,
      metadataJson: {
        event: 'booking_submitted',
        bookingId: booking.id,
        bookingCode: booking.bookingCode,
        vehicleType: 'EV_BIKE',
        pickupAddress: booking.pickupAddress,
        dropAddress: booking.dropAddress,
        rideDate: booking.rideDate,
        pickupTime: booking.pickupTime,
        status: booking.status,
      },
    });

    await createNotification({
      recipientRole: 'admin',
      title: `New EV Bike Pre-Booking (${booking.bookingCode})`,
      body: `${booking.pickupAddress} → ${booking.dropAddress} on ${booking.rideDate} at ${booking.pickupTime}`,
      eventType: 'booking_submitted',
    });
    broadcastToAdmin('admin:refresh', { reason: 'booking_submitted', bookingId: booking.id });

    return res.status(201).json({ booking });
  } catch (error: any) {
    console.error('Create booking error:', error);
    return res.status(500).json({ error: error.message || 'Failed to create booking.' });
  }
});

// POST /api/student/bookings/:id/cancel
studentRouter.post('/bookings/:id/cancel', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });

    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }
    const { reason } = req.body || {};
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      return res.status(400).json({ error: 'Please provide a cancellation reason (at least 3 characters).' });
    }

    const { data: bookingRow, error: bookErr } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', bookingId)
      .eq('student_id', studentId)
      .maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    if (['completed', 'cancelled', 'rejected'].includes(bookingRow.status)) {
      return res.status(400).json({ error: `Cannot cancel a booking that is already ${bookingRow.status}.` });
    }

    const { data: existingReq, error: exErr } = await supabaseAdmin
      .from('cancellation_requests')
      .select('id')
      .eq('booking_id', bookingId)
      .eq('status', 'pending')
      .maybeSingle();
    if (exErr) throw new Error(exErr.message);
    if (existingReq) {
      return res.status(409).json({ error: 'A cancellation request for this booking is already pending Admin review.' });
    }

    const { data: cancelRow, error: cancelErr } = await supabaseAdmin
      .from('cancellation_requests')
      .insert({
        booking_id: bookingId,
        student_id: studentId,
        reason: String(reason).trim(),
        status: 'pending',
      })
      .select('*')
      .single();
    if (cancelErr || !cancelRow) throw new Error(cancelErr?.message || 'Failed to submit cancellation.');

    const cancellation = mapCancellationRow(cancelRow);

    await appendStudentChatMessage({
      studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: `Cancellation request submitted for ${bookingRow.booking_code}. Waiting for Admin review.`,
      metadataJson: {
        event: 'cancellation_submitted',
        bookingId,
        bookingCode: bookingRow.booking_code,
        cancellationId: cancellation.id,
        status: 'pending',
      },
    });

    await createNotification({
      recipientRole: 'admin',
      title: `Cancellation Request (${bookingRow.booking_code})`,
      body: `Reason: ${cancellation.reason}`,
      eventType: 'cancellation_submitted',
    });
    broadcastToAdmin('admin:refresh', { reason: 'cancellation_submitted', cancellationId: cancellation.id });

    return res.status(201).json({ cancellation });
  } catch (error: any) {
    console.error('Cancellation request error:', error);
    return res.status(500).json({ error: error.message || 'Failed to submit cancellation request.' });
  }
});

// POST /api/student/sos
studentRouter.post('/sos', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });

    const { bookingId, lat, lng, message } = req.body || {};
    const settings = await getPublicSettings();

    const validCoords =
      typeof lat === 'number' &&
      Number.isFinite(lat) &&
      lat >= -90 &&
      lat <= 90 &&
      typeof lng === 'number' &&
      Number.isFinite(lng) &&
      lng >= -180 &&
      lng <= 180;

    const { data: alertRow, error: sosErr } = await supabaseAdmin
      .from('sos_alerts')
      .insert({
        student_id: studentId,
        booking_id: typeof bookingId === 'number' && Number.isFinite(bookingId) ? bookingId : null,
        lat: validCoords ? lat : null,
        lng: validCoords ? lng : null,
        message: String(message || 'Student triggered emergency SOS alert from UNIQRIDE chat.').trim(),
        emergency_contact_notified: settings.emergencyContactPhone,
        status: 'active',
      })
      .select('*')
      .single();
    if (sosErr || !alertRow) throw new Error(sosErr?.message || 'Failed to save SOS alert.');

    const alert = mapSosAlertRow(alertRow);

    const coordText =
      typeof alert.lat === 'number' && typeof alert.lng === 'number'
        ? ` Location: ${alert.lat.toFixed(5)}, ${alert.lng.toFixed(5)}.`
        : '';

    await appendStudentChatMessage({
      studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: `SOS request confirmation: Alert #${alert.id} is ACTIVE. Admin dispatch and emergency contact (${settings.emergencyContactPhone}) have been notified.${coordText}`,
      metadataJson: {
        event: 'sos_created',
        sosId: alert.id,
        status: alert.status,
        lat: alert.lat,
        lng: alert.lng,
        emergencyContact: settings.emergencyContactPhone,
      },
    });

    await createNotification({
      recipientRole: 'admin',
      title: `URGENT SOS ALERT #${alert.id}`,
      body: `${alert.message}${coordText}`,
      eventType: 'sos_alert',
    });

    broadcastToAdmin('admin:sos', alert);
    broadcastToStudent(studentId, 'student:refresh', { reason: 'sos_created' });

    return res.status(201).json({ alert });
  } catch (error: any) {
    console.error('SOS error:', error);
    return res.status(500).json({ error: error.message || 'Failed to send SOS alert.' });
  }
});
