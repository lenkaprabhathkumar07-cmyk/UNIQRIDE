import crypto from 'crypto';
import { Router } from 'express';
import {
  hashPassword,
  saveBase64Image,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from '../lib/auth-utils.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import { createEphemeralAuthClient, requireSupabaseAdmin } from '../lib/supabase-admin.ts';
import {
  appendStudentChatMessage,
  AuthedRequest,
  createNotification,
  ensureSupabaseAuthUser,
  findAuthUserIdByEmail,
  getAllowedAdminEmails,
  getPublicSettings,
  mapBookingRow,
  mapCancellationRow,
  mapDriverDocumentRow,
  mapDriverRow,
  mapNotificationRow,
  mapPaymentRow,
  mapSosAlertRow,
  mapStudentRow,
  mapSubscriptionRow,
  requireAuth,
  setSetting,
} from './helpers.ts';
import { broadcastToAllStudents, broadcastToDriver, broadcastToStudent } from './ws.ts';

export const adminRouter = Router();

const ADMIN_MAX_FAILED_ATTEMPTS = 5;
const ADMIN_LOCKOUT_MS = 15 * 60 * 1000;
const ADMIN_SESSION_TTL_SECONDS = 60 * 60 * 4;
const ipAdminFailures = new Map<string, number[]>();

function isAdminIpRateLimited(ip: string, maxAttempts = 15, windowMs = 15 * 60 * 1000): boolean {
  const now = Date.now();
  const recent = (ipAdminFailures.get(ip) || []).filter((ts) => now - ts < windowMs);
  ipAdminFailures.set(ip, recent);
  return recent.length >= maxAttempts;
}

function recordAdminIpFailure(ip: string, windowMs = 15 * 60 * 1000): void {
  const now = Date.now();
  const recent = (ipAdminFailures.get(ip) || []).filter((ts) => now - ts < windowMs);
  recent.push(now);
  ipAdminFailures.set(ip, recent);
}

function clearAdminIpFailures(ip: string): void {
  ipAdminFailures.delete(ip);
}

function getEnvAdminSecrets(): { password: string; pin: string } | null {
  const password = process.env.ADMIN_PASSWORD || '';
  const pin = (process.env.ADMIN_SECURITY_PIN || '').trim();
  if (password.length > 0 && /^\d{4}$/.test(pin)) {
    return { password, pin };
  }
  return null;
}

function timingSafeStringMatch(a: string, b: string): boolean {
  const aHash = crypto.createHash('sha256').update(a).digest();
  const bHash = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(aHash, bHash);
}

// GET /api/admin/auth-status
adminRouter.get('/auth-status', async (_req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const envSecrets = getEnvAdminSecrets();
    const { data: existingCreds, error } = await supabaseAdmin
      .from('admin_credentials')
      .select('id')
      .limit(1);
    if (error) throw new Error(error.message);
    const hasConfiguredAdmin = Boolean(envSecrets) || (existingCreds && existingCreds.length > 0);
    return res.json({
      needsOwnerSetup: !hasConfiguredAdmin,
      hasEnvCredentials: Boolean(envSecrets),
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to check admin auth status.' });
  }
});

// POST /api/admin/owner-setup (One-time setup strictly for authorized system owner when unconfigured)
adminRouter.post('/owner-setup', async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isAdminIpRateLimited(clientIp, 10)) {
      return res
        .status(429)
        .json({ error: 'Too many setup attempts. Please wait 15 minutes and try again.' });
    }

    if (getEnvAdminSecrets()) {
      return res.status(403).json({
        error: 'Admin credentials are configured via server secrets. Public Admin signup is disabled.',
      });
    }

    const { email, password, pin, fullName } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const passwordStr = typeof password === 'string' ? password : '';
    const pinStr = typeof pin === 'string' ? pin.trim() : '';

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid system owner email address.' });
    }

    const allowedOwners = getAllowedAdminEmails();
    if (!allowedOwners.includes(cleanEmail)) {
      recordAdminIpFailure(clientIp);
      return res.status(403).json({
        error: 'Only the authorized system owner can initialize Admin access. Public Admin signup is not allowed.',
      });
    }

    if (passwordStr.length < 8) {
      return res.status(400).json({ error: 'Admin password must be at least 8 characters long.' });
    }
    if (!/^\d{4}$/.test(pinStr)) {
      return res.status(400).json({ error: 'Security PIN must be exactly 4 numeric digits.' });
    }

    const { data: existingCreds, error: credCheckErr } = await supabaseAdmin
      .from('admin_credentials')
      .select('id')
      .limit(1);
    if (credCheckErr) throw new Error(credCheckErr.message);
    if (existingCreds && existingCreds.length > 0) {
      return res
        .status(403)
        .json({ error: 'Admin account is already initialized. Public signup is disabled.' });
    }

    const { data: existingProfile, error: profCheckErr } = await supabaseAdmin
      .from('profiles')
      .select('id, auth_user_id, role')
      .eq('email', cleanEmail)
      .maybeSingle();
    if (profCheckErr) throw new Error(profCheckErr.message);
    if (existingProfile && existingProfile.role !== 'admin') {
      return res
        .status(409)
        .json({ error: 'This email is already registered under a non-admin role.' });
    }

    const displayName = String(fullName || 'UNIQRIDE System Owner').trim() || 'UNIQRIDE System Owner';
    const authUserId = await ensureSupabaseAuthUser({
      existingAuthUserId: existingProfile?.auth_user_id,
      email: cleanEmail,
      password: passwordStr,
      fullName: displayName,
      role: 'admin',
    });

    const { data: provisionRes, error: provErr } = await supabaseAdmin.rpc('provision_admin_account', {
      p_auth_user_id: authUserId,
      p_full_name: displayName,
      p_email: cleanEmail,
      p_phone: null,
      p_pin: pinStr,
      p_is_owner: true,
      p_created_by_profile_id: null,
    });
    if (provErr) throw new Error(provErr.message);

    const profileId = Number(provisionRes?.profile_id);
    await supabaseAdmin
      .from('profiles')
      .update({ password_hash: hashPassword(passwordStr), updated_at: new Date().toISOString() })
      .eq('id', profileId);

    const { data: cred } = await supabaseAdmin
      .from('admin_credentials')
      .select('is_owner, token_version')
      .eq('profile_id', profileId)
      .single();

    clearAdminIpFailures(clientIp);
    const token = signSessionToken(
      {
        profileId,
        role: 'admin',
        email: cleanEmail,
        tokenVersion: cred?.token_version ?? 1,
      },
      ADMIN_SESSION_TTL_SECONDS
    );

    return res.status(201).json({
      token,
      admin: {
        email: cleanEmail,
        fullName: displayName,
        isOwner: Boolean(cred?.is_owner ?? true),
      },
    });
  } catch (error: any) {
    console.error('Owner setup error:', error);
    return res.status(500).json({ error: error.message || 'Failed to initialize Admin account.' });
  }
});

// POST /api/admin/login (Requires Admin Email + Admin Password + 4-digit Security PIN)
adminRouter.post('/login', async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isAdminIpRateLimited(clientIp)) {
      return res.status(429).json({
        error: 'Too many failed Admin login attempts. Please wait 15 minutes before trying again.',
      });
    }

    const { email, password, pin } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const passwordStr = typeof password === 'string' ? password : '';
    const pinStr = typeof pin === 'string' ? pin.trim() : '';

    if (!cleanEmail || !passwordStr || !/^\d{4}$/.test(pinStr)) {
      recordAdminIpFailure(clientIp);
      return res.status(400).json({
        error: 'Admin Email, Password, and a 4-digit numeric Security PIN are required.',
      });
    }

    const envSecrets = getEnvAdminSecrets();
    const allowedOwners = getAllowedAdminEmails();

    let { data: profile, error: profErr } = await supabaseAdmin
      .from('profiles')
      .select('*')
      .eq('role', 'admin')
      .eq('email', cleanEmail)
      .maybeSingle();
    if (profErr) throw new Error(profErr.message);

    let cred: any = null;
    if (profile) {
      const { data: credRow, error: credErr } = await supabaseAdmin
        .from('admin_credentials')
        .select('*')
        .eq('profile_id', profile.id)
        .maybeSingle();
      if (credErr) throw new Error(credErr.message);
      cred = credRow;
    }

    // Bootstrap Supabase DB tracking row for env-configured owner email if not created yet
    if ((!profile || !cred) && envSecrets && allowedOwners.includes(cleanEmail)) {
      const { data: anyProf } = await supabaseAdmin
        .from('profiles')
        .select('id, role, auth_user_id')
        .eq('email', cleanEmail)
        .maybeSingle();

      if (!anyProf || anyProf.role === 'admin') {
        const authUserId = await ensureSupabaseAuthUser({
          existingAuthUserId: anyProf?.auth_user_id,
          email: cleanEmail,
          password: envSecrets.password,
          fullName: 'UNIQRIDE System Owner',
          role: 'admin',
        });

        const { data: existingOwner } = await supabaseAdmin
          .from('admin_credentials')
          .select('profile_id')
          .eq('is_owner', true)
          .limit(1)
          .maybeSingle();

        const { data: provRes, error: provErr } = await supabaseAdmin.rpc('provision_admin_account', {
          p_auth_user_id: authUserId,
          p_full_name: 'UNIQRIDE System Owner',
          p_email: cleanEmail,
          p_phone: null,
          p_pin: envSecrets.pin,
          p_is_owner: !existingOwner,
          p_created_by_profile_id: existingOwner?.profile_id ?? null,
        });
        if (!provErr && provRes?.profile_id) {
          await supabaseAdmin
            .from('profiles')
            .update({
              password_hash: hashPassword(envSecrets.password),
              updated_at: new Date().toISOString(),
            })
            .eq('id', provRes.profile_id);

          const { data: p2 } = await supabaseAdmin
            .from('profiles')
            .select('*')
            .eq('id', provRes.profile_id)
            .single();
          const { data: c2 } = await supabaseAdmin
            .from('admin_credentials')
            .select('*')
            .eq('profile_id', provRes.profile_id)
            .single();
          profile = p2;
          cred = c2;
        }
      }
    }

    if (!profile || !cred) {
      recordAdminIpFailure(clientIp);
      return res.status(401).json({ error: 'Invalid Admin email, password, or security PIN.' });
    }

    // Check temporary account lockout
    if (cred.locked_until && new Date(cred.locked_until) > new Date()) {
      const minutesLeft = Math.max(
        1,
        Math.ceil((new Date(cred.locked_until).getTime() - Date.now()) / 60000)
      );
      return res.status(429).json({
        error: `Admin login is temporarily locked after repeated failed attempts. Try again in ${minutesLeft} minute(s).`,
        lockedUntil: cred.locked_until,
      });
    }

    const useEnvMatch = Boolean(envSecrets && allowedOwners.includes(cleanEmail));
    let passwordValid = false;

    if (useEnvMatch) {
      passwordValid = timingSafeStringMatch(passwordStr, envSecrets!.password);
    } else {
      const authClient = createEphemeralAuthClient();
      const { data: signInData, error: signInErr } = await authClient.auth.signInWithPassword({
        email: cleanEmail,
        password: passwordStr,
      });
      if (!signInErr && signInData?.session) {
        passwordValid = true;
      } else if (profile.password_hash && verifyPassword(passwordStr, profile.password_hash)) {
        passwordValid = true;
      }
    }

    let pinValid = false;
    if (useEnvMatch) {
      pinValid = timingSafeStringMatch(pinStr, envSecrets!.pin);
    } else {
      const { data: rpcPinValid, error: pinRpcErr } = await supabaseAdmin.rpc('verify_admin_pin', {
        p_profile_id: profile.id,
        p_pin: pinStr,
      });
      if (!pinRpcErr && rpcPinValid === true) {
        pinValid = true;
      } else if (typeof cred.pin_hash === 'string' && !cred.pin_hash.startsWith('$2')) {
        pinValid = verifyPassword(pinStr, cred.pin_hash);
      }
    }

    if (!passwordValid || !pinValid) {
      recordAdminIpFailure(clientIp);
      const expiredLock = cred.locked_until && new Date(cred.locked_until) <= new Date();
      const nextAttempts = expiredLock ? 1 : (cred.failed_attempts || 0) + 1;
      const shouldLock = nextAttempts >= ADMIN_MAX_FAILED_ATTEMPTS;
      const lockUntil = shouldLock ? new Date(Date.now() + ADMIN_LOCKOUT_MS).toISOString() : null;

      await supabaseAdmin
        .from('admin_credentials')
        .update({
          failed_attempts: nextAttempts,
          locked_until: lockUntil,
          updated_at: new Date().toISOString(),
        })
        .eq('id', cred.id);

      if (shouldLock) {
        return res.status(429).json({
          error: 'Too many failed Admin login attempts. This account is temporarily locked for 15 minutes.',
          lockedUntil: lockUntil,
        });
      }

      const remaining = ADMIN_MAX_FAILED_ATTEMPTS - nextAttempts;
      return res.status(401).json({
        error: `Invalid Admin email, password, or security PIN. ${remaining} attempt(s) remaining before temporary lockout.`,
      });
    }

    // Ensure Supabase Auth account is provisioned server-side without issuing a browser localStorage JWT
    try {
      const syncedAuthId = await ensureSupabaseAuthUser({
        existingAuthUserId: profile.auth_user_id,
        email: cleanEmail,
        password: passwordStr,
        fullName: profile.full_name,
        role: 'admin',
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
    } catch {
      // Admin still receives server-signed 3-credential HMAC session token
    }

    // Successful 3-credential login: reset failure counters
    clearAdminIpFailures(clientIp);
    await supabaseAdmin
      .from('admin_credentials')
      .update({
        failed_attempts: 0,
        locked_until: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', cred.id);

    const token = signSessionToken(
      {
        profileId: profile.id,
        role: 'admin',
        email: profile.email,
        tokenVersion: cred.token_version,
      },
      ADMIN_SESSION_TTL_SECONDS
    );

    return res.json({
      token,
      admin: {
        email: profile.email,
        fullName: profile.full_name,
        isOwner: Boolean(cred.is_owner),
      },
    });
  } catch (error: any) {
    console.error('Admin login error:', error);
    return res.status(500).json({ error: error.message || 'Admin login failed.' });
  }
});

// POST /api/admin/logout (Revokes active Admin session token on server)
adminRouter.post('/logout', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    if (req.auth?.profileId) {
      const { data: cred } = await supabaseAdmin
        .from('admin_credentials')
        .select('token_version')
        .eq('profile_id', req.auth.profileId)
        .maybeSingle();
      if (cred) {
        await supabaseAdmin
          .from('admin_credentials')
          .update({
            token_version: (cred.token_version || 1) + 1,
            updated_at: new Date().toISOString(),
          })
          .eq('profile_id', req.auth.profileId);
      }
    }
    return res.json({ ok: true });
  } catch (error: any) {
    console.error('Admin logout error:', error);
    return res.status(500).json({ error: 'Failed to sign out cleanly.' });
  }
});

// POST /api/admin/owner/create-admin (Authorized system owner only)
adminRouter.post('/owner/create-admin', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const allowedOwners = getAllowedAdminEmails();
    if (!req.auth?.isOwner || !allowedOwners.includes(req.auth.email.toLowerCase())) {
      return res.status(403).json({ error: 'Only the authorized system owner can create Admin accounts.' });
    }

    const { fullName, email, password, pin } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanName = String(fullName || '').trim();
    const passwordStr = typeof password === 'string' ? password : '';
    const pinStr = typeof pin === 'string' ? pin.trim() : '';

    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({ error: 'Admin full name is required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid Admin email address.' });
    }
    if (passwordStr.length < 8) {
      return res.status(400).json({ error: 'Admin password must be at least 8 characters long.' });
    }
    if (!/^\d{4}$/.test(pinStr)) {
      return res.status(400).json({ error: 'Security PIN must be exactly 4 numeric digits.' });
    }

    const { data: existing, error: exErr } = await supabaseAdmin
      .from('profiles')
      .select('id')
      .eq('email', cleanEmail)
      .maybeSingle();
    if (exErr) throw new Error(exErr.message);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const authUserId = await ensureSupabaseAuthUser({
      email: cleanEmail,
      password: passwordStr,
      fullName: cleanName,
      role: 'admin',
    });

    const { data: provRes, error: provErr } = await supabaseAdmin.rpc('provision_admin_account', {
      p_auth_user_id: authUserId,
      p_full_name: cleanName,
      p_email: cleanEmail,
      p_phone: null,
      p_pin: pinStr,
      p_is_owner: false,
      p_created_by_profile_id: req.auth.profileId,
    });
    if (provErr) throw new Error(provErr.message);

    if (provRes?.profile_id) {
      await supabaseAdmin
        .from('profiles')
        .update({ password_hash: hashPassword(passwordStr), updated_at: new Date().toISOString() })
        .eq('id', provRes.profile_id);
    }

    return res.status(201).json({
      ok: true,
      admin: {
        email: cleanEmail,
        fullName: cleanName,
        isOwner: false,
      },
    });
  } catch (error: any) {
    console.error('Create admin error:', error);
    return res.status(500).json({ error: error.message || 'Failed to create Admin account.' });
  }
});

// POST /api/admin/owner/reset-pin (Authorized system owner only: via owner session OR verified owner Google ID token)
adminRouter.post('/owner/reset-pin', async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isAdminIpRateLimited(clientIp, 10)) {
      return res.status(429).json({ error: 'Too many PIN reset attempts. Please wait 15 minutes.' });
    }

    const allowedOwners = getAllowedAdminEmails();
    let verifiedOwnerEmail: string | null = null;
    let verifiedOwnerProfileId: number | null = null;

    // Method 1: Active authenticated Owner session token
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice('Bearer '.length).trim();
      const session = verifySessionToken(token);
      if (session && session.role === 'admin') {
        const { data: cred } = await supabaseAdmin
          .from('admin_credentials')
          .select('is_owner, token_version')
          .eq('profile_id', session.profileId)
          .maybeSingle();
        if (
          cred &&
          cred.is_owner &&
          typeof session.tokenVersion === 'number' &&
          session.tokenVersion === cred.token_version &&
          allowedOwners.includes(session.email.toLowerCase())
        ) {
          verifiedOwnerEmail = session.email.toLowerCase();
          verifiedOwnerProfileId = session.profileId;
        }
      }
    }

    // Method 2: Firebase Google ID Token strictly matching an authorized system owner email
    const { idToken, targetEmail, newPin, newPassword } = req.body || {};
    if (!verifiedOwnerEmail && typeof idToken === 'string' && idToken.trim()) {
      try {
        const decoded = await adminAuth.verifyIdToken(idToken);
        const googleEmail = (decoded.email || '').toLowerCase();
        if (googleEmail && allowedOwners.includes(googleEmail)) {
          verifiedOwnerEmail = googleEmail;
          const { data: ownerProf } = await supabaseAdmin
            .from('profiles')
            .select('id')
            .eq('role', 'admin')
            .eq('email', googleEmail)
            .maybeSingle();
          verifiedOwnerProfileId = ownerProf?.id ?? null;
        }
      } catch {
        recordAdminIpFailure(clientIp);
        return res.status(401).json({ error: 'Invalid system owner Google verification token.' });
      }
    }

    if (!verifiedOwnerEmail) {
      recordAdminIpFailure(clientIp);
      return res.status(403).json({
        error: 'Only the authorized system owner can reset the Admin Security PIN.',
      });
    }

    if (getEnvAdminSecrets()) {
      return res.status(400).json({
        error:
          'Admin credentials are managed via server environment variables. Update ADMIN_SECURITY_PIN in Settings -> Secrets.',
      });
    }

    const cleanTargetEmail = String(targetEmail || verifiedOwnerEmail).trim().toLowerCase();
    const pinStr = typeof newPin === 'string' ? newPin.trim() : '';
    const passwordStr = typeof newPassword === 'string' ? newPassword : '';

    if (!/^\d{4}$/.test(pinStr)) {
      return res.status(400).json({ error: 'New Security PIN must be exactly 4 numeric digits.' });
    }
    if (passwordStr && passwordStr.length < 8) {
      return res.status(400).json({ error: 'New Admin password must be at least 8 characters long.' });
    }

    const { data: targetProfile, error: targetErr } = await supabaseAdmin
      .from('profiles')
      .select('*')
      .eq('role', 'admin')
      .eq('email', cleanTargetEmail)
      .maybeSingle();
    if (targetErr) throw new Error(targetErr.message);
    if (!targetProfile) {
      return res.status(404).json({ error: 'Target Admin account not found.' });
    }

    const { data: targetCred } = await supabaseAdmin
      .from('admin_credentials')
      .select('*')
      .eq('profile_id', targetProfile.id)
      .maybeSingle();

    let targetAuthUserId: string | null = targetProfile.auth_user_id || null;
    if (passwordStr) {
      targetAuthUserId = await ensureSupabaseAuthUser({
        existingAuthUserId: targetAuthUserId,
        email: cleanTargetEmail,
        password: passwordStr,
        fullName: targetProfile.full_name,
        role: 'admin',
      });
      await supabaseAdmin
        .from('profiles')
        .update({
          auth_user_id: targetAuthUserId,
          uid: targetAuthUserId,
          password_hash: hashPassword(passwordStr),
          updated_at: new Date().toISOString(),
        })
        .eq('id', targetProfile.id);
    } else if (!targetAuthUserId) {
      targetAuthUserId = await findAuthUserIdByEmail(cleanTargetEmail);
    }

    if (targetAuthUserId && verifiedOwnerProfileId) {
      const { error: provErr } = await supabaseAdmin.rpc('provision_admin_account', {
        p_auth_user_id: targetAuthUserId,
        p_full_name: targetProfile.full_name,
        p_email: cleanTargetEmail,
        p_phone: targetProfile.phone || null,
        p_pin: pinStr,
        p_is_owner: Boolean(targetCred?.is_owner),
        p_created_by_profile_id: verifiedOwnerProfileId,
      });
      if (provErr) throw new Error(provErr.message);
    } else {
      const { error: resetPinErr } = await supabaseAdmin.rpc('admin_reset_pin_hash', {
        p_profile_id: targetProfile.id,
        p_pin: pinStr,
      });
      if (resetPinErr) throw new Error(resetPinErr.message);
    }

    clearAdminIpFailures(clientIp);
    return res.json({ ok: true, email: cleanTargetEmail });
  } catch (error: any) {
    console.error('Owner reset PIN error:', error);
    return res.status(500).json({ error: error.message || 'Failed to reset Admin Security PIN.' });
  }
});

// GET /api/admin/session (Verifies active Admin Bearer token against server tokenVersion)
adminRouter.get('/session', requireAuth('admin'), (req: AuthedRequest, res) => {
  return res.json({
    ok: true,
    admin: {
      email: req.auth!.email,
      isOwner: Boolean(req.auth!.isOwner),
    },
  });
});

// GET /api/admin/dashboard
adminRouter.get('/dashboard', requireAuth('admin'), async (_req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();

    const [
      profRes,
      studentRes,
      driverRes,
      docRes,
      subRes,
      payRes,
      bookRes,
      cancelRes,
      sosRes,
      resetRes,
      notifRes,
      settings,
    ] = await Promise.all([
      supabaseAdmin.from('profiles').select('id, full_name, phone, email'),
      supabaseAdmin.from('students').select('*').order('created_at', { ascending: false }),
      supabaseAdmin.from('drivers').select('*').order('created_at', { ascending: false }),
      supabaseAdmin.from('driver_documents').select('*'),
      supabaseAdmin.from('subscriptions').select('*').order('created_at', { ascending: false }),
      supabaseAdmin.from('payments').select('*').order('created_at', { ascending: false }),
      supabaseAdmin.from('bookings').select('*').order('created_at', { ascending: false }),
      supabaseAdmin.from('cancellation_requests').select('*').order('created_at', { ascending: false }),
      supabaseAdmin.from('sos_alerts').select('*').order('created_at', { ascending: false }),
      supabaseAdmin.from('password_reset_requests').select('*').order('created_at', { ascending: false }),
      supabaseAdmin
        .from('notifications')
        .select('*')
        .eq('recipient_role', 'admin')
        .order('created_at', { ascending: false })
        .limit(30),
      getPublicSettings(),
    ]);

    for (const r of [
      profRes,
      studentRes,
      driverRes,
      docRes,
      subRes,
      payRes,
      bookRes,
      cancelRes,
      sosRes,
      resetRes,
      notifRes,
    ]) {
      if (r.error) throw new Error(r.error.message);
    }

    const profileMap = new Map<number, { id: number; full_name: string; phone: string | null; email: string }>();
    for (const p of profRes.data || []) {
      profileMap.set(p.id, p);
    }

    const allSubs = (subRes.data || []).map(mapSubscriptionRow);
    const allDriverDocs = (docRes.data || []).map(mapDriverDocumentRow);
    const allPayments = (payRes.data || []).map(mapPaymentRow);
    const allBookings = (bookRes.data || []).map(mapBookingRow);
    const allCancellations = (cancelRes.data || []).map(mapCancellationRow);
    const allSos = (sosRes.data || []).map(mapSosAlertRow);
    const recentNotifs = (notifRes.data || []).map(mapNotificationRow);

    const now = new Date();

    const studentsEnriched = (studentRes.data || []).map((row) => {
      const st = mapStudentRow(row);
      const prof = profileMap.get(st.profileId);
      const activeSub =
        allSubs.find(
          (s) => s.studentId === st.id && s.status === 'active' && s.expiresAt && new Date(s.expiresAt) > now
        ) || null;
      return {
        ...st,
        fullName: prof?.full_name || 'Student',
        phone: prof?.phone || '',
        email: prof?.email || '',
        activeSubscription: activeSub,
      };
    });

    const driversEnriched = (driverRes.data || []).map((row) => {
      const dr = mapDriverRow(row);
      const prof = profileMap.get(dr.profileId);
      return {
        ...dr,
        fullName: prof?.full_name || 'Driver',
        phone: prof?.phone || '',
        email: prof?.email || '',
        documents: allDriverDocs.filter((d) => d.driverId === dr.id),
      };
    });

    const studentMap: Record<number, (typeof studentsEnriched)[number]> = {};
    for (const s of studentsEnriched) studentMap[s.id] = s;
    const driverMap: Record<number, (typeof driversEnriched)[number]> = {};
    for (const d of driversEnriched) driverMap[d.id] = d;

    const paymentsEnriched = allPayments.map((p) => ({
      ...p,
      studentName: studentMap[p.studentId]?.fullName || 'Student',
      studentPhone: studentMap[p.studentId]?.phone || '',
    }));

    const bookingsEnriched = allBookings.map((b) => ({
      ...b,
      studentName: studentMap[b.studentId]?.fullName || 'Student',
      studentPhone: studentMap[b.studentId]?.phone || '',
      driverName: b.driverId ? driverMap[b.driverId]?.fullName || 'Driver' : null,
      driverReg: b.driverId ? driverMap[b.driverId]?.vehicleRegNumber || '' : null,
    }));

    const cancellationsEnriched = allCancellations.map((c) => {
      const bk = allBookings.find((b) => b.id === c.bookingId);
      return {
        ...c,
        bookingCode: bk?.bookingCode || `#${c.bookingId}`,
        studentName: studentMap[c.studentId]?.fullName || 'Student',
        rideDate: bk?.rideDate || '',
        pickupTime: bk?.pickupTime || '',
      };
    });

    const sosEnriched = allSos.map((s) => ({
      ...s,
      studentName: studentMap[s.studentId]?.fullName || 'Student',
      studentPhone: studentMap[s.studentId]?.phone || '',
    }));

    const passwordResetsEnriched = (resetRes.data || []).map((r) => {
      const effectiveStatus =
        r.status === 'approved' && r.approval_expires_at && new Date(r.approval_expires_at) <= now
          ? 'expired'
          : r.status;
      const st = studentMap[r.student_id];
      return {
        id: r.id,
        studentId: r.student_id,
        studentName: st?.fullName || 'Student',
        registeredEmail: st?.email || r.submitted_email,
        registeredPhone: st?.phone || r.submitted_phone,
        submittedEmail: r.submitted_email,
        submittedPhone: r.submitted_phone,
        collegeName: st?.collegeName || '',
        collegeIdNumber: st?.collegeIdNumber || '',
        verificationStatus: st?.verificationStatus || 'pending',
        status: effectiveStatus,
        adminNote: r.admin_note ?? null,
        reviewedAt: r.reviewed_at ?? null,
        approvalExpiresAt: r.approval_expires_at ?? null,
        usedAt: r.used_at ?? null,
        createdAt: r.created_at,
      };
    });

    const stats = {
      pendingStudents: studentsEnriched.filter((s) => s.verificationStatus === 'pending').length,
      totalStudents: studentsEnriched.length,
      pendingPayments: paymentsEnriched.filter((p) => p.status === 'pending').length,
      activeSubscriptions: studentsEnriched.filter((s) => Boolean(s.activeSubscription)).length,
      pendingBookings: bookingsEnriched.filter((b) =>
        ['pending_admin', 'driver_rejected'].includes(b.status)
      ).length,
      activeRides: bookingsEnriched.filter((b) => b.status === 'ride_started').length,
      pendingDrivers: driversEnriched.filter((d) => d.approvalStatus === 'pending').length,
      onlineDrivers: driversEnriched.filter((d) => d.approvalStatus === 'approved' && d.isOnline).length,
      activeSos: sosEnriched.filter((s) => s.status !== 'resolved').length,
      pendingCancellations: cancellationsEnriched.filter((c) => c.status === 'pending').length,
      pendingPasswordResets: passwordResetsEnriched.filter((r) => r.status === 'pending').length,
    };

    return res.json({
      stats,
      students: studentsEnriched,
      drivers: driversEnriched,
      payments: paymentsEnriched,
      subscriptions: allSubs,
      bookings: bookingsEnriched,
      cancellations: cancellationsEnriched,
      sosAlerts: sosEnriched,
      passwordResets: passwordResetsEnriched,
      notifications: recentNotifs,
      settings,
    });
  } catch (error: any) {
    console.error('Admin dashboard error:', error);
    return res.status(500).json({ error: error.message || 'Failed to load admin dashboard.' });
  }
});

// POST /api/admin/students/:id/verify
adminRouter.post('/students/:id/verify', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = Number(req.params.id);
    if (!Number.isInteger(studentId) || studentId <= 0) {
      return res.status(400).json({ error: 'Invalid student ID.' });
    }
    const { status, reason } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const { data: updatedRow, error } = await supabaseAdmin
      .from('students')
      .update({
        verification_status: status,
        rejection_reason: status === 'rejected' ? String(reason || 'Document mismatch').trim() : null,
        verified_by: req.auth!.profileId,
        verified_at: new Date().toISOString(),
      })
      .eq('id', studentId)
      .select('*')
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!updatedRow) return res.status(404).json({ error: 'Student not found.' });

    const updated = mapStudentRow(updatedRow);
    const settings = await getPublicSettings();

    if (status === 'approved') {
      await appendStudentChatMessage({
        studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content:
          'Verification approved! Your student profile is now verified. Activate your UNIQRIDE 28-Day EV Pass (₹1,250 for 28 days) to start pre-booking EV bike rides.',
        metadataJson: {
          event: 'verification_approved',
          verificationStatus: 'approved',
          subscriptionPriceInr: settings.subscriptionPriceInr,
          subscriptionDays: settings.subscriptionDays,
        },
      });
    } else {
      await appendStudentChatMessage({
        studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Verification rejected: ${updated.rejectionReason}. Please contact UNIQRIDE support or re-register with clear documents.`,
        metadataJson: {
          event: 'verification_rejected',
          verificationStatus: 'rejected',
          reason: updated.rejectionReason,
        },
      });
    }

    broadcastToStudent(studentId, 'student:refresh', { reason: `verification_${status}` });
    return res.json({ student: updated });
  } catch (error: any) {
    console.error('Student verify error:', error);
    return res.status(500).json({ error: error.message || 'Failed to update student verification.' });
  }
});

// POST /api/admin/payments/:id/verify
adminRouter.post('/payments/:id/verify', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    if (!req.auth || req.auth.role !== 'admin' || !Number.isInteger(req.auth.profileId) || req.auth.profileId <= 0) {
      return res.status(403).json({ error: 'Admin authorization required.' });
    }
    const paymentId = Number(req.params.id);
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      return res.status(400).json({ error: 'Invalid payment ID.' });
    }
    const { status, note } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const { data: rpcOutcome, error: rpcErr } = await supabaseAdmin.rpc('admin_verify_payment', {
      p_payment_id: paymentId,
      p_decision: status,
      p_admin_note: note ? String(note).trim() : null,
      p_admin_profile_id: req.auth!.profileId,
    });
    if (rpcErr) throw new Error(rpcErr.message);

    const { data: updatedPaymentRow, error: payFetchErr } = await supabaseAdmin
      .from('payments')
      .select('*')
      .eq('id', paymentId)
      .single();
    if (payFetchErr || !updatedPaymentRow) {
      throw new Error(payFetchErr?.message || 'Failed to load verified payment.');
    }

    let createdSubRow: any = null;
    const subId = rpcOutcome?.subscription_id ?? updatedPaymentRow.subscription_id;
    if (status === 'approved' && subId) {
      const { data: subRow, error: subErr } = await supabaseAdmin
        .from('subscriptions')
        .select('*')
        .eq('id', subId)
        .maybeSingle();
      if (subErr) throw new Error(subErr.message);
      createdSubRow = subRow;
    }

    const outcome = {
      payment: mapPaymentRow(updatedPaymentRow),
      subscription: createdSubRow ? mapSubscriptionRow(createdSubRow) : null,
    };

    if (status === 'approved' && outcome.subscription) {
      const expDate = new Date(outcome.subscription.expiresAt!);
      await appendStudentChatMessage({
        studentId: outcome.payment.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Payment verified (UTR: ${outcome.payment.utrNumber})! Subscription activated: Your 28-day EV Pass is active until ${expDate.toLocaleDateString('en-IN')}. You can now pre-book EV bike rides.`,
        metadataJson: {
          event: 'subscription_activated',
          paymentId: outcome.payment.id,
          subscriptionId: outcome.subscription.id,
          expiresAt: expDate.toISOString(),
        },
      });
    } else {
      await appendStudentChatMessage({
        studentId: outcome.payment.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Payment verification rejected (UTR: ${outcome.payment.utrNumber}). Reason: ${outcome.payment.adminNote}. Please submit a valid payment proof.`,
        metadataJson: {
          event: 'payment_rejected',
          paymentId: outcome.payment.id,
          reason: outcome.payment.adminNote,
        },
      });
    }

    broadcastToStudent(outcome.payment.studentId, 'student:refresh', { reason: `payment_${status}` });
    return res.json(outcome);
  } catch (error: any) {
    console.error('Payment verify error:', error);
    return res.status(400).json({ error: error.message || 'Payment verification failed.' });
  }
});

// POST /api/admin/drivers/:id/approve
adminRouter.post('/drivers/:id/approve', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = Number(req.params.id);
    if (!Number.isInteger(driverId) || driverId <= 0) {
      return res.status(400).json({ error: 'Invalid driver ID.' });
    }
    const { status, reason } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const updatePayload: Record<string, unknown> = {
      approval_status: status,
      rejection_reason: status === 'rejected' ? String(reason || 'Document check failed').trim() : null,
      approved_by: req.auth!.profileId,
      approved_at: new Date().toISOString(),
    };
    if (status === 'rejected') {
      updatePayload.is_online = false;
    }

    const { data: updatedRow, error } = await supabaseAdmin
      .from('drivers')
      .update(updatePayload)
      .eq('id', driverId)
      .select('*')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!updatedRow) return res.status(404).json({ error: 'Driver not found.' });

    broadcastToDriver(driverId, 'driver:refresh', { reason: `approval_${status}` });
    return res.json({ driver: mapDriverRow(updatedRow) });
  } catch {
    return res.status(500).json({ error: 'Failed to update driver approval.' });
  }
});

// POST /api/admin/bookings/:id/assign
adminRouter.post('/bookings/:id/assign', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }
    const { driverId, reject, reason } = req.body || {};

    const { data: bookingRow, error: bookErr } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', bookingId)
      .maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    if (reject) {
      if (['completed', 'cancelled', 'ride_started'].includes(bookingRow.status)) {
        return res
          .status(400)
          .json({ error: `Cannot reject a booking that is already ${bookingRow.status}.` });
      }
      const { data: rejectedRow, error: rejErr } = await supabaseAdmin
        .from('bookings')
        .update({
          status: 'rejected',
          rejection_reason: String(reason || 'No EV bikes available for selected time slot.').trim(),
        })
        .eq('id', bookingId)
        .select('*')
        .single();
      if (rejErr || !rejectedRow) throw new Error(rejErr?.message || 'Failed to reject booking.');

      const booking = mapBookingRow(rejectedRow);
      await appendStudentChatMessage({
        studentId: booking.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Booking rejected (${booking.bookingCode}): ${booking.rejectionReason}`,
        metadataJson: {
          event: 'booking_rejected',
          bookingId: booking.id,
          bookingCode: booking.bookingCode,
          reason: booking.rejectionReason,
        },
      });
      broadcastToStudent(booking.studentId, 'student:refresh', { reason: 'booking_rejected' });
      return res.json({ booking });
    }

    if (!['pending_admin', 'driver_rejected', 'driver_assigned'].includes(bookingRow.status)) {
      return res
        .status(400)
        .json({ error: `Cannot assign a driver while booking is ${bookingRow.status}.` });
    }

    const dId = Number(driverId);
    if (!Number.isInteger(dId) || dId <= 0) {
      return res.status(400).json({ error: 'Select an approved EV bike driver to assign.' });
    }

    const { data: driverRow, error: drvErr } = await supabaseAdmin
      .from('drivers')
      .select('*')
      .eq('id', dId)
      .maybeSingle();
    if (drvErr) throw new Error(drvErr.message);
    if (!driverRow || driverRow.approval_status !== 'approved') {
      throw new Error('Selected driver is not approved.');
    }

    const { data: driverProfile, error: dpErr } = await supabaseAdmin
      .from('profiles')
      .select('id, full_name')
      .eq('id', driverRow.profile_id)
      .single();
    if (dpErr || !driverProfile) throw new Error('Driver profile not found.');

    const { data: assignedRow, error: assignErr } = await supabaseAdmin
      .from('bookings')
      .update({
        driver_id: dId,
        status: 'driver_assigned',
        rejection_reason: null,
      })
      .eq('id', bookingId)
      .select('*')
      .single();
    if (assignErr || !assignedRow) throw new Error(assignErr?.message || 'Failed to assign driver.');

    const assigned = mapBookingRow(assignedRow);

    await appendStudentChatMessage({
      studentId: assigned.studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: `Booking confirmed (${assigned.bookingCode}) & Driver assigned! ${driverProfile.full_name} (${driverRow.ev_bike_model} · ${driverRow.vehicle_reg_number}) is reviewing your ride request.`,
      metadataJson: {
        event: 'driver_assigned',
        bookingId: assigned.id,
        bookingCode: assigned.bookingCode,
        driverName: driverProfile.full_name,
        evBikeModel: driverRow.ev_bike_model,
        vehicleRegNumber: driverRow.vehicle_reg_number,
      },
    });

    await createNotification({
      recipientProfileId: driverProfile.id,
      recipientRole: 'driver',
      title: `New Ride Assigned (${assigned.bookingCode})`,
      body: `${assigned.pickupAddress} → ${assigned.dropAddress} on ${assigned.rideDate} at ${assigned.pickupTime}`,
      eventType: 'booking_assigned',
    });

    broadcastToDriver(driverRow.id, 'driver:booking_assigned', assigned);
    broadcastToStudent(assigned.studentId, 'student:refresh', { reason: 'driver_assigned' });

    return res.json({ booking: assigned });
  } catch (error: any) {
    console.error('Assign driver error:', error);
    return res.status(400).json({ error: error.message || 'Failed to update booking.' });
  }
});

// POST /api/admin/cancellations/:id/review
adminRouter.post('/cancellations/:id/review', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const cancelId = Number(req.params.id);
    if (!Number.isInteger(cancelId) || cancelId <= 0) {
      return res.status(400).json({ error: 'Invalid cancellation request ID.' });
    }
    const { status, note } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const { data: reqRow, error: fetchErr } = await supabaseAdmin
      .from('cancellation_requests')
      .select('*')
      .eq('id', cancelId)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!reqRow) throw new Error('Cancellation request not found.');
    if (reqRow.status !== 'pending') throw new Error('Already reviewed.');

    const { data: reviewedRow, error: updErr } = await supabaseAdmin
      .from('cancellation_requests')
      .update({
        status,
        admin_note: note ? String(note).trim() : null,
        reviewed_by: req.auth!.profileId,
        reviewed_at: new Date().toISOString(),
      })
      .eq('id', cancelId)
      .eq('status', 'pending')
      .select('*')
      .single();
    if (updErr || !reviewedRow) throw new Error(updErr?.message || 'Failed to update cancellation.');

    const { data: bkRow } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', reqRow.booking_id)
      .maybeSingle();

    if (status === 'approved' && bkRow) {
      await supabaseAdmin.from('bookings').update({ status: 'cancelled' }).eq('id', bkRow.id);
    }

    const reviewed = mapCancellationRow(reviewedRow);
    const booking = bkRow ? mapBookingRow(bkRow) : null;

    await appendStudentChatMessage({
      studentId: reviewed.studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content:
        status === 'approved'
          ? `Cancellation approved for booking ${booking?.bookingCode || ''}.`
          : `Cancellation rejected for booking ${booking?.bookingCode || ''}. ${reviewed.adminNote || ''}`,
      metadataJson: {
        event: status === 'approved' ? 'cancellation_approved' : 'cancellation_rejected',
        bookingId: reviewed.bookingId,
        status,
      },
    });

    if (booking?.driverId) {
      broadcastToDriver(booking.driverId, 'driver:refresh', { reason: `cancellation_${status}` });
    }
    broadcastToStudent(reviewed.studentId, 'student:refresh', { reason: `cancellation_${status}` });

    return res.json({ reviewed, booking });
  } catch (error: any) {
    return res.status(400).json({ error: error.message || 'Failed to review cancellation.' });
  }
});

// POST /api/admin/sos/:id/update
adminRouter.post('/sos/:id/update', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const sosId = Number(req.params.id);
    if (!Number.isInteger(sosId) || sosId <= 0) {
      return res.status(400).json({ error: 'Invalid SOS alert ID.' });
    }
    const { status } = req.body || {};
    if (status !== 'acknowledged' && status !== 'resolved') {
      return res.status(400).json({ error: 'Status must be acknowledged or resolved.' });
    }

    const updatePayload: Record<string, unknown> = { status };
    if (status === 'resolved') {
      updatePayload.resolved_by = req.auth!.profileId;
      updatePayload.resolved_at = new Date().toISOString();
    }

    const { data: updatedRow, error } = await supabaseAdmin
      .from('sos_alerts')
      .update(updatePayload)
      .eq('id', sosId)
      .select('*')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!updatedRow) return res.status(404).json({ error: 'SOS alert not found.' });

    const updated = mapSosAlertRow(updatedRow);

    await appendStudentChatMessage({
      studentId: updated.studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content:
        status === 'acknowledged'
          ? `SOS Alert #${updated.id} has been ACKNOWLEDGED by UNIQRIDE Safety Team. Help is coordinating with you.`
          : `SOS Alert #${updated.id} has been marked RESOLVED by Admin.`,
      metadataJson: {
        event: `sos_${status}`,
        sosId: updated.id,
        status: updated.status,
      },
    });

    broadcastToStudent(updated.studentId, 'student:refresh', { reason: `sos_${status}` });
    return res.json({ alert: updated });
  } catch {
    return res.status(500).json({ error: 'Failed to update SOS alert.' });
  }
});

// POST /api/admin/password-resets/:id/review
adminRouter.post('/password-resets/:id/review', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const requestId = Number(req.params.id);
    if (!Number.isInteger(requestId) || requestId <= 0) {
      return res.status(400).json({ error: 'Invalid password reset request ID.' });
    }
    const { status, note } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const { data: reqRow, error: fetchErr } = await supabaseAdmin
      .from('password_reset_requests')
      .select('*')
      .eq('id', requestId)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!reqRow) throw new Error('Password reset request not found.');
    if (reqRow.status !== 'pending') {
      throw new Error(`Password reset request has already been ${reqRow.status}.`);
    }

    const approvalExpiresAt =
      status === 'approved' ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('password_reset_requests')
      .update({
        status,
        admin_note: note
          ? String(note).trim()
          : status === 'approved'
            ? 'Approved by Admin'
            : 'Rejected by Admin',
        reviewed_by: req.auth!.profileId,
        reviewed_at: new Date().toISOString(),
        approval_expires_at: approvalExpiresAt,
      })
      .eq('id', requestId)
      .eq('status', 'pending')
      .select('*')
      .single();
    if (updErr || !updated) throw new Error(updErr?.message || 'Failed to update password reset request.');

    await appendStudentChatMessage({
      studentId: updated.student_id,
      senderRole: 'assistant',
      messageType: 'status_card',
      content:
        status === 'approved'
          ? 'Admin approved your password reset request. Your password reset option is now unlocked in the chatbox (valid for 15 minutes).'
          : `Your password reset request was rejected by Admin.${updated.admin_note ? ` Reason: ${updated.admin_note}` : ''}`,
      metadataJson: {
        event: `password_reset_${status}`,
        requestId: updated.id,
        status: updated.status,
      },
    });

    broadcastToStudent(updated.student_id, 'student:refresh', { reason: `password_reset_${status}` });
    return res.json({
      request: {
        id: updated.id,
        studentId: updated.student_id,
        status: updated.status,
        adminNote: updated.admin_note,
        reviewedAt: updated.reviewed_at,
        approvalExpiresAt: updated.approval_expires_at,
      },
    });
  } catch (error: any) {
    console.error('Review password reset error:', error);
    return res.status(400).json({ error: error.message || 'Failed to review password reset request.' });
  }
});

// POST /api/admin/settings
adminRouter.post('/settings', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const {
      upiId,
      upiPayeeName,
      upiQrImageData,
      subscriptionPriceInr,
      subscriptionDays,
      emergencyContactPhone,
    } = req.body || {};

    if (upiId !== undefined) await setSetting('upi_id', String(upiId).trim());
    if (upiPayeeName !== undefined) await setSetting('upi_payee_name', String(upiPayeeName).trim());
    if (subscriptionPriceInr !== undefined) {
      const parsedPrice = Math.floor(Number(subscriptionPriceInr));
      const safePrice = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : 1250;
      await setSetting('subscription_price_inr', String(safePrice));
    }
    if (subscriptionDays !== undefined) {
      const parsedDays = Math.floor(Number(subscriptionDays));
      const safeDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 28;
      await setSetting('subscription_days', String(safeDays));
    }
    if (emergencyContactPhone !== undefined) {
      await setSetting('emergency_contact_phone', String(emergencyContactPhone).trim());
    }
    if (upiQrImageData) {
      const qrUrl = await saveBase64Image(upiQrImageData, 'upi_qr');
      await setSetting('upi_qr_image_url', qrUrl);
    }

    const updated = await getPublicSettings();
    broadcastToAllStudents('student:refresh', { reason: 'settings_updated' });
    return res.json({ settings: updated });
  } catch (error: any) {
    return res.status(400).json({ error: error.message || 'Failed to update settings.' });
  }
});

// POST /api/admin/announcements
adminRouter.post('/announcements', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { message } = req.body || {};
    if (!message?.trim()) {
      return res.status(400).json({ error: 'Announcement message cannot be empty.' });
    }
    const clean = String(message).trim();
    await setSetting('service_announcement', clean);

    const { data: allStudents, error } = await supabaseAdmin.from('students').select('id');
    if (error) throw new Error(error.message);

    for (const s of allStudents || []) {
      await appendStudentChatMessage({
        studentId: s.id,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Service Announcement: ${clean}`,
        metadataJson: { event: 'service_announcement' },
      });
    }

    broadcastToAllStudents('student:refresh', { reason: 'announcement' });
    return res.json({ ok: true, count: (allStudents || []).length });
  } catch {
    return res.status(500).json({ error: 'Failed to broadcast announcement.' });
  }
});
