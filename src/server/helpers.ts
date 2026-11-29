import { NextFunction, Request, Response } from 'express';
import { verifySessionToken } from '../lib/auth-utils.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import { requireSupabaseAdmin } from '../lib/supabase-admin.ts';
import { broadcastToStudent } from './ws.ts';

export interface AuthedRequest extends Request {
  auth?: {
    profileId: number;
    authUserId?: string | null;
    role: 'student' | 'driver' | 'admin';
    email: string;
    isOwner?: boolean;
    studentId?: number;
    driverId?: number;
  };
}

const DEFAULT_ADMIN_EMAILS = ['lenkaprabhathkumar07@gmail.com'];

export function getAllowedAdminEmails(): string[] {
  const envList = (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set([...DEFAULT_ADMIN_EMAILS, ...envList]));
}

// ============================================================================
// Snake_case (PostgreSQL / Supabase) -> CamelCase (API / Frontend) Mappers
// ============================================================================

export function mapStudentRow(row: any) {
  return {
    id: row.id,
    profileId: row.profile_id,
    collegeName: row.college_name,
    collegeInputRaw: row.college_input_raw ?? null,
    collegeIdNumber: row.college_id_number,
    collegeIdPhotoUrl: row.college_id_photo_url,
    selfieUrl: row.selfie_url,
    verificationStatus: row.verification_status,
    rejectionReason: row.rejection_reason ?? null,
    verifiedBy: row.verified_by ?? null,
    verifiedAt: row.verified_at ?? null,
    createdAt: row.created_at,
  };
}

export function mapDriverRow(row: any) {
  return {
    id: row.id,
    profileId: row.profile_id,
    evBikeModel: row.ev_bike_model,
    vehicleRegNumber: row.vehicle_reg_number,
    approvalStatus: row.approval_status,
    isOnline: Boolean(row.is_online),
    rejectionReason: row.rejection_reason ?? null,
    totalEarnings: row.total_earnings ?? 0,
    totalRides: row.total_rides ?? 0,
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at ?? null,
    createdAt: row.created_at,
  };
}

export function mapDriverDocumentRow(row: any) {
  return {
    id: row.id,
    driverId: row.driver_id,
    docType: row.doc_type,
    fileUrl: row.file_url,
    uploadedAt: row.uploaded_at,
  };
}

export function mapSubscriptionRow(row: any) {
  return {
    id: row.id,
    studentId: row.student_id,
    planName: row.plan_name,
    amountInr: row.amount_inr,
    durationDays: row.duration_days,
    status: row.status,
    startsAt: row.starts_at ?? null,
    expiresAt: row.expires_at ?? null,
    expiryReminderSent: Boolean(row.expiry_reminder_sent),
    createdAt: row.created_at,
  };
}

export function mapPaymentRow(row: any) {
  return {
    id: row.id,
    studentId: row.student_id,
    subscriptionId: row.subscription_id ?? null,
    amountInr: row.amount_inr,
    utrNumber: row.utr_number,
    screenshotUrl: row.screenshot_url,
    status: row.status,
    adminNote: row.admin_note ?? null,
    reviewedBy: row.reviewed_by ?? null,
    reviewedAt: row.reviewed_at ?? null,
    createdAt: row.created_at,
  };
}

export function mapBookingRow(row: any) {
  return {
    id: row.id,
    bookingCode: row.booking_code,
    studentId: row.student_id,
    driverId: row.driver_id ?? null,
    vehicleType: row.vehicle_type,
    pickupAddress: row.pickup_address,
    pickupLat: row.pickup_lat,
    pickupLng: row.pickup_lng,
    dropAddress: row.drop_address,
    dropLat: row.drop_lat,
    dropLng: row.drop_lng,
    rideDate: row.ride_date,
    pickupTime: row.pickup_time,
    status: row.status,
    rejectionReason: row.rejection_reason ?? null,
    startedAt: row.started_at ?? null,
    completedAt: row.completed_at ?? null,
    createdAt: row.created_at,
  };
}

export function mapDriverLocationRow(row: any) {
  return {
    id: row.id,
    driverId: row.driver_id,
    bookingId: row.booking_id ?? null,
    lat: row.lat,
    lng: row.lng,
    heading: row.heading ?? null,
    accuracy: row.accuracy ?? null,
    recordedAt: row.recorded_at,
  };
}

export function mapSosAlertRow(row: any) {
  return {
    id: row.id,
    studentId: row.student_id,
    bookingId: row.booking_id ?? null,
    lat: row.lat ?? null,
    lng: row.lng ?? null,
    message: row.message,
    emergencyContactNotified: row.emergency_contact_notified ?? null,
    status: row.status,
    resolvedBy: row.resolved_by ?? null,
    resolvedAt: row.resolved_at ?? null,
    createdAt: row.created_at,
  };
}

export function mapCancellationRow(row: any) {
  return {
    id: row.id,
    bookingId: row.booking_id,
    studentId: row.student_id,
    reason: row.reason,
    status: row.status,
    adminNote: row.admin_note ?? null,
    reviewedBy: row.reviewed_by ?? null,
    reviewedAt: row.reviewed_at ?? null,
    createdAt: row.created_at,
  };
}

export function mapChatConversationRow(row: any) {
  return {
    id: row.id,
    studentId: row.student_id ?? null,
    guestSessionToken: row.guest_session_token ?? null,
    currentStep: row.current_step,
    stateJson: row.state_json ?? {},
    unreadCount: row.unread_count ?? 0,
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
  };
}

export function mapChatMessageRow(row: any) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderRole: row.sender_role,
    messageType: row.message_type,
    content: row.content,
    metadataJson: row.metadata_json ?? null,
    status: row.status,
    createdAt: row.created_at,
  };
}

export function mapNotificationRow(row: any) {
  return {
    id: row.id,
    recipientProfileId: row.recipient_profile_id ?? null,
    recipientRole: row.recipient_role,
    title: row.title,
    body: row.body,
    eventType: row.event_type,
    isRead: Boolean(row.is_read),
    createdAt: row.created_at,
  };
}

export function mapRideHistoryRow(row: any) {
  return {
    id: row.id,
    bookingId: row.booking_id,
    studentId: row.student_id,
    driverId: row.driver_id,
    pickupAddress: row.pickup_address,
    dropAddress: row.drop_address,
    rideDate: row.ride_date,
    pickupTime: row.pickup_time,
    fareCoveredBySubscription: Boolean(row.fare_covered_by_subscription),
    driverPayoutInr: row.driver_payout_inr,
    completedAt: row.completed_at,
  };
}

// ============================================================================
// Supabase Auth Admin Helpers
// ============================================================================

export async function findAuthUserIdByEmail(email: string): Promise<string | null> {
  const supabaseAdmin = requireSupabaseAdmin();
  const cleanEmail = email.trim().toLowerCase();
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) {
      throw new Error(error.message);
    }
    const users = data?.users || [];
    const matched = users.find((u) => (u.email || '').toLowerCase() === cleanEmail);
    if (matched) return matched.id;
    if (users.length < 200) break;
  }
  return null;
}

export async function ensureSupabaseAuthUser(params: {
  existingAuthUserId?: string | null;
  email: string;
  password: string;
  fullName: string;
  role: 'student' | 'driver' | 'admin';
}): Promise<string> {
  const supabaseAdmin = requireSupabaseAdmin();
  const cleanEmail = params.email.trim().toLowerCase();

  if (params.existingAuthUserId) {
    const { data, error } = await supabaseAdmin.auth.admin.updateUserById(params.existingAuthUserId, {
      email: cleanEmail,
      password: params.password,
      email_confirm: true,
      user_metadata: {
        role: params.role,
        full_name: params.fullName,
      },
    });
    if (!error && data?.user?.id) {
      return data.user.id;
    }
  }

  const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
    email: cleanEmail,
    password: params.password,
    email_confirm: true,
    user_metadata: {
      role: params.role,
      full_name: params.fullName,
    },
  });

  if (!createErr && created?.user?.id) {
    return created.user.id;
  }

  const existingId = await findAuthUserIdByEmail(cleanEmail);
  if (existingId) {
    const { data: updated, error: updateErr } = await supabaseAdmin.auth.admin.updateUserById(existingId, {
      password: params.password,
      email_confirm: true,
      user_metadata: {
        role: params.role,
        full_name: params.fullName,
      },
    });
    if (updateErr) throw new Error(updateErr.message);
    if (updated?.user?.id) return updated.user.id;
  }

  throw new Error(createErr?.message || 'Failed to provision Supabase Auth user.');
}

// ============================================================================
// Settings, Chat, Notifications & Subscription Helpers (Supabase PostgreSQL)
// ============================================================================

export async function getSetting(key: string): Promise<string | null> {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data, error } = await supabaseAdmin
    .from('app_settings')
    .select('value')
    .eq('key', key)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? data.value : null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const supabaseAdmin = requireSupabaseAdmin();
  const { error } = await supabaseAdmin.from('app_settings').upsert(
    {
      key,
      value,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'key' }
  );
  if (error) throw new Error(error.message);
}

const DEFAULT_SETTINGS: Record<string, string> = {
  upi_id: 'uniqride.campus@okaxis',
  upi_payee_name: 'UNIQRIDE EV Mobility',
  upi_qr_image_url: '',
  subscription_price_inr: '1250',
  subscription_days: '28',
  emergency_contact_phone: '+91 112 200 9911',
  service_announcement: '',
};

export async function getPublicSettings() {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data, error } = await supabaseAdmin.from('app_settings').select('key, value');
  if (error) throw new Error(error.message);

  const map: Record<string, string> = { ...DEFAULT_SETTINGS };
  for (const row of data || []) {
    if (!row.key.startsWith('admin_')) {
      map[row.key] = row.value;
    }
  }
  const rawPrice = Math.floor(Number(map.subscription_price_inr));
  const rawDays = Math.floor(Number(map.subscription_days));
  return {
    upiId: map.upi_id,
    upiPayeeName: map.upi_payee_name,
    upiQrImageUrl: map.upi_qr_image_url,
    subscriptionPriceInr: Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 1250,
    subscriptionDays: Number.isFinite(rawDays) && rawDays > 0 ? rawDays : 28,
    emergencyContactPhone: map.emergency_contact_phone,
    serviceAnnouncement: map.service_announcement,
  };
}

export async function getOrCreateStudentConversation(studentId: number) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data: existing, error: fetchErr } = await supabaseAdmin
    .from('chat_conversations')
    .select('*')
    .eq('student_id', studentId)
    .maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  if (existing) return mapChatConversationRow(existing);

  const { data: created, error: insertErr } = await supabaseAdmin
    .from('chat_conversations')
    .upsert(
      {
        student_id: studentId,
        current_step: 'dashboard',
        state_json: {},
        unread_count: 0,
      },
      { onConflict: 'student_id', ignoreDuplicates: true }
    )
    .select('*')
    .maybeSingle();

  if (insertErr) throw new Error(insertErr.message);
  if (created) return mapChatConversationRow(created);

  const { data: refetched, error: refetchErr } = await supabaseAdmin
    .from('chat_conversations')
    .select('*')
    .eq('student_id', studentId)
    .single();
  if (refetchErr) throw new Error(refetchErr.message);
  return mapChatConversationRow(refetched);
}

export async function appendStudentChatMessage(params: {
  studentId: number;
  senderRole: 'assistant' | 'student' | 'system';
  messageType?:
    | 'text'
    | 'image'
    | 'qr_payment'
    | 'booking_summary'
    | 'otp_card'
    | 'live_map'
    | 'status_card'
    | 'driver_card';
  content: string;
  metadataJson?: Record<string, unknown>;
}) {
  const supabaseAdmin = requireSupabaseAdmin();
  const conv = await getOrCreateStudentConversation(params.studentId);

  const { data: inserted, error: insertErr } = await supabaseAdmin
    .from('chat_messages')
    .insert({
      conversation_id: conv.id,
      sender_role: params.senderRole,
      message_type: params.messageType || 'text',
      content: params.content,
      metadata_json: params.metadataJson ?? null,
      status: 'delivered',
    })
    .select('*')
    .single();
  if (insertErr) throw new Error(insertErr.message);

  const { error: updateErr } = await supabaseAdmin
    .from('chat_conversations')
    .update({
      last_message_at: new Date().toISOString(),
      unread_count: params.senderRole === 'student' ? 0 : conv.unreadCount + 1,
    })
    .eq('id', conv.id);
  if (updateErr) throw new Error(updateErr.message);

  const mapped = mapChatMessageRow(inserted);
  broadcastToStudent(params.studentId, 'chat:message', mapped);
  return mapped;
}

export async function createNotification(params: {
  recipientProfileId?: number | null;
  recipientRole: 'student' | 'driver' | 'admin';
  title: string;
  body: string;
  eventType: string;
}) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data, error } = await supabaseAdmin
    .from('notifications')
    .insert({
      recipient_profile_id: params.recipientProfileId ?? null,
      recipient_role: params.recipientRole,
      title: params.title,
      body: params.body,
      event_type: params.eventType,
    })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return mapNotificationRow(data);
}

export async function checkAndSendExpiryReminder(studentId: number) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data: activeSub, error } = await supabaseAdmin
    .from('subscriptions')
    .select('*')
    .eq('student_id', studentId)
    .eq('status', 'active')
    .order('expires_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!activeSub || !activeSub.expires_at) return;

  const expiresAt = new Date(activeSub.expires_at);
  const now = new Date();
  if (expiresAt <= now) {
    await supabaseAdmin
      .from('subscriptions')
      .update({ status: 'expired' })
      .eq('id', activeSub.id);
    await appendStudentChatMessage({
      studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content:
        'Your 28-day EV Pass subscription has expired. Renew your ₹1,250 pass to continue pre-booking EV bike rides.',
      metadataJson: { event: 'subscription_expired', subscriptionId: activeSub.id },
    });
    return;
  }

  const msRemaining = expiresAt.getTime() - now.getTime();
  const daysRemaining = Math.ceil(msRemaining / (1000 * 60 * 60 * 24));
  if (daysRemaining <= 3 && !activeSub.expiry_reminder_sent) {
    await supabaseAdmin
      .from('subscriptions')
      .update({ expiry_reminder_sent: true })
      .eq('id', activeSub.id);
    await appendStudentChatMessage({
      studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: `Subscription expiry reminder: Your 28-day EV Pass expires in ${daysRemaining} day(s) on ${expiresAt.toLocaleDateString('en-IN')}. Renew anytime via chat.`,
      metadataJson: {
        event: 'subscription_expiry_reminder',
        daysRemaining,
        expiresAt: expiresAt.toISOString(),
      },
    });
  }
}

// ============================================================================
// Unified Auth Middleware (Admin 3-Credential HMAC + Supabase Auth JWT + Firebase Fallback)
// ============================================================================

export function requireAuth(requiredRole?: 'student' | 'driver' | 'admin') {
  return async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Unauthorized: Missing token' });
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      return res.status(401).json({ error: 'Unauthorized: Empty token' });
    }

    let supabaseAdmin;
    try {
      supabaseAdmin = requireSupabaseAdmin();
    } catch (err: any) {
      return res.status(503).json({ error: err.message || 'Supabase is not configured.' });
    }

    // 1. Try server-signed HMAC session token (mandatory for Admin due to 3-credential PIN + tokenVersion revocation)
    const session = verifySessionToken(token);
    if (session) {
      if (requiredRole && session.role !== requiredRole) {
        return res.status(403).json({ error: 'Forbidden: Insufficient role permissions' });
      }
      let studentId: number | undefined;
      let driverId: number | undefined;
      let isOwner: boolean | undefined;

      if (session.role === 'admin') {
        const { data: cred, error: credErr } = await supabaseAdmin
          .from('admin_credentials')
          .select('is_owner, token_version')
          .eq('profile_id', session.profileId)
          .maybeSingle();
        if (
          credErr ||
          !cred ||
          typeof session.tokenVersion !== 'number' ||
          session.tokenVersion !== cred.token_version
        ) {
          return res.status(401).json({ error: 'Unauthorized: Admin session has expired or been logged out.' });
        }
        isOwner = Boolean(cred.is_owner);
      } else if (session.role === 'student') {
        const { data: st } = await supabaseAdmin
          .from('students')
          .select('id')
          .eq('profile_id', session.profileId)
          .maybeSingle();
        studentId = st?.id;
      } else if (session.role === 'driver') {
        const { data: dr } = await supabaseAdmin
          .from('drivers')
          .select('id')
          .eq('profile_id', session.profileId)
          .maybeSingle();
        driverId = dr?.id;
      }

      req.auth = {
        profileId: session.profileId,
        role: session.role,
        email: session.email,
        isOwner,
        studentId,
        driverId,
      };
      return next();
    }

    // Admin routes strictly require a 3-credential server-issued Admin session token
    if (requiredRole === 'admin') {
      return res.status(401).json({ error: 'Unauthorized: Valid Admin session required.' });
    }

    // 2. Verify Supabase Auth JWT (Primary auth for Student / Driver)
    try {
      const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
      if (!userErr && userData?.user) {
        const authUser = userData.user;
        const email = (authUser.email || '').trim().toLowerCase();

        let { data: profile } = await supabaseAdmin
          .from('profiles')
          .select('id, auth_user_id, role, email')
          .eq('auth_user_id', authUser.id)
          .maybeSingle();

        if (!profile && email) {
          const { data: byEmail } = await supabaseAdmin
            .from('profiles')
            .select('id, auth_user_id, role, email')
            .eq('email', email)
            .maybeSingle();
          if (byEmail) {
            profile = byEmail;
            if (!byEmail.auth_user_id && byEmail.role !== 'admin') {
              await supabaseAdmin
                .from('profiles')
                .update({ auth_user_id: authUser.id, uid: authUser.id, updated_at: new Date().toISOString() })
                .eq('id', byEmail.id);
            }
          }
        }

        if (!profile) {
          return res.status(401).json({ error: 'Account not registered for this portal' });
        }
        if (profile.role === 'admin') {
          return res.status(403).json({ error: 'Admin sign-in requires Email, Password, and 4-digit Security PIN.' });
        }
        if (requiredRole && profile.role !== requiredRole) {
          return res.status(403).json({ error: 'Forbidden: Role mismatch' });
        }

        let studentId: number | undefined;
        let driverId: number | undefined;
        if (profile.role === 'student') {
          const { data: st } = await supabaseAdmin
            .from('students')
            .select('id')
            .eq('profile_id', profile.id)
            .maybeSingle();
          studentId = st?.id;
        } else if (profile.role === 'driver') {
          const { data: dr } = await supabaseAdmin
            .from('drivers')
            .select('id')
            .eq('profile_id', profile.id)
            .maybeSingle();
          driverId = dr?.id;
        }

        req.auth = {
          profileId: profile.id,
          authUserId: authUser.id,
          role: profile.role as 'student' | 'driver' | 'admin',
          email: profile.email,
          studentId,
          driverId,
        };
        return next();
      }
    } catch {
      // fall through to Firebase fallback
    }

    // 3. Fallback to Firebase ID Token (Student / Driver Google Sign-In compatibility)
    try {
      const decoded = await adminAuth.verifyIdToken(token);
      const email = (decoded.email || '').toLowerCase();
      if (!email) {
        return res.status(401).json({ error: 'Unauthorized: Token missing email' });
      }
      const { data: profile } = await supabaseAdmin
        .from('profiles')
        .select('id, role, email')
        .eq('email', email)
        .maybeSingle();

      if (!profile) {
        return res.status(401).json({ error: 'Account not registered for this portal' });
      }
      if (profile.role === 'admin') {
        return res.status(403).json({ error: 'Admin sign-in requires Email, Password, and 4-digit Security PIN.' });
      }
      if (requiredRole && profile.role !== requiredRole) {
        return res.status(403).json({ error: 'Forbidden: Role mismatch' });
      }

      let studentId: number | undefined;
      let driverId: number | undefined;
      if (profile.role === 'student') {
        const { data: st } = await supabaseAdmin
          .from('students')
          .select('id')
          .eq('profile_id', profile.id)
          .maybeSingle();
        studentId = st?.id;
      } else if (profile.role === 'driver') {
        const { data: dr } = await supabaseAdmin
          .from('drivers')
          .select('id')
          .eq('profile_id', profile.id)
          .maybeSingle();
        driverId = dr?.id;
      }

      req.auth = {
        profileId: profile.id,
        role: profile.role as 'student' | 'driver' | 'admin',
        email: profile.email,
        studentId,
        driverId,
      };
      return next();
    } catch {
      return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
    }
  };
}
