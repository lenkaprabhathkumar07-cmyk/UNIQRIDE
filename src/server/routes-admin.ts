import crypto from 'crypto';
import { Router } from 'express';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  adminCredentials,
  bookings,
  cancellationRequests,
  driverDocuments,
  drivers,
  notifications,
  passwordResetRequests,
  payments,
  profiles,
  sosAlerts,
  students,
  subscriptions,
} from '../db/schema.ts';
import {
  hashPassword,
  saveBase64Image,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from '../lib/auth-utils.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import {
  appendStudentChatMessage,
  AuthedRequest,
  createNotification,
  getAllowedAdminEmails,
  getPublicSettings,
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
    const envSecrets = getEnvAdminSecrets();
    const existingCreds = await db.select({ id: adminCredentials.id }).from(adminCredentials).limit(1);
    const hasConfiguredAdmin = Boolean(envSecrets) || existingCreds.length > 0;
    return res.json({
      needsOwnerSetup: !hasConfiguredAdmin,
      hasEnvCredentials: Boolean(envSecrets),
    });
  } catch {
    return res.status(500).json({ error: 'Failed to check admin auth status.' });
  }
});

// POST /api/admin/owner-setup (One-time setup strictly for authorized system owner when unconfigured)
adminRouter.post('/owner-setup', async (req, res) => {
  try {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isAdminIpRateLimited(clientIp, 10)) {
      return res.status(429).json({ error: 'Too many setup attempts. Please wait 15 minutes and try again.' });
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

    const passwordHash = hashPassword(passwordStr);
    const pinHash = hashPassword(pinStr);
    const displayName = String(fullName || 'UNIQRIDE System Owner').trim() || 'UNIQRIDE System Owner';

    const created = await db.transaction(async (tx) => {
      const existingCreds = await tx.select({ id: adminCredentials.id }).from(adminCredentials).limit(1);
      if (existingCreds.length > 0) {
        return { ok: false as const, status: 403, error: 'Admin account is already initialized. Public signup is disabled.' };
      }

      const [existingProfile] = await tx
        .select()
        .from(profiles)
        .where(eq(profiles.email, cleanEmail))
        .limit(1);

      if (existingProfile && existingProfile.role !== 'admin') {
        return { ok: false as const, status: 409, error: 'This email is already registered under a non-admin role.' };
      }

      const profile = existingProfile
        ? (
            await tx
              .update(profiles)
              .set({ passwordHash, fullName: displayName, updatedAt: new Date() })
              .where(eq(profiles.id, existingProfile.id))
              .returning()
          )[0]
        : (
            await tx
              .insert(profiles)
              .values({
                role: 'admin',
                fullName: displayName,
                email: cleanEmail,
                passwordHash,
              })
              .returning()
          )[0];

      const [cred] = await tx
        .insert(adminCredentials)
        .values({
          profileId: profile.id,
          pinHash,
          isOwner: true,
          tokenVersion: 1,
        })
        .returning();

      return { ok: true as const, profile, cred };
    });

    if (!created.ok) {
      return res.status(created.status).json({ error: created.error });
    }

    clearAdminIpFailures(clientIp);
    const token = signSessionToken(
      {
        profileId: created.profile.id,
        role: 'admin',
        email: created.profile.email,
        tokenVersion: created.cred.tokenVersion,
      },
      ADMIN_SESSION_TTL_SECONDS
    );

    return res.status(201).json({
      token,
      admin: {
        email: created.profile.email,
        fullName: created.profile.fullName,
        isOwner: created.cred.isOwner,
      },
    });
  } catch (error: any) {
    console.error('Owner setup error:', error);
    return res.status(500).json({ error: 'Failed to initialize Admin account.' });
  }
});

// POST /api/admin/login (Requires Admin Email + Admin Password + 4-digit Security PIN)
adminRouter.post('/login', async (req, res) => {
  try {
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

    let [adminRow] = await db
      .select({
        profile: profiles,
        cred: adminCredentials,
      })
      .from(profiles)
      .innerJoin(adminCredentials, eq(adminCredentials.profileId, profiles.id))
      .where(and(eq(profiles.role, 'admin'), eq(profiles.email, cleanEmail)))
      .limit(1);

    // If environment owner secrets are configured and DB row doesn't exist yet for an allowed owner email,
    // bootstrap its DB tracking row (hashed PIN/password) so lockout & tokenVersion revocation still apply.
    if (!adminRow && envSecrets && allowedOwners.includes(cleanEmail)) {
      const bootstrapped = await db.transaction(async (tx) => {
        const [existingProf] = await tx
          .select()
          .from(profiles)
          .where(eq(profiles.email, cleanEmail))
          .limit(1);
        if (existingProf && existingProf.role !== 'admin') return null;

        const prof =
          existingProf ||
          (
            await tx
              .insert(profiles)
              .values({
                role: 'admin',
                fullName: 'UNIQRIDE System Owner',
                email: cleanEmail,
                passwordHash: hashPassword(envSecrets.password),
              })
              .returning()
          )[0];

        const [existingCred] = await tx
          .select()
          .from(adminCredentials)
          .where(eq(adminCredentials.profileId, prof.id))
          .limit(1);

        const cred =
          existingCred ||
          (
            await tx
              .insert(adminCredentials)
              .values({
                profileId: prof.id,
                pinHash: hashPassword(envSecrets.pin),
                isOwner: true,
                tokenVersion: 1,
              })
              .returning()
          )[0];

        return { profile: prof, cred };
      });
      if (bootstrapped) adminRow = bootstrapped;
    }

    if (!adminRow) {
      recordAdminIpFailure(clientIp);
      return res.status(401).json({ error: 'Invalid Admin email, password, or security PIN.' });
    }

    // Check temporary account lockout
    if (adminRow.cred.lockedUntil && adminRow.cred.lockedUntil > new Date()) {
      const minutesLeft = Math.max(1, Math.ceil((adminRow.cred.lockedUntil.getTime() - Date.now()) / 60000));
      return res.status(429).json({
        error: `Admin login is temporarily locked after repeated failed attempts. Try again in ${minutesLeft} minute(s).`,
        lockedUntil: adminRow.cred.lockedUntil,
      });
    }

    const useEnvMatch = Boolean(envSecrets && allowedOwners.includes(cleanEmail));
    const passwordValid = useEnvMatch
      ? timingSafeStringMatch(passwordStr, envSecrets!.password)
      : Boolean(adminRow.profile.passwordHash && verifyPassword(passwordStr, adminRow.profile.passwordHash));
    const pinValid = useEnvMatch
      ? timingSafeStringMatch(pinStr, envSecrets!.pin)
      : verifyPassword(pinStr, adminRow.cred.pinHash);

    if (!passwordValid || !pinValid) {
      recordAdminIpFailure(clientIp);
      const nextAttempts =
        adminRow.cred.lockedUntil && adminRow.cred.lockedUntil <= new Date()
          ? 1
          : adminRow.cred.failedAttempts + 1;
      const shouldLock = nextAttempts >= ADMIN_MAX_FAILED_ATTEMPTS;
      const lockUntil = shouldLock ? new Date(Date.now() + ADMIN_LOCKOUT_MS) : null;

      await db
        .update(adminCredentials)
        .set({
          failedAttempts: nextAttempts,
          lockedUntil: lockUntil,
          updatedAt: new Date(),
        })
        .where(eq(adminCredentials.id, adminRow.cred.id));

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

    // Successful 3-factor login: reset failure counters
    clearAdminIpFailures(clientIp);
    await db
      .update(adminCredentials)
      .set({
        failedAttempts: 0,
        lockedUntil: null,
        updatedAt: new Date(),
      })
      .where(eq(adminCredentials.id, adminRow.cred.id));

    const token = signSessionToken(
      {
        profileId: adminRow.profile.id,
        role: 'admin',
        email: adminRow.profile.email,
        tokenVersion: adminRow.cred.tokenVersion,
      },
      ADMIN_SESSION_TTL_SECONDS
    );

    return res.json({
      token,
      admin: {
        email: adminRow.profile.email,
        fullName: adminRow.profile.fullName,
        isOwner: adminRow.cred.isOwner,
      },
    });
  } catch (error: any) {
    console.error('Admin login error:', error);
    return res.status(500).json({ error: 'Admin login failed.' });
  }
});

// POST /api/admin/logout (Revokes active Admin session token on server)
adminRouter.post('/logout', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    if (req.auth?.profileId) {
      await db
        .update(adminCredentials)
        .set({
          tokenVersion: sql`${adminCredentials.tokenVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(adminCredentials.profileId, req.auth.profileId));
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

    const passwordHash = hashPassword(passwordStr);
    const pinHash = hashPassword(pinStr);

    const result = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: profiles.id })
        .from(profiles)
        .where(eq(profiles.email, cleanEmail))
        .limit(1);

      if (existing) {
        return { ok: false as const, status: 409, error: 'An account with this email already exists.' };
      }

      const [profile] = await tx
        .insert(profiles)
        .values({
          role: 'admin',
          fullName: cleanName,
          email: cleanEmail,
          passwordHash,
        })
        .returning();

      await tx.insert(adminCredentials).values({
        profileId: profile.id,
        pinHash,
        isOwner: false,
        tokenVersion: 1,
        createdBy: req.auth!.profileId,
      });

      return { ok: true as const, profile };
    });

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    return res.status(201).json({
      ok: true,
      admin: {
        email: result.profile.email,
        fullName: result.profile.fullName,
        isOwner: false,
      },
    });
  } catch (error: any) {
    console.error('Create admin error:', error);
    return res.status(500).json({ error: 'Failed to create Admin account.' });
  }
});

// POST /api/admin/owner/reset-pin (Authorized system owner only: via owner session OR verified owner Google ID token)
adminRouter.post('/owner/reset-pin', async (req, res) => {
  try {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isAdminIpRateLimited(clientIp, 10)) {
      return res.status(429).json({ error: 'Too many PIN reset attempts. Please wait 15 minutes.' });
    }

    const allowedOwners = getAllowedAdminEmails();
    let verifiedOwnerEmail: string | null = null;

    // Method 1: Active authenticated Owner session token
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice('Bearer '.length).trim();
      const session = verifySessionToken(token);
      if (session && session.role === 'admin') {
        const [cred] = await db
          .select()
          .from(adminCredentials)
          .where(eq(adminCredentials.profileId, session.profileId))
          .limit(1);
        if (
          cred &&
          cred.isOwner &&
          typeof session.tokenVersion === 'number' &&
          session.tokenVersion === cred.tokenVersion &&
          allowedOwners.includes(session.email.toLowerCase())
        ) {
          verifiedOwnerEmail = session.email.toLowerCase();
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
        error: 'Admin credentials are managed via server environment variables. Update ADMIN_SECURITY_PIN in Settings -> Secrets.',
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

    const [targetProfile] = await db
      .select()
      .from(profiles)
      .where(and(eq(profiles.role, 'admin'), eq(profiles.email, cleanTargetEmail)))
      .limit(1);

    if (!targetProfile) {
      return res.status(404).json({ error: 'Target Admin account not found.' });
    }

    const pinHash = hashPassword(pinStr);
    await db.transaction(async (tx) => {
      if (passwordStr) {
        await tx
          .update(profiles)
          .set({ passwordHash: hashPassword(passwordStr), updatedAt: new Date() })
          .where(eq(profiles.id, targetProfile.id));
      }

      await tx
        .update(adminCredentials)
        .set({
          pinHash,
          failedAttempts: 0,
          lockedUntil: null,
          tokenVersion: sql`${adminCredentials.tokenVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(adminCredentials.profileId, targetProfile.id));
    });

    clearAdminIpFailures(clientIp);
    return res.json({ ok: true, email: cleanTargetEmail });
  } catch (error: any) {
    console.error('Owner reset PIN error:', error);
    return res.status(500).json({ error: 'Failed to reset Admin Security PIN.' });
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
    const studentRows = await db
      .select({
        student: students,
        profile: {
          id: profiles.id,
          fullName: profiles.fullName,
          phone: profiles.phone,
          email: profiles.email,
        },
      })
      .from(students)
      .innerJoin(profiles, eq(students.profileId, profiles.id))
      .orderBy(desc(students.createdAt));

    const driverRows = await db
      .select({
        driver: drivers,
        profile: {
          id: profiles.id,
          fullName: profiles.fullName,
          phone: profiles.phone,
          email: profiles.email,
        },
      })
      .from(drivers)
      .innerJoin(profiles, eq(drivers.profileId, profiles.id))
      .orderBy(desc(drivers.createdAt));

    const allDriverDocs = await db.select().from(driverDocuments);
    const allSubs = await db.select().from(subscriptions).orderBy(desc(subscriptions.createdAt));
    const allPayments = await db.select().from(payments).orderBy(desc(payments.createdAt));
    const allBookings = await db.select().from(bookings).orderBy(desc(bookings.createdAt));
    const allCancellations = await db
      .select()
      .from(cancellationRequests)
      .orderBy(desc(cancellationRequests.createdAt));
    const allSos = await db.select().from(sosAlerts).orderBy(desc(sosAlerts.createdAt));
    const allPasswordResets = await db
      .select()
      .from(passwordResetRequests)
      .orderBy(desc(passwordResetRequests.createdAt));
    const recentNotifs = await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientRole, 'admin'))
      .orderBy(desc(notifications.createdAt))
      .limit(30);

    const settings = await getPublicSettings();

    const studentsEnriched = studentRows.map((row) => {
      const activeSub =
        allSubs.find(
          (s) => s.studentId === row.student.id && s.status === 'active' && s.expiresAt && s.expiresAt > new Date()
        ) || null;
      return {
        ...row.student,
        fullName: row.profile.fullName,
        phone: row.profile.phone,
        email: row.profile.email,
        activeSubscription: activeSub,
      };
    });

    const driversEnriched = driverRows.map((row) => ({
      ...row.driver,
      fullName: row.profile.fullName,
      phone: row.profile.phone,
      email: row.profile.email,
      documents: allDriverDocs.filter((d) => d.driverId === row.driver.id),
    }));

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

    const now = new Date();
    const passwordResetsEnriched = allPasswordResets.map((r) => {
      const effectiveStatus =
        r.status === 'approved' && r.approvalExpiresAt && r.approvalExpiresAt <= now
          ? 'expired'
          : r.status;
      const st = studentMap[r.studentId];
      return {
        id: r.id,
        studentId: r.studentId,
        studentName: st?.fullName || 'Student',
        registeredEmail: st?.email || r.submittedEmail,
        registeredPhone: st?.phone || r.submittedPhone,
        submittedEmail: r.submittedEmail,
        submittedPhone: r.submittedPhone,
        collegeName: st?.collegeName || '',
        collegeIdNumber: st?.collegeIdNumber || '',
        verificationStatus: st?.verificationStatus || 'pending',
        status: effectiveStatus,
        adminNote: r.adminNote,
        reviewedAt: r.reviewedAt,
        approvalExpiresAt: r.approvalExpiresAt,
        usedAt: r.usedAt,
        createdAt: r.createdAt,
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
    return res.status(500).json({ error: 'Failed to load admin dashboard.' });
  }
});

// POST /api/admin/students/:id/verify
adminRouter.post('/students/:id/verify', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const studentId = Number(req.params.id);
    const { status, reason } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const [updated] = await db
      .update(students)
      .set({
        verificationStatus: status,
        rejectionReason: status === 'rejected' ? String(reason || 'Document mismatch').trim() : null,
        verifiedBy: req.auth!.profileId,
        verifiedAt: new Date(),
      })
      .where(eq(students.id, studentId))
      .returning();

    if (!updated) return res.status(404).json({ error: 'Student not found.' });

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
    return res.status(500).json({ error: 'Failed to update student verification.' });
  }
});

// POST /api/admin/payments/:id/verify
adminRouter.post('/payments/:id/verify', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const paymentId = Number(req.params.id);
    const { status, note } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const settings = await getPublicSettings();

    const outcome = await db.transaction(async (tx) => {
      const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
      if (!payment) throw new Error('Payment record not found.');
      if (payment.status !== 'pending') {
        throw new Error(`Payment has already been ${payment.status}.`);
      }

      if (status === 'approved') {
        const startsAt = new Date();
        const expiresAt = new Date(
          startsAt.getTime() + settings.subscriptionDays * 24 * 60 * 60 * 1000
        );

        await tx
          .update(subscriptions)
          .set({ status: 'expired' })
          .where(and(eq(subscriptions.studentId, payment.studentId), eq(subscriptions.status, 'active')));

        const [sub] = await tx
          .insert(subscriptions)
          .values({
            studentId: payment.studentId,
            planName: `UNIQRIDE ${settings.subscriptionDays}-Day EV Pass`,
            amountInr: payment.amountInr,
            durationDays: settings.subscriptionDays,
            status: 'active',
            startsAt,
            expiresAt,
            expiryReminderSent: false,
          })
          .returning();

        const [updatedPayment] = await tx
          .update(payments)
          .set({
            status: 'approved',
            subscriptionId: sub.id,
            adminNote: note ? String(note).trim() : 'Verified by Admin',
            reviewedBy: req.auth!.profileId,
            reviewedAt: new Date(),
          })
          .where(eq(payments.id, paymentId))
          .returning();

        return { payment: updatedPayment, subscription: sub };
      } else {
        const [updatedPayment] = await tx
          .update(payments)
          .set({
            status: 'rejected',
            adminNote: note ? String(note).trim() : 'UTR or payment proof could not be verified',
            reviewedBy: req.auth!.profileId,
            reviewedAt: new Date(),
          })
          .where(eq(payments.id, paymentId))
          .returning();

        return { payment: updatedPayment, subscription: null };
      }
    });

    if (status === 'approved' && outcome.subscription) {
      await appendStudentChatMessage({
        studentId: outcome.payment.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Payment verified (UTR: ${outcome.payment.utrNumber})! Subscription activated: Your 28-day EV Pass is active until ${outcome.subscription.expiresAt!.toLocaleDateString('en-IN')}. You can now pre-book EV bike rides.`,
        metadataJson: {
          event: 'subscription_activated',
          paymentId: outcome.payment.id,
          subscriptionId: outcome.subscription.id,
          expiresAt: outcome.subscription.expiresAt!.toISOString(),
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
    const driverId = Number(req.params.id);
    const { status, reason } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const [updated] = await db
      .update(drivers)
      .set({
        approvalStatus: status,
        rejectionReason: status === 'rejected' ? String(reason || 'Document check failed').trim() : null,
        approvedBy: req.auth!.profileId,
        approvedAt: new Date(),
        isOnline: status === 'rejected' ? false : undefined,
      })
      .where(eq(drivers.id, driverId))
      .returning();

    if (!updated) return res.status(404).json({ error: 'Driver not found.' });

    broadcastToDriver(driverId, 'driver:refresh', { reason: `approval_${status}` });
    return res.json({ driver: updated });
  } catch {
    return res.status(500).json({ error: 'Failed to update driver approval.' });
  }
});

// POST /api/admin/bookings/:id/assign
adminRouter.post('/bookings/:id/assign', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const bookingId = Number(req.params.id);
    const { driverId, reject, reason } = req.body || {};

    const result = await db.transaction(async (tx) => {
      const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
      if (!booking) throw new Error('Booking not found.');

      if (reject) {
        const [rejected] = await tx
          .update(bookings)
          .set({
            status: 'rejected',
            rejectionReason: String(reason || 'No EV bikes available for selected time slot.').trim(),
          })
          .where(eq(bookings.id, bookingId))
          .returning();
        return { rejected: true, booking: rejected, driverRow: null };
      }

      const dId = Number(driverId);
      if (!dId) throw new Error('Select an approved EV bike driver to assign.');

      const [driverRow] = await tx
        .select({
          driver: drivers,
          profile: profiles,
        })
        .from(drivers)
        .innerJoin(profiles, eq(drivers.profileId, profiles.id))
        .where(eq(drivers.id, dId))
        .limit(1);

      if (!driverRow || driverRow.driver.approvalStatus !== 'approved') {
        throw new Error('Selected driver is not approved.');
      }

      const [assigned] = await tx
        .update(bookings)
        .set({
          driverId: dId,
          status: 'driver_assigned',
          rejectionReason: null,
        })
        .where(eq(bookings.id, bookingId))
        .returning();

      return { rejected: false, booking: assigned, driverRow };
    });

    if (result.rejected) {
      await appendStudentChatMessage({
        studentId: result.booking.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Booking rejected (${result.booking.bookingCode}): ${result.booking.rejectionReason}`,
        metadataJson: {
          event: 'booking_rejected',
          bookingId: result.booking.id,
          bookingCode: result.booking.bookingCode,
          reason: result.booking.rejectionReason,
        },
      });
      broadcastToStudent(result.booking.studentId, 'student:refresh', { reason: 'booking_rejected' });
    } else if (result.driverRow) {
      await appendStudentChatMessage({
        studentId: result.booking.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Booking confirmed (${result.booking.bookingCode}) & Driver assigned! ${result.driverRow.profile.fullName} (${result.driverRow.driver.evBikeModel} · ${result.driverRow.driver.vehicleRegNumber}) is reviewing your ride request.`,
        metadataJson: {
          event: 'driver_assigned',
          bookingId: result.booking.id,
          bookingCode: result.booking.bookingCode,
          driverName: result.driverRow.profile.fullName,
          evBikeModel: result.driverRow.driver.evBikeModel,
          vehicleRegNumber: result.driverRow.driver.vehicleRegNumber,
        },
      });

      await createNotification({
        recipientProfileId: result.driverRow.profile.id,
        recipientRole: 'driver',
        title: `New Ride Assigned (${result.booking.bookingCode})`,
        body: `${result.booking.pickupAddress} → ${result.booking.dropAddress} on ${result.booking.rideDate} at ${result.booking.pickupTime}`,
        eventType: 'booking_assigned',
      });

      broadcastToDriver(result.driverRow.driver.id, 'driver:booking_assigned', result.booking);
      broadcastToStudent(result.booking.studentId, 'student:refresh', { reason: 'driver_assigned' });
    }

    return res.json({ booking: result.booking });
  } catch (error: any) {
    console.error('Assign driver error:', error);
    return res.status(400).json({ error: error.message || 'Failed to update booking.' });
  }
});

// POST /api/admin/cancellations/:id/review
adminRouter.post('/cancellations/:id/review', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const cancelId = Number(req.params.id);
    const { status, note } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const updated = await db.transaction(async (tx) => {
      const [reqRow] = await tx
        .select()
        .from(cancellationRequests)
        .where(eq(cancellationRequests.id, cancelId))
        .limit(1);
      if (!reqRow) throw new Error('Cancellation request not found.');
      if (reqRow.status !== 'pending') throw new Error('Already reviewed.');

      const [reviewed] = await tx
        .update(cancellationRequests)
        .set({
          status,
          adminNote: note ? String(note).trim() : null,
          reviewedBy: req.auth!.profileId,
          reviewedAt: new Date(),
        })
        .where(eq(cancellationRequests.id, cancelId))
        .returning();

      const [bk] = await tx.select().from(bookings).where(eq(bookings.id, reqRow.bookingId)).limit(1);

      if (status === 'approved' && bk) {
        await tx.update(bookings).set({ status: 'cancelled' }).where(eq(bookings.id, bk.id));
      }

      return { reviewed, booking: bk };
    });

    await appendStudentChatMessage({
      studentId: updated.reviewed.studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content:
        status === 'approved'
          ? `Cancellation approved for booking ${updated.booking?.bookingCode || ''}.`
          : `Cancellation rejected for booking ${updated.booking?.bookingCode || ''}. ${updated.reviewed.adminNote || ''}`,
      metadataJson: {
        event: status === 'approved' ? 'cancellation_approved' : 'cancellation_rejected',
        bookingId: updated.reviewed.bookingId,
        status,
      },
    });

    if (updated.booking?.driverId) {
      broadcastToDriver(updated.booking.driverId, 'driver:refresh', { reason: `cancellation_${status}` });
    }
    broadcastToStudent(updated.reviewed.studentId, 'student:refresh', { reason: `cancellation_${status}` });

    return res.json(updated);
  } catch (error: any) {
    return res.status(400).json({ error: error.message || 'Failed to review cancellation.' });
  }
});

// POST /api/admin/sos/:id/update
adminRouter.post('/sos/:id/update', requireAuth('admin'), async (req: AuthedRequest, res) => {
  try {
    const sosId = Number(req.params.id);
    const { status } = req.body || {};
    if (status !== 'acknowledged' && status !== 'resolved') {
      return res.status(400).json({ error: 'Status must be acknowledged or resolved.' });
    }

    const [updated] = await db
      .update(sosAlerts)
      .set({
        status,
        resolvedBy: status === 'resolved' ? req.auth!.profileId : undefined,
        resolvedAt: status === 'resolved' ? new Date() : undefined,
      })
      .where(eq(sosAlerts.id, sosId))
      .returning();

    if (!updated) return res.status(404).json({ error: 'SOS alert not found.' });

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
    const requestId = Number(req.params.id);
    const { status, note } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      return res.status(400).json({ error: 'Status must be approved or rejected.' });
    }

    const updated = await db.transaction(async (tx) => {
      const [reqRow] = await tx
        .select()
        .from(passwordResetRequests)
        .where(eq(passwordResetRequests.id, requestId))
        .limit(1);

      if (!reqRow) throw new Error('Password reset request not found.');
      if (reqRow.status !== 'pending') {
        throw new Error(`Password reset request has already been ${reqRow.status}.`);
      }

      const approvalExpiresAt =
        status === 'approved' ? new Date(Date.now() + 15 * 60 * 1000) : null;

      const [reviewed] = await tx
        .update(passwordResetRequests)
        .set({
          status,
          adminNote: note ? String(note).trim() : status === 'approved' ? 'Approved by Admin' : 'Rejected by Admin',
          reviewedBy: req.auth!.profileId,
          reviewedAt: new Date(),
          approvalExpiresAt,
        })
        .where(eq(passwordResetRequests.id, requestId))
        .returning();

      return reviewed;
    });

    await appendStudentChatMessage({
      studentId: updated.studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content:
        status === 'approved'
          ? 'Admin approved your password reset request. Your password reset option is now unlocked in the chatbox (valid for 15 minutes).'
          : `Your password reset request was rejected by Admin.${updated.adminNote ? ` Reason: ${updated.adminNote}` : ''}`,
      metadataJson: {
        event: `password_reset_${status}`,
        requestId: updated.id,
        status: updated.status,
      },
    });

    broadcastToStudent(updated.studentId, 'student:refresh', { reason: `password_reset_${status}` });
    return res.json({
      request: {
        id: updated.id,
        studentId: updated.studentId,
        status: updated.status,
        adminNote: updated.adminNote,
        reviewedAt: updated.reviewedAt,
        approvalExpiresAt: updated.approvalExpiresAt,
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
      await setSetting('subscription_price_inr', String(Number(subscriptionPriceInr) || 1250));
    }
    if (subscriptionDays !== undefined) {
      await setSetting('subscription_days', String(Number(subscriptionDays) || 28));
    }
    if (emergencyContactPhone !== undefined) {
      await setSetting('emergency_contact_phone', String(emergencyContactPhone).trim());
    }
    if (upiQrImageData) {
      const qrUrl = saveBase64Image(upiQrImageData, 'upi_qr');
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
    const { message } = req.body || {};
    if (!message?.trim()) {
      return res.status(400).json({ error: 'Announcement message cannot be empty.' });
    }
    const clean = String(message).trim();
    await setSetting('service_announcement', clean);

    const allStudents = await db.select({ id: students.id }).from(students);
    for (const s of allStudents) {
      await appendStudentChatMessage({
        studentId: s.id,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Service Announcement: ${clean}`,
        metadataJson: { event: 'service_announcement' },
      });
    }

    broadcastToAllStudents('student:refresh', { reason: 'announcement' });
    return res.json({ ok: true, count: allStudents.length });
  } catch {
    return res.status(500).json({ error: 'Failed to broadcast announcement.' });
  }
});
