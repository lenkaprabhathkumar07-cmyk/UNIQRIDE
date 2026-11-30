import { Router } from 'express';
import {
  generateFourDigitOtp,
  hashPassword,
  saveBase64Image,
  signSessionToken,
  verifyPassword,
} from '../lib/auth-utils.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import { createEphemeralAuthClient, requireSupabaseAdmin } from '../lib/supabase-admin.ts';
import {
  appendStudentChatMessage,
  AuthedRequest,
  createNotification,
  ensureSupabaseAuthUser,
  getSetting,
  mapBookingRow,
  mapDriverDocumentRow,
  mapDriverLocationRow,
  mapDriverRow,
  mapRideHistoryRow,
  requireAuth,
} from './helpers.ts';
import { broadcastToAdmin, broadcastToStudent } from './ws.ts';

export const driverRouter = Router();

async function hydrateDriverState(driverId: number) {
  const supabaseAdmin = requireSupabaseAdmin();

  const { data: driverRow, error: drvErr } = await supabaseAdmin
    .from('drivers')
    .select('*')
    .eq('id', driverId)
    .maybeSingle();
  if (drvErr) throw new Error(drvErr.message);
  if (!driverRow) return null;

  const { data: profileRow, error: profErr } = await supabaseAdmin
    .from('profiles')
    .select('id, full_name, phone, email, avatar_url')
    .eq('id', driverRow.profile_id)
    .maybeSingle();
  if (profErr) throw new Error(profErr.message);
  if (!profileRow) return null;

  const [docRes, bookRes, histRes] = await Promise.all([
    supabaseAdmin.from('driver_documents').select('*').eq('driver_id', driverId),
    supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('driver_id', driverId)
      .order('created_at', { ascending: false }),
    supabaseAdmin
      .from('ride_history')
      .select('*')
      .eq('driver_id', driverId)
      .order('completed_at', { ascending: false }),
  ]);

  if (docRes.error) throw new Error(docRes.error.message);
  if (bookRes.error) throw new Error(bookRes.error.message);
  if (histRes.error) throw new Error(histRes.error.message);

  const rawBookings = (bookRes.data || []).map(mapBookingRow);
  const studentIds = Array.from(new Set(rawBookings.map((b) => b.studentId)));

  let studentRows: any[] = [];
  let studentProfiles: any[] = [];
  if (studentIds.length > 0) {
    const { data: stData, error: stErr } = await supabaseAdmin
      .from('students')
      .select('id, profile_id, college_name')
      .in('id', studentIds);
    if (stErr) throw new Error(stErr.message);
    studentRows = stData || [];

    const stProfileIds = Array.from(new Set(studentRows.map((s) => s.profile_id)));
    if (stProfileIds.length > 0) {
      const { data: spData, error: spErr } = await supabaseAdmin
        .from('profiles')
        .select('id, full_name, phone')
        .in('id', stProfileIds);
      if (spErr) throw new Error(spErr.message);
      studentProfiles = spData || [];
    }
  }

  const mappedDriver = mapDriverRow(driverRow);

  return {
    driver: {
      id: mappedDriver.id,
      profileId: profileRow.id,
      fullName: profileRow.full_name,
      phone: profileRow.phone,
      email: profileRow.email,
      avatarUrl: profileRow.avatar_url ?? null,
      evBikeModel: mappedDriver.evBikeModel,
      vehicleRegNumber: mappedDriver.vehicleRegNumber,
      approvalStatus: mappedDriver.approvalStatus,
      isOnline: mappedDriver.isOnline,
      rejectionReason: mappedDriver.rejectionReason,
      totalEarnings: mappedDriver.totalEarnings,
      totalRides: mappedDriver.totalRides,
      createdAt: mappedDriver.createdAt,
    },
    documents: (docRes.data || []).map(mapDriverDocumentRow),
    bookings: rawBookings.map((b) => {
      const st = studentRows.find((s) => s.id === b.studentId);
      const sp = st ? studentProfiles.find((p) => p.id === st.profile_id) : null;
      return {
        ...b,
        studentName: sp?.full_name || 'Student',
        studentPhone: sp?.phone || '',
        collegeName: st?.college_name || '',
      };
    }),
    rideHistory: (histRes.data || []).map(mapRideHistoryRow),
  };
}

// POST /api/driver/register
driverRouter.post('/register', async (req, res) => {
  let supabaseAdmin: ReturnType<typeof requireSupabaseAdmin> | null = null;
  let createdAuthUserId: string | null = null;
  let createdProfileId: number | null = null;

  try {
    supabaseAdmin = requireSupabaseAdmin();
    const {
      fullName,
      phone,
      email,
      password,
      evBikeModel,
      vehicleRegNumber,
      profilePhotoData,
      drivingLicenceData,
      aadhaarData,
      rcDocumentData,
      vehiclePhotoData,
    } = req.body || {};

    if (
      !fullName?.trim() ||
      !phone?.trim() ||
      !email?.trim() ||
      !password ||
      !evBikeModel?.trim() ||
      !vehicleRegNumber?.trim() ||
      !profilePhotoData ||
      !drivingLicenceData ||
      !aadhaarData ||
      !rcDocumentData ||
      !vehiclePhotoData
    ) {
      return res
        .status(400)
        .json({ error: 'All driver details, EV bike info, and 5 documents are required.' });
    }

    const trimmedName = String(fullName).trim();
    if (trimmedName.length < 2) {
      return res.status(400).json({ error: 'Driver full name must be at least 2 characters long.' });
    }
    const cleanModel = String(evBikeModel).trim();
    if (cleanModel.length < 2) {
      return res.status(400).json({ error: 'EV bike model must be at least 2 characters long.' });
    }
    const cleanReg = String(vehicleRegNumber).trim().toUpperCase();
    if (cleanReg.length < 4) {
      return res.status(400).json({ error: 'Vehicle registration number must be at least 4 characters long.' });
    }

    const cleanPhone = String(phone).replace(/\s+/g, '');
    if (!/^\+?[0-9]{10,14}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid mobile number.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const passwordStr = String(password);
    if (passwordStr.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    const [byEmailRes, byPhoneRes] = await Promise.all([
      supabaseAdmin.from('profiles').select('id').eq('email', cleanEmail).limit(1),
      supabaseAdmin.from('profiles').select('id').eq('phone', cleanPhone).limit(1),
    ]);
    if (byEmailRes.error) throw new Error(byEmailRes.error.message);
    if (byPhoneRes.error) throw new Error(byPhoneRes.error.message);
    if ((byEmailRes.data && byEmailRes.data.length > 0) || (byPhoneRes.data && byPhoneRes.data.length > 0)) {
      return res.status(409).json({ error: 'A profile with this email or phone already exists.' });
    }

    const { data: existingReg, error: exRegErr } = await supabaseAdmin
      .from('drivers')
      .select('id')
      .eq('vehicle_reg_number', cleanReg)
      .limit(1);
    if (exRegErr) throw new Error(exRegErr.message);
    if (existingReg && existingReg.length > 0) {
      return res.status(409).json({ error: 'This vehicle registration number is already registered.' });
    }

    const [
      profilePhotoUrl,
      drivingLicenceUrl,
      aadhaarUrl,
      rcDocumentUrl,
      vehiclePhotoUrl,
    ] = await Promise.all([
      saveBase64Image(profilePhotoData, 'driver_profile'),
      saveBase64Image(drivingLicenceData, 'driver_licence'),
      saveBase64Image(aadhaarData, 'driver_aadhaar'),
      saveBase64Image(rcDocumentData, 'driver_rc'),
      saveBase64Image(vehiclePhotoData, 'driver_vehicle'),
    ]);
    const passwordHash = hashPassword(passwordStr);

    // 1. Create Supabase Auth user
    const { data: authCreated, error: authCreateErr } = await supabaseAdmin.auth.admin.createUser({
      email: cleanEmail,
      password: passwordStr,
      email_confirm: true,
      user_metadata: {
        role: 'driver',
        full_name: trimmedName,
      },
    });
    if (authCreateErr || !authCreated?.user) {
      if (authCreateErr?.message?.toLowerCase().includes('already')) {
        return res.status(409).json({
          error: 'An account with this email address already exists in Supabase Auth. Please log in instead.',
        });
      }
      throw new Error(authCreateErr?.message || 'Failed to create Supabase Auth driver account.');
    }
    createdAuthUserId = authCreated.user.id;

    // 2. Insert profile -> driver -> driver_documents (5 KYC docs)
    const { data: profile, error: profErr } = await supabaseAdmin
      .from('profiles')
      .insert({
        auth_user_id: createdAuthUserId,
        uid: createdAuthUserId,
        role: 'driver',
        full_name: trimmedName,
        phone: cleanPhone,
        email: cleanEmail,
        password_hash: passwordHash,
        avatar_url: profilePhotoUrl,
      })
      .select('*')
      .single();
    if (profErr || !profile) {
      throw new Error(profErr?.message || 'Failed to create driver profile.');
    }
    createdProfileId = profile.id;

    const { data: driver, error: drvErr } = await supabaseAdmin
      .from('drivers')
      .insert({
        profile_id: profile.id,
        ev_bike_model: String(evBikeModel).trim(),
        vehicle_reg_number: cleanReg,
        approval_status: 'pending',
        is_online: false,
      })
      .select('*')
      .single();
    if (drvErr || !driver) {
      throw new Error(drvErr?.message || 'Failed to create driver record.');
    }

    const { error: docsErr } = await supabaseAdmin.from('driver_documents').insert([
      { driver_id: driver.id, doc_type: 'profile_photo', file_url: profilePhotoUrl },
      { driver_id: driver.id, doc_type: 'driving_licence', file_url: drivingLicenceUrl },
      { driver_id: driver.id, doc_type: 'aadhaar', file_url: aadhaarUrl },
      { driver_id: driver.id, doc_type: 'rc_document', file_url: rcDocumentUrl },
      { driver_id: driver.id, doc_type: 'vehicle_photo', file_url: vehiclePhotoUrl },
    ]);
    if (docsErr) throw new Error(docsErr.message);

    const finalAuthId = createdAuthUserId;
    createdAuthUserId = null;
    createdProfileId = null;

    await createNotification({
      recipientRole: 'admin',
      title: 'New EV Driver Application',
      body: `${profile.full_name} (${driver.ev_bike_model} · ${driver.vehicle_reg_number}) submitted documents for approval.`,
      eventType: 'driver_registered',
    });
    broadcastToAdmin('admin:refresh', { reason: 'driver_registered', driverId: driver.id });

    // 3. Mint Supabase Auth JWT + refreshToken
    const authClient = createEphemeralAuthClient();
    const { data: signInData } = await authClient.auth.signInWithPassword({
      email: cleanEmail,
      password: passwordStr,
    });

    const token =
      signInData?.session?.access_token ||
      signSessionToken({
        profileId: profile.id,
        role: 'driver',
        email: profile.email,
      });
    const refreshToken = signInData?.session?.refresh_token || null;

    const state = await hydrateDriverState(driver.id);
    return res.status(201).json({ token, refreshToken, authUserId: finalAuthId, ...state });
  } catch (error: any) {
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
    console.error('Driver register error:', error);
    return res.status(500).json({ error: error.message || 'Driver registration failed.' });
  }
});

// POST /api/driver/login
driverRouter.post('/login', async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { identifier, password } = req.body || {};
    if (!identifier?.trim() || !password) {
      return res.status(400).json({ error: 'Phone/email and password are required.' });
    }
    const clean = String(identifier).trim();
    const isEmail = clean.includes('@');
    const passwordStr = String(password);

    let query = supabaseAdmin.from('profiles').select('*').eq('role', 'driver');
    query = isEmail ? query.eq('email', clean.toLowerCase()) : query.eq('phone', clean.replace(/\s+/g, ''));

    const { data: profile, error: profErr } = await query.maybeSingle();
    if (profErr) throw new Error(profErr.message);
    if (!profile) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const authClient = createEphemeralAuthClient();
    let { data: signInData, error: signInErr } = await authClient.auth.signInWithPassword({
      email: profile.email,
      password: passwordStr,
    });

    // Legacy scrypt migration fallback -> lazily sync into Supabase Auth
    if (signInErr || !signInData?.session) {
      if (!profile.password_hash || !verifyPassword(passwordStr, profile.password_hash)) {
        return res.status(401).json({ error: 'Invalid credentials.' });
      }
      const syncedAuthId = await ensureSupabaseAuthUser({
        existingAuthUserId: profile.auth_user_id,
        email: profile.email,
        password: passwordStr,
        fullName: profile.full_name,
        role: 'driver',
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

    const { data: driver, error: drvErr } = await supabaseAdmin
      .from('drivers')
      .select('id')
      .eq('profile_id', profile.id)
      .maybeSingle();
    if (drvErr) throw new Error(drvErr.message);
    if (!driver) return res.status(404).json({ error: 'Driver record not found.' });

    const token =
      signInData?.session?.access_token ||
      signSessionToken({
        profileId: profile.id,
        role: 'driver',
        email: profile.email,
      });
    const refreshToken = signInData?.session?.refresh_token || null;

    const state = await hydrateDriverState(driver.id);
    return res.json({ token, refreshToken, ...state });
  } catch (error: any) {
    console.error('Driver login error:', error);
    return res.status(500).json({ error: error.message || 'Driver login failed.' });
  }
});

// POST /api/driver/firebase-login (Preserved Google Sign-In fallback linked to Supabase PostgreSQL)
driverRouter.post('/firebase-login', async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { idToken } = req.body || {};
    if (!idToken || typeof idToken !== 'string') {
      return res.status(400).json({ error: 'Missing idToken' });
    }

    let decoded;
    try {
      decoded = await adminAuth.verifyIdToken(idToken);
    } catch {
      return res.status(401).json({ error: 'Invalid Google sign-in token.' });
    }

    const email = (decoded.email || '').toLowerCase();
    if (!email) {
      return res.status(401).json({ error: 'Google account email is missing from token.' });
    }

    const { data: profile, error: profErr } = await supabaseAdmin
      .from('profiles')
      .select('*')
      .eq('role', 'driver')
      .eq('email', email)
      .maybeSingle();
    if (profErr) throw new Error(profErr.message);

    if (!profile) {
      return res
        .status(404)
        .json({ error: 'No driver account is registered with this Google email. Please register first.' });
    }
    const { data: driver, error: drvErr } = await supabaseAdmin
      .from('drivers')
      .select('id')
      .eq('profile_id', profile.id)
      .maybeSingle();
    if (drvErr) throw new Error(drvErr.message);
    if (!driver) return res.status(404).json({ error: 'Driver record missing.' });

    const token = signSessionToken({ profileId: profile.id, role: 'driver', email: profile.email });
    const state = await hydrateDriverState(driver.id);
    return res.json({ token, ...state });
  } catch (error: any) {
    console.error('Driver firebase-login error:', error);
    return res.status(500).json({ error: error.message || 'Driver Google login failed.' });
  }
});

// GET /api/driver/state
driverRouter.get('/state', requireAuth('driver'), async (req: AuthedRequest, res) => {
  try {
    if (!req.auth?.driverId) return res.status(404).json({ error: 'Driver not found.' });
    const state = await hydrateDriverState(req.auth.driverId);
    return res.json(state);
  } catch {
    return res.status(500).json({ error: 'Failed to load driver console state.' });
  }
});

// POST /api/driver/status
driverRouter.post('/status', requireAuth('driver'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const { data: driver, error: fetchErr } = await supabaseAdmin
      .from('drivers')
      .select('*')
      .eq('id', driverId)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!driver) return res.status(404).json({ error: 'Driver not found.' });
    if (driver.approval_status !== 'approved') {
      return res.status(403).json({ error: 'Admin approval is mandatory before going online.' });
    }

    const isOnline = Boolean(req.body?.isOnline);
    const { data: updated, error: updErr } = await supabaseAdmin
      .from('drivers')
      .update({ is_online: isOnline })
      .eq('id', driverId)
      .select('*')
      .single();
    if (updErr || !updated) throw new Error(updErr?.message || 'Failed to update status.');

    broadcastToAdmin('admin:refresh', { reason: 'driver_status_changed', driverId });
    return res.json({ driver: mapDriverRow(updated) });
  } catch {
    return res.status(500).json({ error: 'Failed to update driver availability.' });
  }
});

// POST /api/driver/bookings/:id/respond
driverRouter.post('/bookings/:id/respond', requireAuth('driver'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }
    const { action, reason } = req.body || {};
    if (action !== 'accept' && action !== 'reject') {
      return res.status(400).json({ error: 'Action must be accept or reject.' });
    }

    const { data: bookingRow, error: bookErr } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', bookingId)
      .eq('driver_id', driverId)
      .maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) throw new Error('Assigned booking not found.');
    if (bookingRow.status !== 'driver_assigned') {
      throw new Error(`Booking cannot be modified from status ${bookingRow.status}.`);
    }

    const { data: driverRow, error: drvErr } = await supabaseAdmin
      .from('drivers')
      .select('*')
      .eq('id', driverId)
      .single();
    if (drvErr || !driverRow) throw new Error('Driver record not found.');

    const { data: driverProf, error: profErr } = await supabaseAdmin
      .from('profiles')
      .select('full_name, phone')
      .eq('id', driverRow.profile_id)
      .single();
    if (profErr || !driverProf) throw new Error('Driver profile not found.');

    const { data: photoDoc } = await supabaseAdmin
      .from('driver_documents')
      .select('file_url')
      .eq('driver_id', driverId)
      .eq('doc_type', 'profile_photo')
      .maybeSingle();

    if (action === 'accept') {
      const { data: updatedBookingRow, error: updErr } = await supabaseAdmin
        .from('bookings')
        .update({ status: 'driver_accepted', rejection_reason: null })
        .eq('id', bookingId)
        .eq('status', 'driver_assigned')
        .select('*')
        .single();
      if (updErr || !updatedBookingRow) throw new Error(updErr?.message || 'Failed to accept booking.');

      const otpCode = generateFourDigitOtp();
      const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);

      // Store ONLY bcrypt hash in booking_otp via service_role RPC (never plaintext OTP in booking_otp)
      const { error: otpRpcErr } = await supabaseAdmin.rpc('store_booking_otp', {
        p_booking_id: bookingId,
        p_otp_code: otpCode,
        p_expires_at: expiresAt.toISOString(),
      });
      if (otpRpcErr) throw new Error(otpRpcErr.message);

      const updatedBooking = mapBookingRow(updatedBookingRow);

      await appendStudentChatMessage({
        studentId: updatedBooking.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Driver accepted booking ${updatedBooking.bookingCode}! Ride starting reminder: Please be ready at ${updatedBooking.pickupAddress} at ${updatedBooking.pickupTime}.`,
        metadataJson: {
          event: 'driver_accepted',
          bookingId: updatedBooking.id,
          bookingCode: updatedBooking.bookingCode,
        },
      });

      await appendStudentChatMessage({
        studentId: updatedBooking.studentId,
        senderRole: 'assistant',
        messageType: 'driver_card',
        content: `Driver details available for ${updatedBooking.bookingCode}`,
        metadataJson: {
          event: 'driver_details',
          bookingId: updatedBooking.id,
          bookingCode: updatedBooking.bookingCode,
          driverName: driverProf.full_name,
          driverPhone: driverProf.phone,
          evBikeModel: driverRow.ev_bike_model,
          vehicleRegNumber: driverRow.vehicle_reg_number,
          photoUrl: photoDoc?.file_url || null,
        },
      });

      await appendStudentChatMessage({
        studentId: updatedBooking.studentId,
        senderRole: 'assistant',
        messageType: 'otp_card',
        content: `OTP generated for booking ${updatedBooking.bookingCode}. Share this single-use code with your EV bike driver to start the ride.`,
        metadataJson: {
          event: 'otp_generated',
          bookingId: updatedBooking.id,
          bookingCode: updatedBooking.bookingCode,
          otpCode,
          expiresAt: expiresAt.toISOString(),
        },
      });

      broadcastToStudent(updatedBooking.studentId, 'student:refresh', { reason: 'driver_accepted' });
      broadcastToAdmin('admin:refresh', { reason: 'driver_accepted', bookingId: updatedBooking.id });

      return res.json({ booking: updatedBooking });
    } else {
      const { data: updatedBookingRow, error: rejErr } = await supabaseAdmin
        .from('bookings')
        .update({
          status: 'driver_rejected',
          driver_id: null,
          rejection_reason: String(reason || 'Driver unavailable').trim(),
        })
        .eq('id', bookingId)
        .eq('status', 'driver_assigned')
        .select('*')
        .single();
      if (rejErr || !updatedBookingRow) throw new Error(rejErr?.message || 'Failed to reject booking.');

      const updatedBooking = mapBookingRow(updatedBookingRow);

      await appendStudentChatMessage({
        studentId: updatedBooking.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Your previously assigned driver could not take ${updatedBooking.bookingCode}. Admin is assigning another EV bike driver shortly.`,
        metadataJson: {
          event: 'driver_rejected',
          bookingId: updatedBooking.id,
          bookingCode: updatedBooking.bookingCode,
        },
      });

      await createNotification({
        recipientRole: 'admin',
        title: `Driver Rejected Booking ${updatedBooking.bookingCode}`,
        body: 'Please assign another available EV bike driver.',
        eventType: 'driver_rejected',
      });
      broadcastToStudent(updatedBooking.studentId, 'student:refresh', { reason: 'driver_rejected' });
      broadcastToAdmin('admin:refresh', { reason: 'driver_rejected', bookingId: updatedBooking.id });

      return res.json({ booking: updatedBooking });
    }
  } catch (error: any) {
    console.error('Driver respond error:', error);
    return res.status(400).json({ error: error.message || 'Failed to respond to booking.' });
  }
});

// POST /api/driver/bookings/:id/verify-otp
driverRouter.post('/bookings/:id/verify-otp', requireAuth('driver'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }
    const otpInput = String(req.body?.otp || '').trim();
    if (!/^\d{4}$/.test(otpInput)) {
      return res.status(400).json({ error: 'Enter the 4-digit ride OTP from the student.' });
    }

    const { data: bookingRow, error: bookErr } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', bookingId)
      .eq('driver_id', driverId)
      .maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) throw new Error('Booking not found.');
    if (bookingRow.status !== 'driver_accepted') {
      throw new Error('Booking must be accepted before starting the ride.');
    }

    const { data: otpCheck, error: otpErr } = await supabaseAdmin.rpc('verify_booking_otp_server', {
      p_booking_id: bookingId,
      p_otp_input: otpInput,
    });
    if (otpErr) throw new Error(otpErr.message);
    if (!otpCheck?.ok) {
      const msg =
        typeof otpCheck?.remaining_attempts === 'number'
          ? `${otpCheck.error} (${otpCheck.remaining_attempts} attempt(s) remaining)`
          : otpCheck?.error || 'Incorrect OTP. Please verify with the student.';
      return res.status(400).json({ error: msg });
    }

    const { data: startedRow, error: startErr } = await supabaseAdmin
      .from('bookings')
      .update({ status: 'ride_started', started_at: new Date().toISOString() })
      .eq('id', bookingId)
      .select('*')
      .single();
    if (startErr || !startedRow) throw new Error(startErr?.message || 'Failed to start ride.');

    const updatedBooking = mapBookingRow(startedRow);

    await appendStudentChatMessage({
      studentId: updatedBooking.studentId,
      senderRole: 'assistant',
      messageType: 'live_map',
      content: `OTP verified! Ride ${updatedBooking.bookingCode} is underway. Live location sharing started.`,
      metadataJson: {
        event: 'live_tracking_started',
        bookingId: updatedBooking.id,
        bookingCode: updatedBooking.bookingCode,
        pickupLat: updatedBooking.pickupLat,
        pickupLng: updatedBooking.pickupLng,
        dropLat: updatedBooking.dropLat,
        dropLng: updatedBooking.dropLng,
        pickupAddress: updatedBooking.pickupAddress,
        dropAddress: updatedBooking.dropAddress,
      },
    });

    broadcastToStudent(updatedBooking.studentId, 'student:refresh', { reason: 'ride_started' });
    broadcastToAdmin('admin:refresh', { reason: 'ride_started', bookingId: updatedBooking.id });

    return res.json({ booking: updatedBooking });
  } catch (error: any) {
    console.error('OTP verify error:', error);
    return res.status(400).json({ error: error.message || 'OTP verification failed.' });
  }
});

// POST /api/driver/location
driverRouter.post('/location', requireAuth('driver'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const { lat, lng, heading, accuracy, bookingId } = req.body || {};
    if (
      typeof lat !== 'number' ||
      !Number.isFinite(lat) ||
      lat < -90 ||
      lat > 90 ||
      typeof lng !== 'number' ||
      !Number.isFinite(lng) ||
      lng < -180 ||
      lng > 180
    ) {
      return res.status(400).json({ error: 'Valid lat [-90, 90] and lng [-180, 180] numbers are required.' });
    }
    if (typeof accuracy === 'number' && (!Number.isFinite(accuracy) || accuracy < 0)) {
      return res.status(400).json({ error: 'Location accuracy must be a non-negative number.' });
    }

    let validBooking: ReturnType<typeof mapBookingRow> | null = null;
    if (typeof bookingId === 'number') {
      const { data: b } = await supabaseAdmin
        .from('bookings')
        .select('*')
        .eq('id', bookingId)
        .eq('driver_id', driverId)
        .eq('status', 'ride_started')
        .maybeSingle();
      if (b) validBooking = mapBookingRow(b);
    }

    const { data: locRow, error: locErr } = await supabaseAdmin
      .from('driver_locations')
      .insert({
        driver_id: driverId,
        booking_id: validBooking ? validBooking.id : null,
        lat,
        lng,
        heading: typeof heading === 'number' && Number.isFinite(heading) ? heading : null,
        accuracy: typeof accuracy === 'number' && Number.isFinite(accuracy) ? accuracy : null,
      })
      .select('*')
      .single();
    if (locErr || !locRow) throw new Error(locErr?.message || 'Failed to record live location.');

    const loc = mapDriverLocationRow(locRow);

    if (validBooking) {
      broadcastToStudent(validBooking.studentId, 'driver:location', {
        bookingId: validBooking.id,
        lat,
        lng,
        heading: loc.heading,
        recordedAt: loc.recordedAt,
      });
    }

    return res.json({ location: loc });
  } catch {
    return res.status(500).json({ error: 'Failed to record live location.' });
  }
});

// POST /api/driver/bookings/:id/complete
driverRouter.post('/bookings/:id/complete', requireAuth('driver'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }
    const configuredPayout = Number(await getSetting('ev_bike_base_payout_inr'));
    const PAYOUT_INR = Number.isFinite(configuredPayout) && configuredPayout > 0 ? configuredPayout : 45;

    const { data: bookingRow, error: bookErr } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', bookingId)
      .eq('driver_id', driverId)
      .maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) throw new Error('Booking not found.');
    if (bookingRow.status !== 'ride_started') {
      throw new Error('Only an active started ride can be completed.');
    }

    const { data: updatedBookingRow, error: updErr } = await supabaseAdmin
      .from('bookings')
      .update({ status: 'completed', completed_at: new Date().toISOString() })
      .eq('id', bookingId)
      .eq('status', 'ride_started')
      .select('*')
      .single();
    if (updErr || !updatedBookingRow) throw new Error(updErr?.message || 'Failed to complete booking.');

    const { error: histErr } = await supabaseAdmin.from('ride_history').upsert(
      {
        booking_id: updatedBookingRow.id,
        student_id: updatedBookingRow.student_id,
        driver_id: driverId,
        pickup_address: updatedBookingRow.pickup_address,
        drop_address: updatedBookingRow.drop_address,
        ride_date: updatedBookingRow.ride_date,
        pickup_time: updatedBookingRow.pickup_time,
        fare_covered_by_subscription: true,
        driver_payout_inr: PAYOUT_INR,
      },
      { onConflict: 'booking_id', ignoreDuplicates: true }
    );
    if (histErr) throw new Error(histErr.message);

    const { data: drv } = await supabaseAdmin
      .from('drivers')
      .select('total_rides, total_earnings')
      .eq('id', driverId)
      .maybeSingle();
    if (drv) {
      await supabaseAdmin
        .from('drivers')
        .update({
          total_rides: (drv.total_rides || 0) + 1,
          total_earnings: (drv.total_earnings || 0) + PAYOUT_INR,
        })
        .eq('id', driverId);
    }

    const completed = mapBookingRow(updatedBookingRow);

    await appendStudentChatMessage({
      studentId: completed.studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: `Ride completed (${completed.bookingCode})! Live location sharing has stopped. Thank you for riding electric with UNIQRIDE.`,
      metadataJson: {
        event: 'ride_completed',
        bookingId: completed.id,
        bookingCode: completed.bookingCode,
      },
    });

    broadcastToStudent(completed.studentId, 'student:refresh', { reason: 'ride_completed' });
    broadcastToAdmin('admin:refresh', { reason: 'ride_completed', bookingId: completed.id });

    return res.json({ booking: completed });
  } catch (error: any) {
    console.error('Complete ride error:', error);
    return res.status(400).json({ error: error.message || 'Failed to complete ride.' });
  }
});
