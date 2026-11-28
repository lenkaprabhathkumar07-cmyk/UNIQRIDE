import { NextFunction, Request, Response } from 'express';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  adminCredentials,
  appSettings,
  chatConversations,
  chatMessages,
  drivers,
  notifications,
  profiles,
  students,
  subscriptions,
} from '../db/schema.ts';
import { verifySessionToken } from '../lib/auth-utils.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import { broadcastToStudent } from './ws.ts';

export interface AuthedRequest extends Request {
  auth?: {
    profileId: number;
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

export async function getSetting(key: string): Promise<string | null> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, key)).limit(1);
  return row ? row.value : null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await db
    .insert(appSettings)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value, updatedAt: new Date() },
    });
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
  const rows = await db.select().from(appSettings);
  const map: Record<string, string> = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    if (!row.key.startsWith('admin_')) {
      map[row.key] = row.value;
    }
  }
  return {
    upiId: map.upi_id,
    upiPayeeName: map.upi_payee_name,
    upiQrImageUrl: map.upi_qr_image_url,
    subscriptionPriceInr: Number(map.subscription_price_inr) || 1250,
    subscriptionDays: Number(map.subscription_days) || 28,
    emergencyContactPhone: map.emergency_contact_phone,
    serviceAnnouncement: map.service_announcement,
  };
}

export async function getOrCreateStudentConversation(studentId: number) {
  const [existing] = await db
    .select()
    .from(chatConversations)
    .where(eq(chatConversations.studentId, studentId))
    .limit(1);
  if (existing) return existing;

  const [created] = await db
    .insert(chatConversations)
    .values({
      studentId,
      currentStep: 'dashboard',
      stateJson: {},
      unreadCount: 0,
    })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  const [refetched] = await db
    .select()
    .from(chatConversations)
    .where(eq(chatConversations.studentId, studentId))
    .limit(1);
  return refetched;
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
  const conv = await getOrCreateStudentConversation(params.studentId);
  const [inserted] = await db
    .insert(chatMessages)
    .values({
      conversationId: conv.id,
      senderRole: params.senderRole,
      messageType: params.messageType || 'text',
      content: params.content,
      metadataJson: params.metadataJson ?? null,
      status: 'delivered',
    })
    .returning();

  await db
    .update(chatConversations)
    .set({
      lastMessageAt: new Date(),
      unreadCount: params.senderRole === 'student' ? 0 : conv.unreadCount + 1,
    })
    .where(eq(chatConversations.id, conv.id));

  broadcastToStudent(params.studentId, 'chat:message', inserted);
  return inserted;
}

export async function createNotification(params: {
  recipientProfileId?: number | null;
  recipientRole: 'student' | 'driver' | 'admin';
  title: string;
  body: string;
  eventType: string;
}) {
  const [notif] = await db
    .insert(notifications)
    .values({
      recipientProfileId: params.recipientProfileId ?? null,
      recipientRole: params.recipientRole,
      title: params.title,
      body: params.body,
      eventType: params.eventType,
    })
    .returning();
  return notif;
}

export async function checkAndSendExpiryReminder(studentId: number) {
  const [activeSub] = await db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.studentId, studentId), eq(subscriptions.status, 'active')))
    .orderBy(desc(subscriptions.expiresAt))
    .limit(1);

  if (!activeSub || !activeSub.expiresAt) return;

  const now = new Date();
  if (activeSub.expiresAt <= now) {
    await db
      .update(subscriptions)
      .set({ status: 'expired' })
      .where(eq(subscriptions.id, activeSub.id));
    await appendStudentChatMessage({
      studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: 'Your 28-day EV Pass subscription has expired. Renew your ₹1,250 pass to continue pre-booking EV bike rides.',
      metadataJson: { event: 'subscription_expired', subscriptionId: activeSub.id },
    });
    return;
  }

  const msRemaining = activeSub.expiresAt.getTime() - now.getTime();
  const daysRemaining = Math.ceil(msRemaining / (1000 * 60 * 60 * 24));
  if (daysRemaining <= 3 && !activeSub.expiryReminderSent) {
    await db
      .update(subscriptions)
      .set({ expiryReminderSent: true })
      .where(eq(subscriptions.id, activeSub.id));
    await appendStudentChatMessage({
      studentId,
      senderRole: 'assistant',
      messageType: 'status_card',
      content: `Subscription expiry reminder: Your 28-day EV Pass expires in ${daysRemaining} day(s) on ${activeSub.expiresAt.toLocaleDateString('en-IN')}. Renew anytime via chat.`,
      metadataJson: {
        event: 'subscription_expiry_reminder',
        daysRemaining,
        expiresAt: activeSub.expiresAt.toISOString(),
      },
    });
  }
}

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

    // 1. Try signed session token
    const session = verifySessionToken(token);
    if (session) {
      if (requiredRole && session.role !== requiredRole) {
        return res.status(403).json({ error: 'Forbidden: Insufficient role permissions' });
      }
      let studentId: number | undefined;
      let driverId: number | undefined;
      let isOwner: boolean | undefined;

      if (session.role === 'admin') {
        const [cred] = await db
          .select()
          .from(adminCredentials)
          .where(eq(adminCredentials.profileId, session.profileId))
          .limit(1);
        if (!cred || typeof session.tokenVersion !== 'number' || session.tokenVersion !== cred.tokenVersion) {
          return res.status(401).json({ error: 'Unauthorized: Admin session has expired or been logged out.' });
        }
        isOwner = cred.isOwner;
      } else if (session.role === 'student') {
        const [st] = await db
          .select({ id: students.id })
          .from(students)
          .where(eq(students.profileId, session.profileId))
          .limit(1);
        studentId = st?.id;
      } else if (session.role === 'driver') {
        const [dr] = await db
          .select({ id: drivers.id })
          .from(drivers)
          .where(eq(drivers.profileId, session.profileId))
          .limit(1);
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

    // 2. Fallback to Firebase ID Token (Student / Driver only)
    try {
      const decoded = await adminAuth.verifyIdToken(token);
      const email = (decoded.email || '').toLowerCase();
      if (!email) {
        return res.status(401).json({ error: 'Unauthorized: Token missing email' });
      }
      const [profile] = await db
        .select()
        .from(profiles)
        .where(eq(profiles.email, email))
        .limit(1);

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
        const [st] = await db
          .select({ id: students.id })
          .from(students)
          .where(eq(students.profileId, profile.id))
          .limit(1);
        studentId = st?.id;
      } else if (profile.role === 'driver') {
        const [dr] = await db
          .select({ id: drivers.id })
          .from(drivers)
          .where(eq(drivers.profileId, profile.id))
          .limit(1);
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
