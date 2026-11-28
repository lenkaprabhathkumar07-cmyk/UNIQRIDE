import crypto from 'crypto';
import { Router } from 'express';
import { and, desc, eq, gte, inArray, or } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  bookingOtp,
  bookings,
  cancellationRequests,
  chatConversations,
  chatMessages,
  driverDocuments,
  driverLocations,
  drivers,
  passwordResetRequests,
  payments,
  profiles,
  rideHistory,
  sosAlerts,
  students,
  subscriptions,
} from '../db/schema.ts';
import {
  generateBookingCode,
  hashPassword,
  saveBase64Image,
  signSessionToken,
  verifyPassword,
} from '../lib/auth-utils.ts';
import { resolveCollegeInput } from '../lib/college-resolver.ts';
import {
  appendStudentChatMessage,
  AuthedRequest,
  checkAndSendExpiryReminder,
  createNotification,
  getOrCreateStudentConversation,
  getPublicSettings,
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
  const [studentRow] = await db
    .select({
      student: students,
      profile: {
        id: profiles.id,
        fullName: profiles.fullName,
        phone: profiles.phone,
        email: profiles.email,
        avatarUrl: profiles.avatarUrl,
      },
    })
    .from(students)
    .innerJoin(profiles, eq(students.profileId, profiles.id))
    .where(eq(students.id, studentId))
    .limit(1);

  if (!studentRow) return null;

  const conv = await getOrCreateStudentConversation(studentId);
  const messages = await db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.conversationId, conv.id))
    .orderBy(chatMessages.createdAt, chatMessages.id);

  const subList = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.studentId, studentId))
    .orderBy(desc(subscriptions.createdAt));

  const activeSubscription =
    subList.find((s) => s.status === 'active' && s.expiresAt && s.expiresAt > new Date()) || null;

  const paymentList = await db
    .select()
    .from(payments)
    .where(eq(payments.studentId, studentId))
    .orderBy(desc(payments.createdAt));

  const bookingRows = await db
    .select()
    .from(bookings)
    .where(eq(bookings.studentId, studentId))
    .orderBy(desc(bookings.createdAt));

  const bookingIds = bookingRows.map((b) => b.id);
  const driverIds = Array.from(
    new Set(bookingRows.map((b) => b.driverId).filter((d): d is number => typeof d === 'number'))
  );

  const otps =
    bookingIds.length > 0
      ? await db.select().from(bookingOtp).where(inArray(bookingOtp.bookingId, bookingIds))
      : [];

  const driverInfos =
    driverIds.length > 0
      ? await db
          .select({
            driver: drivers,
            profile: {
              fullName: profiles.fullName,
              phone: profiles.phone,
            },
          })
          .from(drivers)
          .innerJoin(profiles, eq(drivers.profileId, profiles.id))
          .where(inArray(drivers.id, driverIds))
      : [];

  const driverDocs =
    driverIds.length > 0
      ? await db.select().from(driverDocuments).where(inArray(driverDocuments.driverId, driverIds))
      : [];

  const activeLocations =
    bookingIds.length > 0
      ? await db
          .select()
          .from(driverLocations)
          .where(inArray(driverLocations.bookingId, bookingIds))
          .orderBy(desc(driverLocations.recordedAt))
      : [];

  const enrichedBookings = bookingRows.map((b) => {
    const otp = otps.find((o) => o.bookingId === b.id);
    const drv = driverInfos.find((d) => d.driver.id === b.driverId);
    const drvPhoto = driverDocs.find(
      (doc) => doc.driverId === b.driverId && doc.docType === 'profile_photo'
    );
    const latestLoc = activeLocations.find((l) => l.bookingId === b.id) || null;
    return {
      ...b,
      otp:
        otp && !otp.isUsed && otp.expiresAt > new Date()
          ? { otpCode: otp.otpCode, expiresAt: otp.expiresAt }
          : null,
      driver: drv
        ? {
            id: drv.driver.id,
            fullName: drv.profile.fullName,
            phone: drv.profile.phone,
            evBikeModel: drv.driver.evBikeModel,
            vehicleRegNumber: drv.driver.vehicleRegNumber,
            photoUrl: drvPhoto?.fileUrl || null,
          }
        : null,
      latestLocation: latestLoc,
    };
  });

  const cancellations = await db
    .select()
    .from(cancellationRequests)
    .where(eq(cancellationRequests.studentId, studentId))
    .orderBy(desc(cancellationRequests.createdAt));

  const sosList = await db
    .select()
    .from(sosAlerts)
    .where(eq(sosAlerts.studentId, studentId))
    .orderBy(desc(sosAlerts.createdAt));

  const history = await db
    .select()
    .from(rideHistory)
    .where(eq(rideHistory.studentId, studentId))
    .orderBy(desc(rideHistory.completedAt));

  const settings = await getPublicSettings();

  return {
    student: {
      id: studentRow.student.id,
      profileId: studentRow.profile.id,
      fullName: studentRow.profile.fullName,
      phone: studentRow.profile.phone,
      email: studentRow.profile.email,
      collegeName: studentRow.student.collegeName,
      collegeInputRaw: studentRow.student.collegeInputRaw,
      collegeIdNumber: studentRow.student.collegeIdNumber,
      collegeIdPhotoUrl: studentRow.student.collegeIdPhotoUrl,
      selfieUrl: studentRow.student.selfieUrl,
      verificationStatus: studentRow.student.verificationStatus,
      rejectionReason: studentRow.student.rejectionReason,
      createdAt: studentRow.student.createdAt,
    },
    activeSubscription,
    subscriptions: subList,
    payments: paymentList,
    bookings: enrichedBookings,
    cancellations,
    sosAlerts: sosList,
    rideHistory: history,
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
  try {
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

    const existing = await db
      .select({ id: profiles.id })
      .from(profiles)
      .where(or(eq(profiles.email, cleanEmail), eq(profiles.phone, cleanPhone)))
      .limit(1);

    if (existing.length > 0) {
      return res.status(409).json({
        error: 'An account with this mobile number or email address already exists. Please log in instead.',
      });
    }

    const collegeIdPhotoUrl = saveBase64Image(collegeIdPhotoData, 'student_college_id');
    const selfieUrl = saveBase64Image(selfieData, 'student_selfie');
    const passwordHash = hashPassword(String(password));

    const result = await db.transaction(async (tx) => {
      const [profile] = await tx
        .insert(profiles)
        .values({
          role: 'student',
          fullName: String(fullName).trim(),
          phone: cleanPhone,
          email: cleanEmail,
          passwordHash,
          avatarUrl: selfieUrl,
        })
        .returning();

      const [student] = await tx
        .insert(students)
        .values({
          profileId: profile.id,
          collegeName: verifiedCollegeName,
          collegeInputRaw: rawCollegeInput,
          collegeIdNumber: String(collegeIdNumber).trim(),
          collegeIdPhotoUrl,
          selfieUrl,
          verificationStatus: 'pending',
        })
        .returning();

      const [conv] = await tx
        .insert(chatConversations)
        .values({
          studentId: student.id,
          currentStep: 'awaiting_verification',
          stateJson: {},
          unreadCount: 1,
        })
        .returning();

      await tx.insert(chatMessages).values([
        {
          conversationId: conv.id,
          senderRole: 'assistant',
          messageType: 'text',
          content: "Welcome to UNIQRIDE! Let's create your student account. I'll guide you step by step.",
          status: 'read',
        },
        {
          conversationId: conv.id,
          senderRole: 'assistant',
          messageType: 'status_card',
          content:
            'Your registration has been submitted successfully. Your account is waiting for verification.',
          metadataJson: {
            event: 'verification_pending',
            verificationStatus: 'pending',
            collegeName: student.collegeName,
            collegeIdNumber: student.collegeIdNumber,
          },
          status: 'delivered',
        },
      ]);

      return { profile, student };
    });

    await createNotification({
      recipientRole: 'admin',
      title: 'New Student Verification Request',
      body: `${result.profile.fullName} (${result.student.collegeName}) registered and is awaiting document verification.`,
      eventType: 'student_registered',
    });
    broadcastToAdmin('admin:refresh', { reason: 'student_registered', studentId: result.student.id });

    const token = signSessionToken({
      profileId: result.profile.id,
      role: 'student',
      email: result.profile.email,
    });

    const state = await hydrateStudentState(result.student.id);
    return res.status(201).json({ token, ...state });
  } catch (error: any) {
    console.error('Student register error:', error);
    return res.status(500).json({ error: error.message || 'Registration failed.' });
  }
});

// POST /api/student/login
studentRouter.post('/login', async (req, res) => {
  try {
    const { identifier, password } = req.body || {};
    if (!identifier?.trim() || !password) {
      return res.status(400).json({ error: 'Phone/email and password are required.' });
    }
    const clean = String(identifier).trim();
    const isEmail = clean.includes('@');

    const [profile] = await db
      .select()
      .from(profiles)
      .where(
        and(
          eq(profiles.role, 'student'),
          isEmail ? eq(profiles.email, clean.toLowerCase()) : eq(profiles.phone, clean.replace(/\s+/g, ''))
        )
      )
      .limit(1);

    if (!profile || !profile.passwordHash || !verifyPassword(String(password), profile.passwordHash)) {
      return res.status(401).json({ error: 'Invalid phone/email or password.' });
    }

    const [student] = await db
      .select()
      .from(students)
      .where(eq(students.profileId, profile.id))
      .limit(1);

    if (!student) {
      return res.status(404).json({ error: 'Student profile not found.' });
    }

    await checkAndSendExpiryReminder(student.id);

    const token = signSessionToken({
      profileId: profile.id,
      role: 'student',
      email: profile.email,
    });

    const state = await hydrateStudentState(student.id);
    return res.json({ token, ...state });
  } catch (error: any) {
    console.error('Student login error:', error);
    return res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

// POST /api/student/forgot-password/request
studentRouter.post('/forgot-password/request', async (req, res) => {
  try {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isIpRateLimited(clientIp, 12, 15 * 60 * 1000)) {
      return res.status(429).json({ error: 'Too many password reset requests. Please wait 15 minutes and try again.' });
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

    const [match] = await db
      .select({
        profileId: profiles.id,
        fullName: profiles.fullName,
        email: profiles.email,
        phone: profiles.phone,
        studentId: students.id,
        collegeName: students.collegeName,
      })
      .from(profiles)
      .innerJoin(students, eq(students.profileId, profiles.id))
      .where(and(eq(profiles.role, 'student'), eq(profiles.email, cleanEmail), eq(profiles.phone, cleanPhone)))
      .limit(1);

    if (!match) {
      return res.status(404).json({
        error: 'No registered student account matches both that email address and mobile number.',
      });
    }

    const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000);
    const recentRequests = await db
      .select()
      .from(passwordResetRequests)
      .where(
        and(
          eq(passwordResetRequests.studentId, match.studentId),
          gte(passwordResetRequests.createdAt, fifteenMinAgo)
        )
      );

    if (recentRequests.length >= 5) {
      return res.status(429).json({
        error: 'Too many password reset requests for this account. Please wait 15 minutes before trying again.',
      });
    }

    const requestSecret = crypto.randomBytes(32).toString('hex');
    const clientChallengeHash = hashPassword(requestSecret);

    const created = await db.transaction(async (tx) => {
      await tx
        .update(passwordResetRequests)
        .set({ status: 'expired' })
        .where(
          and(
            eq(passwordResetRequests.studentId, match.studentId),
            inArray(passwordResetRequests.status, ['pending', 'approved'])
          )
        );

      const [row] = await tx
        .insert(passwordResetRequests)
        .values({
          studentId: match.studentId,
          profileId: match.profileId,
          submittedEmail: cleanEmail,
          submittedPhone: cleanPhone,
          status: 'pending',
          clientChallengeHash,
        })
        .returning();

      return row;
    });

    await createNotification({
      recipientRole: 'admin',
      title: 'Password Reset Request Submitted',
      body: `${match.fullName} (${match.email} · ${match.phone}) requested a password reset approval.`,
      eventType: 'password_reset_requested',
    });
    broadcastToAdmin('admin:refresh', {
      reason: 'password_reset_requested',
      requestId: created.id,
      studentId: match.studentId,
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
    const { requestId, requestSecret, email, phone } = req.body || {};
    const idNum = Number(requestId);
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = String(phone || '').replace(/\s+/g, '');
    const cleanSecret = String(requestSecret || '').trim();

    if (!idNum || !cleanSecret || !cleanEmail || !cleanPhone) {
      return res.status(400).json({ error: 'Invalid password reset status check.' });
    }

    const [row] = await db
      .select()
      .from(passwordResetRequests)
      .where(
        and(
          eq(passwordResetRequests.id, idNum),
          eq(passwordResetRequests.submittedEmail, cleanEmail),
          eq(passwordResetRequests.submittedPhone, cleanPhone)
        )
      )
      .limit(1);

    if (!row || !verifyPassword(cleanSecret, row.clientChallengeHash)) {
      return res.status(404).json({ error: 'Password reset request not found.' });
    }

    if (row.status === 'approved' && row.approvalExpiresAt && row.approvalExpiresAt <= new Date()) {
      await db
        .update(passwordResetRequests)
        .set({ status: 'expired' })
        .where(eq(passwordResetRequests.id, row.id));
      return res.json({ status: 'expired' });
    }

    return res.json({
      status: row.status,
      adminNote: row.adminNote,
      approvalExpiresAt: row.approvalExpiresAt,
    });
  } catch (error: any) {
    console.error('Forgot password status error:', error);
    return res.status(500).json({ error: 'Failed to check password reset request status.' });
  }
});

// POST /api/student/forgot-password/complete
studentRouter.post('/forgot-password/complete', async (req, res) => {
  try {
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

    const [match] = await db
      .select({ profileId: profiles.id, studentId: students.id })
      .from(profiles)
      .innerJoin(students, eq(students.profileId, profiles.id))
      .where(and(eq(profiles.role, 'student'), eq(profiles.email, cleanEmail), eq(profiles.phone, cleanPhone)))
      .limit(1);

    if (!match) {
      return res.status(404).json({ error: 'Matching registered student account not found.' });
    }

    const outcome = await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(passwordResetRequests)
        .where(
          and(
            eq(passwordResetRequests.id, idNum),
            eq(passwordResetRequests.studentId, match.studentId),
            eq(passwordResetRequests.profileId, match.profileId),
            eq(passwordResetRequests.submittedEmail, cleanEmail),
            eq(passwordResetRequests.submittedPhone, cleanPhone)
          )
        )
        .limit(1);

      if (!row || !verifyPassword(cleanSecret, row.clientChallengeHash)) {
        return { ok: false as const, status: 403, error: 'Unauthorized password reset request.' };
      }
      if (row.usedAt !== null || row.status === 'completed') {
        return { ok: false as const, status: 409, error: 'This password reset authorization has already been used.' };
      }
      if (row.status !== 'approved') {
        return {
          ok: false as const,
          status: 403,
          error:
            row.status === 'rejected'
              ? 'This password reset request was rejected by Admin.'
              : row.status === 'expired'
                ? 'This password reset request has expired. Please submit a new request.'
                : 'Admin approval is required before setting a new password.',
        };
      }
      if (!row.approvalExpiresAt || row.approvalExpiresAt <= new Date()) {
        await tx
          .update(passwordResetRequests)
          .set({ status: 'expired' })
          .where(eq(passwordResetRequests.id, row.id));
        return {
          ok: false as const,
          status: 410,
          error: 'Admin approval window has expired. Please submit a new Forgot Password request.',
        };
      }

      const newHash = hashPassword(passwordStr);
      await tx
        .update(profiles)
        .set({ passwordHash: newHash, updatedAt: new Date() })
        .where(eq(profiles.id, match.profileId));

      await tx
        .update(passwordResetRequests)
        .set({ status: 'completed', usedAt: new Date() })
        .where(eq(passwordResetRequests.id, row.id));

      return { ok: true as const };
    });

    if (!outcome.ok) {
      return res.status(outcome.status).json({ error: outcome.error });
    }

    await appendStudentChatMessage({
      studentId: match.studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: 'Your UNIQRIDE password has been updated successfully after Admin approval.',
      metadataJson: { event: 'password_reset_completed' },
    });

    broadcastToAdmin('admin:refresh', { reason: 'password_reset_completed', requestId: idNum });
    return res.json({ ok: true });
  } catch (error: any) {
    console.error('Forgot password complete error:', error);
    return res.status(500).json({ error: 'Failed to update password.' });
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

    const userMsg = await appendStudentChatMessage({
      studentId,
      senderRole: 'student',
      messageType: messageType || 'text',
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
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });
    const conv = await getOrCreateStudentConversation(studentId);
    await db.update(chatConversations).set({ unreadCount: 0 }).where(eq(chatConversations.id, conv.id));
    await db
      .update(chatMessages)
      .set({ status: 'read' })
      .where(and(eq(chatMessages.conversationId, conv.id), eq(chatMessages.senderRole, 'assistant')));
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: 'Failed to mark messages read.' });
  }
});

// POST /api/student/payments
studentRouter.post('/payments', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });

    const [student] = await db.select().from(students).where(eq(students.id, studentId)).limit(1);
    if (!student || student.verificationStatus !== 'approved') {
      return res.status(403).json({
        error: 'Your student verification must be approved by Admin before submitting a subscription payment.',
      });
    }

    const { utrNumber, screenshotData } = req.body || {};
    const cleanUtr = String(utrNumber || '').trim().toUpperCase();
    if (!cleanUtr || cleanUtr.length < 6) {
      return res.status(400).json({ error: 'Please enter a valid UTR / transaction reference number (min 6 characters).' });
    }
    if (!screenshotData) {
      return res.status(400).json({ error: 'Please upload your UPI payment screenshot.' });
    }

    const [dup] = await db.select({ id: payments.id }).from(payments).where(eq(payments.utrNumber, cleanUtr)).limit(1);
    if (dup) {
      return res.status(409).json({ error: 'This UTR number has already been submitted.' });
    }

    const settings = await getPublicSettings();
    const screenshotUrl = saveBase64Image(screenshotData, 'payment_proof');

    const [payment] = await db
      .insert(payments)
      .values({
        studentId,
        amountInr: settings.subscriptionPriceInr,
        utrNumber: cleanUtr,
        screenshotUrl,
        status: 'pending',
      })
      .returning();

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
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });

    const [student] = await db.select().from(students).where(eq(students.id, studentId)).limit(1);
    if (!student || student.verificationStatus !== 'approved') {
      return res.status(403).json({ error: 'Student account must be verified before booking rides.' });
    }

    const [activeSub] = await db
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.studentId, studentId), eq(subscriptions.status, 'active')))
      .orderBy(desc(subscriptions.expiresAt))
      .limit(1);

    if (!activeSub || !activeSub.expiresAt || activeSub.expiresAt <= new Date()) {
      return res.status(403).json({ error: 'An active 28-day UNIQRIDE subscription is required to pre-book EV bike rides.' });
    }

    const { pickupAddress, pickupLat, pickupLng, dropAddress, dropLat, dropLng, rideDate, pickupTime, vehicleType } =
      req.body || {};

    if (vehicleType && vehicleType !== 'EV_BIKE') {
      return res.status(400).json({ error: 'Only EV bikes are allowed on UNIQRIDE. No cars, autos, or petrol bikes.' });
    }

    if (
      !pickupAddress?.trim() ||
      typeof pickupLat !== 'number' ||
      typeof pickupLng !== 'number' ||
      !dropAddress?.trim() ||
      typeof dropLat !== 'number' ||
      typeof dropLng !== 'number' ||
      !rideDate ||
      !pickupTime
    ) {
      return res.status(400).json({ error: 'Pickup, destination, coordinates, ride date, and pickup time are required.' });
    }

    // Validate 7-day pre-booking window (today up to +7 days)
    const todayStr = new Date().toISOString().slice(0, 10);
    const maxDate = new Date();
    maxDate.setDate(maxDate.getDate() + 7);
    const maxDateStr = maxDate.toISOString().slice(0, 10);

    if (rideDate < todayStr || rideDate > maxDateStr) {
      return res.status(400).json({
        error: `Pre-booking is allowed only from today (${todayStr}) up to 7 days in advance (${maxDateStr}).`,
      });
    }

    const bookingCode = generateBookingCode();
    const [booking] = await db
      .insert(bookings)
      .values({
        bookingCode,
        studentId,
        vehicleType: 'EV_BIKE',
        pickupAddress: String(pickupAddress).trim(),
        pickupLat,
        pickupLng,
        dropAddress: String(dropAddress).trim(),
        dropLat,
        dropLng,
        rideDate: String(rideDate),
        pickupTime: String(pickupTime),
        status: 'pending_admin',
      })
      .returning();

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
    return res.status(500).json({ error: 'Failed to create booking.' });
  }
});

// POST /api/student/bookings/:id/cancel
studentRouter.post('/bookings/:id/cancel', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });

    const bookingId = Number(req.params.id);
    const { reason } = req.body || {};
    if (!reason?.trim()) {
      return res.status(400).json({ error: 'Please provide a cancellation reason.' });
    }

    const [booking] = await db
      .select()
      .from(bookings)
      .where(and(eq(bookings.id, bookingId), eq(bookings.studentId, studentId)))
      .limit(1);

    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    if (['completed', 'cancelled', 'rejected'].includes(booking.status)) {
      return res.status(400).json({ error: `Cannot cancel a booking that is already ${booking.status}.` });
    }

    const [existingReq] = await db
      .select()
      .from(cancellationRequests)
      .where(and(eq(cancellationRequests.bookingId, bookingId), eq(cancellationRequests.status, 'pending')))
      .limit(1);

    if (existingReq) {
      return res.status(409).json({ error: 'A cancellation request for this booking is already pending Admin review.' });
    }

    const [cancellation] = await db
      .insert(cancellationRequests)
      .values({
        bookingId,
        studentId,
        reason: String(reason).trim(),
        status: 'pending',
      })
      .returning();

    await appendStudentChatMessage({
      studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: `Cancellation request submitted for ${booking.bookingCode}. Waiting for Admin review.`,
      metadataJson: {
        event: 'cancellation_submitted',
        bookingId,
        bookingCode: booking.bookingCode,
        cancellationId: cancellation.id,
        status: 'pending',
      },
    });

    await createNotification({
      recipientRole: 'admin',
      title: `Cancellation Request (${booking.bookingCode})`,
      body: `Reason: ${cancellation.reason}`,
      eventType: 'cancellation_submitted',
    });
    broadcastToAdmin('admin:refresh', { reason: 'cancellation_submitted', cancellationId: cancellation.id });

    return res.status(201).json({ cancellation });
  } catch (error: any) {
    console.error('Cancellation request error:', error);
    return res.status(500).json({ error: 'Failed to submit cancellation request.' });
  }
});

// POST /api/student/sos
studentRouter.post('/sos', requireAuth('student'), async (req: AuthedRequest, res) => {
  try {
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: 'Student not found.' });

    const { bookingId, lat, lng, message } = req.body || {};
    const settings = await getPublicSettings();

    const [alert] = await db
      .insert(sosAlerts)
      .values({
        studentId,
        bookingId: typeof bookingId === 'number' ? bookingId : null,
        lat: typeof lat === 'number' ? lat : null,
        lng: typeof lng === 'number' ? lng : null,
        message: String(message || 'Student triggered emergency SOS alert from UNIQRIDE chat.').trim(),
        emergencyContactNotified: settings.emergencyContactPhone,
        status: 'active',
      })
      .returning();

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
    return res.status(500).json({ error: 'Failed to send SOS alert.' });
  }
});
