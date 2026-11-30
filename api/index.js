// src/server/app.ts
import fs3 from "fs";
import path3 from "path";
import express from "express";

// src/lib/auth-utils.ts
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

// src/lib/supabase-admin.ts
import { createClient } from "@supabase/supabase-js";
function getSupabaseConfig() {
  const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const publishableKey = (process.env.SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || "").trim();
  return { supabaseUrl, serviceRoleKey, publishableKey };
}
function isSupabaseServerConfigured() {
  const { supabaseUrl, serviceRoleKey } = getSupabaseConfig();
  return Boolean(supabaseUrl && serviceRoleKey);
}
var adminClient = null;
var cachedAdminKey = "";
function getSupabaseAdmin() {
  const { supabaseUrl, serviceRoleKey } = getSupabaseConfig();
  if (!supabaseUrl || !serviceRoleKey) {
    return null;
  }
  const cacheKey = `${supabaseUrl}::${serviceRoleKey}`;
  if (!adminClient || cachedAdminKey !== cacheKey) {
    adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    });
    cachedAdminKey = cacheKey;
  }
  return adminClient;
}
function requireSupabaseAdmin() {
  const client = getSupabaseAdmin();
  if (!client) {
    throw new Error(
      "Supabase server configuration missing. Set VITE_SUPABASE_URL (or SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY in environment variables."
    );
  }
  return client;
}
function createEphemeralAuthClient() {
  const { supabaseUrl, serviceRoleKey, publishableKey } = getSupabaseConfig();
  if (!supabaseUrl || !(publishableKey || serviceRoleKey)) {
    throw new Error(
      "Supabase Auth configuration missing. Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY."
    );
  }
  return createClient(supabaseUrl, publishableKey || serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  });
}

// src/lib/auth-utils.ts
function resolveSessionSecret() {
  const configured = (process.env.SESSION_SECRET || process.env.AUTH_SESSION_SECRET || "").trim();
  if (configured) return configured;
  const serviceRole = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (serviceRole) {
    return crypto.createHmac("sha256", "uniqride-session-subkey-v1").update(serviceRole).digest("hex");
  }
  return crypto.randomBytes(32).toString("hex");
}
var SESSION_SECRET = resolveSessionSecret();
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}
function verifyPassword(password, storedHash) {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}
function signSessionToken(payload, ttlSeconds = 60 * 60 * 24 * 7) {
  const fullPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1e3) + ttlSeconds
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString("base64url");
  const signature = crypto.createHmac("sha256", SESSION_SECRET).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}
function verifySessionToken(token) {
  try {
    const [encoded, sig] = token.split(".");
    if (!encoded || !sig) return null;
    const expectedSig = crypto.createHmac("sha256", SESSION_SECRET).update(encoded).digest("base64url");
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed || typeof parsed.profileId !== "number" || !parsed.role || parsed.exp < Math.floor(Date.now() / 1e3)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
function generateFourDigitOtp() {
  return String(crypto.randomInt(1e3, 1e4));
}
function generateBookingCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 4; i++) {
    suffix += chars[crypto.randomInt(0, chars.length)];
  }
  return `UQ-${suffix}`;
}
var UPLOAD_DIR = process.env.VERCEL ? path.resolve(os.tmpdir(), "uniqride-uploads") : path.resolve(process.cwd(), "uploads");
function ensureUploadDir() {
  try {
    if (!fs.existsSync(UPLOAD_DIR)) {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    }
    return true;
  } catch {
    return false;
  }
}
var ALLOWED_MIME_EXT = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp"
};
var STORAGE_BUCKET = "uniqride-uploads";
var bucketReady = false;
async function ensureStorageBucket() {
  if (bucketReady) return true;
  const supabaseAdmin = getSupabaseAdmin();
  if (!supabaseAdmin) return false;
  try {
    const { data: existing, error: getErr } = await supabaseAdmin.storage.getBucket(STORAGE_BUCKET);
    if (!getErr && existing) {
      bucketReady = true;
      return true;
    }
    const { error: createErr } = await supabaseAdmin.storage.createBucket(STORAGE_BUCKET, {
      public: true,
      fileSizeLimit: 8 * 1024 * 1024,
      allowedMimeTypes: ["image/jpeg", "image/jpg", "image/png", "image/webp"]
    });
    if (!createErr || /already exists/i.test(createErr.message)) {
      bucketReady = true;
      return true;
    }
  } catch {
  }
  return false;
}
async function saveBase64Image(dataUri, category) {
  const match = dataUri.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    throw new Error("Invalid image format. Only JPEG, PNG, and WebP images are allowed.");
  }
  const mime = match[1].toLowerCase();
  const ext = ALLOWED_MIME_EXT[mime];
  if (!ext) {
    throw new Error("Unsupported image MIME type.");
  }
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.byteLength === 0 || buffer.byteLength > 8 * 1024 * 1024) {
    throw new Error("Image size must be between 1 byte and 8 MB.");
  }
  const safeCategory = category.replace(/[^a-z0-9_-]/gi, "").slice(0, 24) || "doc";
  const filename = `${safeCategory}_${crypto.randomUUID()}${ext}`;
  if (isSupabaseServerConfigured()) {
    const supabaseAdmin = getSupabaseAdmin();
    if (supabaseAdmin && await ensureStorageBucket()) {
      const objectPath = `${safeCategory}/${filename}`;
      const { error: uploadErr } = await supabaseAdmin.storage.from(STORAGE_BUCKET).upload(objectPath, buffer, {
        contentType: mime === "image/jpg" ? "image/jpeg" : mime,
        cacheControl: "3600",
        upsert: false
      });
      if (!uploadErr) {
        const { data: publicData } = supabaseAdmin.storage.from(STORAGE_BUCKET).getPublicUrl(objectPath);
        if (publicData?.publicUrl) {
          return publicData.publicUrl;
        }
      }
    }
  }
  if (!process.env.VERCEL && ensureUploadDir()) {
    try {
      const resolved = path.resolve(UPLOAD_DIR, filename);
      if (!resolved.startsWith(UPLOAD_DIR + path.sep)) {
        throw new Error("Invalid upload path.");
      }
      fs.writeFileSync(resolved, buffer);
      return `/api/uploads/${filename}`;
    } catch {
    }
  }
  return dataUri;
}

// src/lib/firebase-admin.ts
import fs2 from "fs";
import path2 from "path";
import { initializeApp, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
function resolveFirebaseProjectId() {
  const envProject = (process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || process.env.VITE_FIREBASE_PROJECT_ID || "").trim();
  if (envProject) return envProject;
  try {
    const configPath = path2.resolve(process.cwd(), "firebase-applet-config.json");
    if (fs2.existsSync(configPath)) {
      const parsed = JSON.parse(fs2.readFileSync(configPath, "utf8"));
      if (parsed?.projectId) return parsed.projectId;
    }
  } catch {
  }
  return "aerobic-edge-hk4jk";
}
var cachedAuth = null;
function getFirebaseAdminAuth() {
  if (cachedAuth) return cachedAuth;
  if (!getApps().length) {
    initializeApp({
      projectId: resolveFirebaseProjectId()
    });
  }
  cachedAuth = getAuth();
  return cachedAuth;
}
var adminAuth = {
  verifyIdToken(idToken, checkRevoked) {
    return getFirebaseAdminAuth().verifyIdToken(idToken, checkRevoked);
  }
};

// src/server/ws.ts
import { WebSocket, WebSocketServer } from "ws";
var clients = /* @__PURE__ */ new Set();
function broadcastToStudent(studentId, type, payload) {
  const data = JSON.stringify({ type, payload });
  for (const client of clients) {
    if (client.role === "student" && client.studentId === studentId && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}
function broadcastToDriver(driverId, type, payload) {
  const data = JSON.stringify({ type, payload });
  for (const client of clients) {
    if (client.role === "driver" && client.driverId === driverId && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}
function broadcastToAdmin(type, payload) {
  const data = JSON.stringify({ type, payload });
  for (const client of clients) {
    if (client.role === "admin" && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}
function broadcastToAllStudents(type, payload) {
  const data = JSON.stringify({ type, payload });
  for (const client of clients) {
    if (client.role === "student" && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}

// src/server/helpers.ts
var DEFAULT_ADMIN_EMAILS = ["lenkaprabhathkumar07@gmail.com"];
function getAllowedAdminEmails() {
  const envList = (process.env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  return Array.from(/* @__PURE__ */ new Set([...DEFAULT_ADMIN_EMAILS, ...envList]));
}
function mapStudentRow(row) {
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
    createdAt: row.created_at
  };
}
function mapDriverRow(row) {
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
    createdAt: row.created_at
  };
}
function mapDriverDocumentRow(row) {
  return {
    id: row.id,
    driverId: row.driver_id,
    docType: row.doc_type,
    fileUrl: row.file_url,
    uploadedAt: row.uploaded_at
  };
}
function mapSubscriptionRow(row) {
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
    createdAt: row.created_at
  };
}
function mapPaymentRow(row) {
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
    createdAt: row.created_at
  };
}
function mapBookingRow(row) {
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
    createdAt: row.created_at
  };
}
function mapDriverLocationRow(row) {
  return {
    id: row.id,
    driverId: row.driver_id,
    bookingId: row.booking_id ?? null,
    lat: row.lat,
    lng: row.lng,
    heading: row.heading ?? null,
    accuracy: row.accuracy ?? null,
    recordedAt: row.recorded_at
  };
}
function mapSosAlertRow(row) {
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
    createdAt: row.created_at
  };
}
function mapCancellationRow(row) {
  return {
    id: row.id,
    bookingId: row.booking_id,
    studentId: row.student_id,
    reason: row.reason,
    status: row.status,
    adminNote: row.admin_note ?? null,
    reviewedBy: row.reviewed_by ?? null,
    reviewedAt: row.reviewed_at ?? null,
    createdAt: row.created_at
  };
}
function mapChatConversationRow(row) {
  return {
    id: row.id,
    studentId: row.student_id ?? null,
    guestSessionToken: row.guest_session_token ?? null,
    currentStep: row.current_step,
    stateJson: row.state_json ?? {},
    unreadCount: row.unread_count ?? 0,
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at
  };
}
function mapChatMessageRow(row) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderRole: row.sender_role,
    messageType: row.message_type,
    content: row.content,
    metadataJson: row.metadata_json ?? null,
    status: row.status,
    createdAt: row.created_at
  };
}
function mapNotificationRow(row) {
  return {
    id: row.id,
    recipientProfileId: row.recipient_profile_id ?? null,
    recipientRole: row.recipient_role,
    title: row.title,
    body: row.body,
    eventType: row.event_type,
    isRead: Boolean(row.is_read),
    createdAt: row.created_at
  };
}
function mapRideHistoryRow(row) {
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
    completedAt: row.completed_at
  };
}
async function findAuthUserIdByEmail(email) {
  const supabaseAdmin = requireSupabaseAdmin();
  const cleanEmail = email.trim().toLowerCase();
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) {
      throw new Error(error.message);
    }
    const users = data?.users || [];
    const matched = users.find((u) => (u.email || "").toLowerCase() === cleanEmail);
    if (matched) return matched.id;
    if (users.length < 200) break;
  }
  return null;
}
async function ensureSupabaseAuthUser(params) {
  const supabaseAdmin = requireSupabaseAdmin();
  const cleanEmail = params.email.trim().toLowerCase();
  if (params.existingAuthUserId) {
    const { data, error } = await supabaseAdmin.auth.admin.updateUserById(params.existingAuthUserId, {
      email: cleanEmail,
      password: params.password,
      email_confirm: true,
      user_metadata: {
        role: params.role,
        full_name: params.fullName
      }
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
      full_name: params.fullName
    }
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
        full_name: params.fullName
      }
    });
    if (updateErr) throw new Error(updateErr.message);
    if (updated?.user?.id) return updated.user.id;
  }
  throw new Error(createErr?.message || "Failed to provision Supabase Auth user.");
}
async function getSetting(key) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data, error } = await supabaseAdmin.from("app_settings").select("value").eq("key", key).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? data.value : null;
}
async function setSetting(key, value) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { error } = await supabaseAdmin.from("app_settings").upsert(
    {
      key,
      value,
      updated_at: (/* @__PURE__ */ new Date()).toISOString()
    },
    { onConflict: "key" }
  );
  if (error) throw new Error(error.message);
}
var DEFAULT_SETTINGS = {
  upi_id: "uniqride.campus@okaxis",
  upi_payee_name: "UNIQRIDE EV Mobility",
  upi_qr_image_url: "",
  subscription_price_inr: "1250",
  subscription_days: "28",
  emergency_contact_phone: "+91 112 200 9911",
  service_announcement: ""
};
async function getPublicSettings() {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data, error } = await supabaseAdmin.from("app_settings").select("key, value");
  if (error) throw new Error(error.message);
  const map = { ...DEFAULT_SETTINGS };
  for (const row of data || []) {
    if (!row.key.startsWith("admin_")) {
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
    serviceAnnouncement: map.service_announcement
  };
}
async function getOrCreateStudentConversation(studentId) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data: existing, error: fetchErr } = await supabaseAdmin.from("chat_conversations").select("*").eq("student_id", studentId).maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  if (existing) return mapChatConversationRow(existing);
  const { data: created, error: insertErr } = await supabaseAdmin.from("chat_conversations").upsert(
    {
      student_id: studentId,
      current_step: "dashboard",
      state_json: {},
      unread_count: 0
    },
    { onConflict: "student_id", ignoreDuplicates: true }
  ).select("*").maybeSingle();
  if (insertErr) throw new Error(insertErr.message);
  if (created) return mapChatConversationRow(created);
  const { data: refetched, error: refetchErr } = await supabaseAdmin.from("chat_conversations").select("*").eq("student_id", studentId).single();
  if (refetchErr) throw new Error(refetchErr.message);
  return mapChatConversationRow(refetched);
}
async function appendStudentChatMessage(params) {
  const supabaseAdmin = requireSupabaseAdmin();
  const conv = await getOrCreateStudentConversation(params.studentId);
  const { data: inserted, error: insertErr } = await supabaseAdmin.from("chat_messages").insert({
    conversation_id: conv.id,
    sender_role: params.senderRole,
    message_type: params.messageType || "text",
    content: params.content,
    metadata_json: params.metadataJson ?? null,
    status: "delivered"
  }).select("*").single();
  if (insertErr) throw new Error(insertErr.message);
  const { error: updateErr } = await supabaseAdmin.from("chat_conversations").update({
    last_message_at: (/* @__PURE__ */ new Date()).toISOString(),
    unread_count: params.senderRole === "student" ? 0 : conv.unreadCount + 1
  }).eq("id", conv.id);
  if (updateErr) throw new Error(updateErr.message);
  const mapped = mapChatMessageRow(inserted);
  broadcastToStudent(params.studentId, "chat:message", mapped);
  return mapped;
}
async function createNotification(params) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data, error } = await supabaseAdmin.from("notifications").insert({
    recipient_profile_id: params.recipientProfileId ?? null,
    recipient_role: params.recipientRole,
    title: params.title,
    body: params.body,
    event_type: params.eventType
  }).select("*").single();
  if (error) throw new Error(error.message);
  return mapNotificationRow(data);
}
async function checkAndSendExpiryReminder(studentId) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data: activeSub, error } = await supabaseAdmin.from("subscriptions").select("*").eq("student_id", studentId).eq("status", "active").order("expires_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error(error.message);
  if (!activeSub || !activeSub.expires_at) return;
  const expiresAt = new Date(activeSub.expires_at);
  const now = /* @__PURE__ */ new Date();
  if (expiresAt <= now) {
    await supabaseAdmin.from("subscriptions").update({ status: "expired" }).eq("id", activeSub.id);
    await appendStudentChatMessage({
      studentId,
      senderRole: "assistant",
      messageType: "status_card",
      content: "Your 28-day EV Pass subscription has expired. Renew your \u20B91,250 pass to continue pre-booking EV bike rides.",
      metadataJson: { event: "subscription_expired", subscriptionId: activeSub.id }
    });
    return;
  }
  const msRemaining = expiresAt.getTime() - now.getTime();
  const daysRemaining = Math.ceil(msRemaining / (1e3 * 60 * 60 * 24));
  if (daysRemaining <= 3 && !activeSub.expiry_reminder_sent) {
    await supabaseAdmin.from("subscriptions").update({ expiry_reminder_sent: true }).eq("id", activeSub.id);
    await appendStudentChatMessage({
      studentId,
      senderRole: "assistant",
      messageType: "status_card",
      content: `Subscription expiry reminder: Your 28-day EV Pass expires in ${daysRemaining} day(s) on ${expiresAt.toLocaleDateString("en-IN")}. Renew anytime via chat.`,
      metadataJson: {
        event: "subscription_expiry_reminder",
        daysRemaining,
        expiresAt: expiresAt.toISOString()
      }
    });
  }
}
function requireAuth(requiredRole) {
  return async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Unauthorized: Missing token" });
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      return res.status(401).json({ error: "Unauthorized: Empty token" });
    }
    let supabaseAdmin;
    try {
      supabaseAdmin = requireSupabaseAdmin();
    } catch (err) {
      return res.status(503).json({ error: err.message || "Supabase is not configured." });
    }
    const session = verifySessionToken(token);
    if (session) {
      if (requiredRole && session.role !== requiredRole) {
        return res.status(403).json({ error: "Forbidden: Insufficient role permissions" });
      }
      let studentId;
      let driverId;
      let isOwner;
      if (session.role === "admin") {
        const { data: cred, error: credErr } = await supabaseAdmin.from("admin_credentials").select("is_owner, token_version").eq("profile_id", session.profileId).maybeSingle();
        if (credErr || !cred || typeof session.tokenVersion !== "number" || session.tokenVersion !== cred.token_version) {
          return res.status(401).json({ error: "Unauthorized: Admin session has expired or been logged out." });
        }
        isOwner = Boolean(cred.is_owner);
      } else if (session.role === "student") {
        const { data: st } = await supabaseAdmin.from("students").select("id").eq("profile_id", session.profileId).maybeSingle();
        studentId = st?.id;
      } else if (session.role === "driver") {
        const { data: dr } = await supabaseAdmin.from("drivers").select("id").eq("profile_id", session.profileId).maybeSingle();
        driverId = dr?.id;
      }
      req.auth = {
        profileId: session.profileId,
        role: session.role,
        email: session.email,
        isOwner,
        studentId,
        driverId
      };
      return next();
    }
    if (requiredRole === "admin") {
      return res.status(401).json({ error: "Unauthorized: Valid Admin session required." });
    }
    try {
      const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
      if (!userErr && userData?.user) {
        const authUser = userData.user;
        const email = (authUser.email || "").trim().toLowerCase();
        let { data: profile } = await supabaseAdmin.from("profiles").select("id, auth_user_id, role, email").eq("auth_user_id", authUser.id).maybeSingle();
        if (!profile && email) {
          const { data: byEmail } = await supabaseAdmin.from("profiles").select("id, auth_user_id, role, email").eq("email", email).maybeSingle();
          if (byEmail) {
            profile = byEmail;
            if (!byEmail.auth_user_id && byEmail.role !== "admin") {
              await supabaseAdmin.from("profiles").update({ auth_user_id: authUser.id, uid: authUser.id, updated_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", byEmail.id);
            }
          }
        }
        if (!profile) {
          return res.status(401).json({ error: "Account not registered for this portal" });
        }
        if (profile.role === "admin") {
          return res.status(403).json({ error: "Admin sign-in requires Email, Password, and 4-digit Security PIN." });
        }
        if (requiredRole && profile.role !== requiredRole) {
          return res.status(403).json({ error: "Forbidden: Role mismatch" });
        }
        let studentId;
        let driverId;
        if (profile.role === "student") {
          const { data: st } = await supabaseAdmin.from("students").select("id").eq("profile_id", profile.id).maybeSingle();
          studentId = st?.id;
        } else if (profile.role === "driver") {
          const { data: dr } = await supabaseAdmin.from("drivers").select("id").eq("profile_id", profile.id).maybeSingle();
          driverId = dr?.id;
        }
        req.auth = {
          profileId: profile.id,
          authUserId: authUser.id,
          role: profile.role,
          email: profile.email,
          studentId,
          driverId
        };
        return next();
      }
    } catch {
    }
    try {
      const decoded = await adminAuth.verifyIdToken(token);
      const email = (decoded.email || "").toLowerCase();
      if (!email) {
        return res.status(401).json({ error: "Unauthorized: Token missing email" });
      }
      const { data: profile } = await supabaseAdmin.from("profiles").select("id, role, email").eq("email", email).maybeSingle();
      if (!profile) {
        return res.status(401).json({ error: "Account not registered for this portal" });
      }
      if (profile.role === "admin") {
        return res.status(403).json({ error: "Admin sign-in requires Email, Password, and 4-digit Security PIN." });
      }
      if (requiredRole && profile.role !== requiredRole) {
        return res.status(403).json({ error: "Forbidden: Role mismatch" });
      }
      let studentId;
      let driverId;
      if (profile.role === "student") {
        const { data: st } = await supabaseAdmin.from("students").select("id").eq("profile_id", profile.id).maybeSingle();
        studentId = st?.id;
      } else if (profile.role === "driver") {
        const { data: dr } = await supabaseAdmin.from("drivers").select("id").eq("profile_id", profile.id).maybeSingle();
        driverId = dr?.id;
      }
      req.auth = {
        profileId: profile.id,
        role: profile.role,
        email: profile.email,
        studentId,
        driverId
      };
      return next();
    } catch {
      return res.status(401).json({ error: "Unauthorized: Invalid or expired token" });
    }
  };
}

// src/server/routes-admin.ts
import crypto2 from "crypto";
import { Router } from "express";
var adminRouter = Router();
var ADMIN_MAX_FAILED_ATTEMPTS = 5;
var ADMIN_LOCKOUT_MS = 15 * 60 * 1e3;
var ADMIN_SESSION_TTL_SECONDS = 60 * 60 * 4;
var ipAdminFailures = /* @__PURE__ */ new Map();
function isAdminIpRateLimited(ip, maxAttempts = 15, windowMs = 15 * 60 * 1e3) {
  const now = Date.now();
  const recent = (ipAdminFailures.get(ip) || []).filter((ts) => now - ts < windowMs);
  ipAdminFailures.set(ip, recent);
  return recent.length >= maxAttempts;
}
function recordAdminIpFailure(ip, windowMs = 15 * 60 * 1e3) {
  const now = Date.now();
  const recent = (ipAdminFailures.get(ip) || []).filter((ts) => now - ts < windowMs);
  recent.push(now);
  ipAdminFailures.set(ip, recent);
}
function clearAdminIpFailures(ip) {
  ipAdminFailures.delete(ip);
}
function getEnvAdminSecrets() {
  const password = process.env.ADMIN_PASSWORD || "";
  const pin = (process.env.ADMIN_SECURITY_PIN || "").trim();
  if (password.length > 0 && /^\d{4}$/.test(pin)) {
    return { password, pin };
  }
  return null;
}
function timingSafeStringMatch(a, b) {
  const aHash = crypto2.createHash("sha256").update(a).digest();
  const bHash = crypto2.createHash("sha256").update(b).digest();
  return crypto2.timingSafeEqual(aHash, bHash);
}
adminRouter.get("/auth-status", async (_req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const envSecrets = getEnvAdminSecrets();
    const { data: existingCreds, error } = await supabaseAdmin.from("admin_credentials").select("id").limit(1);
    if (error) throw new Error(error.message);
    const hasConfiguredAdmin = Boolean(envSecrets) || existingCreds && existingCreds.length > 0;
    return res.json({
      needsOwnerSetup: !hasConfiguredAdmin,
      hasEnvCredentials: Boolean(envSecrets)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Failed to check admin auth status." });
  }
});
adminRouter.post("/owner-setup", async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || "unknown";
    if (isAdminIpRateLimited(clientIp, 10)) {
      return res.status(429).json({ error: "Too many setup attempts. Please wait 15 minutes and try again." });
    }
    if (getEnvAdminSecrets()) {
      return res.status(403).json({
        error: "Admin credentials are configured via server secrets. Public Admin signup is disabled."
      });
    }
    const { email, password, pin, fullName } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    const passwordStr = typeof password === "string" ? password : "";
    const pinStr = typeof pin === "string" ? pin.trim() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "Please enter a valid system owner email address." });
    }
    const allowedOwners = getAllowedAdminEmails();
    if (!allowedOwners.includes(cleanEmail)) {
      recordAdminIpFailure(clientIp);
      return res.status(403).json({
        error: "Only the authorized system owner can initialize Admin access. Public Admin signup is not allowed."
      });
    }
    if (passwordStr.length < 8) {
      return res.status(400).json({ error: "Admin password must be at least 8 characters long." });
    }
    if (!/^\d{4}$/.test(pinStr)) {
      return res.status(400).json({ error: "Security PIN must be exactly 4 numeric digits." });
    }
    const { data: existingCreds, error: credCheckErr } = await supabaseAdmin.from("admin_credentials").select("id").limit(1);
    if (credCheckErr) throw new Error(credCheckErr.message);
    if (existingCreds && existingCreds.length > 0) {
      return res.status(403).json({ error: "Admin account is already initialized. Public signup is disabled." });
    }
    const { data: existingProfile, error: profCheckErr } = await supabaseAdmin.from("profiles").select("id, auth_user_id, role").eq("email", cleanEmail).maybeSingle();
    if (profCheckErr) throw new Error(profCheckErr.message);
    if (existingProfile && existingProfile.role !== "admin") {
      return res.status(409).json({ error: "This email is already registered under a non-admin role." });
    }
    const displayName = String(fullName || "UNIQRIDE System Owner").trim() || "UNIQRIDE System Owner";
    const authUserId = await ensureSupabaseAuthUser({
      existingAuthUserId: existingProfile?.auth_user_id,
      email: cleanEmail,
      password: passwordStr,
      fullName: displayName,
      role: "admin"
    });
    const { data: provisionRes, error: provErr } = await supabaseAdmin.rpc("provision_admin_account", {
      p_auth_user_id: authUserId,
      p_full_name: displayName,
      p_email: cleanEmail,
      p_phone: null,
      p_pin: pinStr,
      p_is_owner: true,
      p_created_by_profile_id: null
    });
    if (provErr) throw new Error(provErr.message);
    const profileId = Number(provisionRes?.profile_id);
    await supabaseAdmin.from("profiles").update({ password_hash: hashPassword(passwordStr), updated_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", profileId);
    const { data: cred } = await supabaseAdmin.from("admin_credentials").select("is_owner, token_version").eq("profile_id", profileId).single();
    clearAdminIpFailures(clientIp);
    const token = signSessionToken(
      {
        profileId,
        role: "admin",
        email: cleanEmail,
        tokenVersion: cred?.token_version ?? 1
      },
      ADMIN_SESSION_TTL_SECONDS
    );
    return res.status(201).json({
      token,
      admin: {
        email: cleanEmail,
        fullName: displayName,
        isOwner: Boolean(cred?.is_owner ?? true)
      }
    });
  } catch (error) {
    console.error("Owner setup error:", error);
    return res.status(500).json({ error: error.message || "Failed to initialize Admin account." });
  }
});
adminRouter.post("/login", async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || "unknown";
    if (isAdminIpRateLimited(clientIp)) {
      return res.status(429).json({
        error: "Too many failed Admin login attempts. Please wait 15 minutes before trying again."
      });
    }
    const { email, password, pin } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    const passwordStr = typeof password === "string" ? password : "";
    const pinStr = typeof pin === "string" ? pin.trim() : "";
    if (!cleanEmail || !passwordStr || !/^\d{4}$/.test(pinStr)) {
      recordAdminIpFailure(clientIp);
      return res.status(400).json({
        error: "Admin Email, Password, and a 4-digit numeric Security PIN are required."
      });
    }
    const envSecrets = getEnvAdminSecrets();
    const allowedOwners = getAllowedAdminEmails();
    let { data: profile, error: profErr } = await supabaseAdmin.from("profiles").select("*").eq("role", "admin").eq("email", cleanEmail).maybeSingle();
    if (profErr) throw new Error(profErr.message);
    let cred = null;
    if (profile) {
      const { data: credRow, error: credErr } = await supabaseAdmin.from("admin_credentials").select("*").eq("profile_id", profile.id).maybeSingle();
      if (credErr) throw new Error(credErr.message);
      cred = credRow;
    }
    if ((!profile || !cred) && envSecrets && allowedOwners.includes(cleanEmail)) {
      const { data: anyProf } = await supabaseAdmin.from("profiles").select("id, role, auth_user_id").eq("email", cleanEmail).maybeSingle();
      if (!anyProf || anyProf.role === "admin") {
        const authUserId = await ensureSupabaseAuthUser({
          existingAuthUserId: anyProf?.auth_user_id,
          email: cleanEmail,
          password: envSecrets.password,
          fullName: "UNIQRIDE System Owner",
          role: "admin"
        });
        const { data: existingOwner } = await supabaseAdmin.from("admin_credentials").select("profile_id").eq("is_owner", true).limit(1).maybeSingle();
        const { data: provRes, error: provErr } = await supabaseAdmin.rpc("provision_admin_account", {
          p_auth_user_id: authUserId,
          p_full_name: "UNIQRIDE System Owner",
          p_email: cleanEmail,
          p_phone: null,
          p_pin: envSecrets.pin,
          p_is_owner: !existingOwner,
          p_created_by_profile_id: existingOwner?.profile_id ?? null
        });
        if (!provErr && provRes?.profile_id) {
          await supabaseAdmin.from("profiles").update({
            password_hash: hashPassword(envSecrets.password),
            updated_at: (/* @__PURE__ */ new Date()).toISOString()
          }).eq("id", provRes.profile_id);
          const { data: p2 } = await supabaseAdmin.from("profiles").select("*").eq("id", provRes.profile_id).single();
          const { data: c2 } = await supabaseAdmin.from("admin_credentials").select("*").eq("profile_id", provRes.profile_id).single();
          profile = p2;
          cred = c2;
        }
      }
    }
    if (!profile || !cred) {
      recordAdminIpFailure(clientIp);
      return res.status(401).json({ error: "Invalid Admin email, password, or security PIN." });
    }
    if (cred.locked_until && new Date(cred.locked_until) > /* @__PURE__ */ new Date()) {
      const minutesLeft = Math.max(
        1,
        Math.ceil((new Date(cred.locked_until).getTime() - Date.now()) / 6e4)
      );
      return res.status(429).json({
        error: `Admin login is temporarily locked after repeated failed attempts. Try again in ${minutesLeft} minute(s).`,
        lockedUntil: cred.locked_until
      });
    }
    const useEnvMatch = Boolean(envSecrets && allowedOwners.includes(cleanEmail));
    let passwordValid = false;
    if (useEnvMatch) {
      passwordValid = timingSafeStringMatch(passwordStr, envSecrets.password);
    } else {
      const authClient = createEphemeralAuthClient();
      const { data: signInData, error: signInErr } = await authClient.auth.signInWithPassword({
        email: cleanEmail,
        password: passwordStr
      });
      if (!signInErr && signInData?.session) {
        passwordValid = true;
      } else if (profile.password_hash && verifyPassword(passwordStr, profile.password_hash)) {
        passwordValid = true;
      }
    }
    let pinValid = false;
    if (useEnvMatch) {
      pinValid = timingSafeStringMatch(pinStr, envSecrets.pin);
    } else {
      const { data: rpcPinValid, error: pinRpcErr } = await supabaseAdmin.rpc("verify_admin_pin", {
        p_profile_id: profile.id,
        p_pin: pinStr
      });
      if (!pinRpcErr && rpcPinValid === true) {
        pinValid = true;
      } else if (typeof cred.pin_hash === "string" && !cred.pin_hash.startsWith("$2")) {
        pinValid = verifyPassword(pinStr, cred.pin_hash);
      }
    }
    if (!passwordValid || !pinValid) {
      recordAdminIpFailure(clientIp);
      const expiredLock = cred.locked_until && new Date(cred.locked_until) <= /* @__PURE__ */ new Date();
      const nextAttempts = expiredLock ? 1 : (cred.failed_attempts || 0) + 1;
      const shouldLock = nextAttempts >= ADMIN_MAX_FAILED_ATTEMPTS;
      const lockUntil = shouldLock ? new Date(Date.now() + ADMIN_LOCKOUT_MS).toISOString() : null;
      await supabaseAdmin.from("admin_credentials").update({
        failed_attempts: nextAttempts,
        locked_until: lockUntil,
        updated_at: (/* @__PURE__ */ new Date()).toISOString()
      }).eq("id", cred.id);
      if (shouldLock) {
        return res.status(429).json({
          error: "Too many failed Admin login attempts. This account is temporarily locked for 15 minutes.",
          lockedUntil: lockUntil
        });
      }
      const remaining = ADMIN_MAX_FAILED_ATTEMPTS - nextAttempts;
      return res.status(401).json({
        error: `Invalid Admin email, password, or security PIN. ${remaining} attempt(s) remaining before temporary lockout.`
      });
    }
    try {
      const syncedAuthId = await ensureSupabaseAuthUser({
        existingAuthUserId: profile.auth_user_id,
        email: cleanEmail,
        password: passwordStr,
        fullName: profile.full_name,
        role: "admin"
      });
      if (profile.auth_user_id !== syncedAuthId) {
        await supabaseAdmin.from("profiles").update({
          auth_user_id: syncedAuthId,
          uid: syncedAuthId,
          updated_at: (/* @__PURE__ */ new Date()).toISOString()
        }).eq("id", profile.id);
      }
    } catch {
    }
    clearAdminIpFailures(clientIp);
    await supabaseAdmin.from("admin_credentials").update({
      failed_attempts: 0,
      locked_until: null,
      updated_at: (/* @__PURE__ */ new Date()).toISOString()
    }).eq("id", cred.id);
    const token = signSessionToken(
      {
        profileId: profile.id,
        role: "admin",
        email: profile.email,
        tokenVersion: cred.token_version
      },
      ADMIN_SESSION_TTL_SECONDS
    );
    return res.json({
      token,
      admin: {
        email: profile.email,
        fullName: profile.full_name,
        isOwner: Boolean(cred.is_owner)
      }
    });
  } catch (error) {
    console.error("Admin login error:", error);
    return res.status(500).json({ error: error.message || "Admin login failed." });
  }
});
adminRouter.post("/logout", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    if (req.auth?.profileId) {
      const { data: cred } = await supabaseAdmin.from("admin_credentials").select("token_version").eq("profile_id", req.auth.profileId).maybeSingle();
      if (cred) {
        await supabaseAdmin.from("admin_credentials").update({
          token_version: (cred.token_version || 1) + 1,
          updated_at: (/* @__PURE__ */ new Date()).toISOString()
        }).eq("profile_id", req.auth.profileId);
      }
    }
    return res.json({ ok: true });
  } catch (error) {
    console.error("Admin logout error:", error);
    return res.status(500).json({ error: "Failed to sign out cleanly." });
  }
});
adminRouter.post("/owner/create-admin", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const allowedOwners = getAllowedAdminEmails();
    if (!req.auth?.isOwner || !allowedOwners.includes(req.auth.email.toLowerCase())) {
      return res.status(403).json({ error: "Only the authorized system owner can create Admin accounts." });
    }
    const { fullName, email, password, pin } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanName = String(fullName || "").trim();
    const passwordStr = typeof password === "string" ? password : "";
    const pinStr = typeof pin === "string" ? pin.trim() : "";
    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({ error: "Admin full name is required." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "Please enter a valid Admin email address." });
    }
    if (passwordStr.length < 8) {
      return res.status(400).json({ error: "Admin password must be at least 8 characters long." });
    }
    if (!/^\d{4}$/.test(pinStr)) {
      return res.status(400).json({ error: "Security PIN must be exactly 4 numeric digits." });
    }
    const { data: existing, error: exErr } = await supabaseAdmin.from("profiles").select("id").eq("email", cleanEmail).maybeSingle();
    if (exErr) throw new Error(exErr.message);
    if (existing) {
      return res.status(409).json({ error: "An account with this email already exists." });
    }
    const authUserId = await ensureSupabaseAuthUser({
      email: cleanEmail,
      password: passwordStr,
      fullName: cleanName,
      role: "admin"
    });
    const { data: provRes, error: provErr } = await supabaseAdmin.rpc("provision_admin_account", {
      p_auth_user_id: authUserId,
      p_full_name: cleanName,
      p_email: cleanEmail,
      p_phone: null,
      p_pin: pinStr,
      p_is_owner: false,
      p_created_by_profile_id: req.auth.profileId
    });
    if (provErr) throw new Error(provErr.message);
    if (provRes?.profile_id) {
      await supabaseAdmin.from("profiles").update({ password_hash: hashPassword(passwordStr), updated_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", provRes.profile_id);
    }
    return res.status(201).json({
      ok: true,
      admin: {
        email: cleanEmail,
        fullName: cleanName,
        isOwner: false
      }
    });
  } catch (error) {
    console.error("Create admin error:", error);
    return res.status(500).json({ error: error.message || "Failed to create Admin account." });
  }
});
adminRouter.post("/owner/reset-pin", async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || "unknown";
    if (isAdminIpRateLimited(clientIp, 10)) {
      return res.status(429).json({ error: "Too many PIN reset attempts. Please wait 15 minutes." });
    }
    const allowedOwners = getAllowedAdminEmails();
    let verifiedOwnerEmail = null;
    let verifiedOwnerProfileId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length).trim();
      const session = verifySessionToken(token);
      if (session && session.role === "admin") {
        const { data: cred } = await supabaseAdmin.from("admin_credentials").select("is_owner, token_version").eq("profile_id", session.profileId).maybeSingle();
        if (cred && cred.is_owner && typeof session.tokenVersion === "number" && session.tokenVersion === cred.token_version && allowedOwners.includes(session.email.toLowerCase())) {
          verifiedOwnerEmail = session.email.toLowerCase();
          verifiedOwnerProfileId = session.profileId;
        }
      }
    }
    const { idToken, targetEmail, newPin, newPassword } = req.body || {};
    if (!verifiedOwnerEmail && typeof idToken === "string" && idToken.trim()) {
      try {
        const decoded = await adminAuth.verifyIdToken(idToken);
        const googleEmail = (decoded.email || "").toLowerCase();
        if (googleEmail && allowedOwners.includes(googleEmail)) {
          verifiedOwnerEmail = googleEmail;
          const { data: ownerProf } = await supabaseAdmin.from("profiles").select("id").eq("role", "admin").eq("email", googleEmail).maybeSingle();
          verifiedOwnerProfileId = ownerProf?.id ?? null;
        }
      } catch {
        recordAdminIpFailure(clientIp);
        return res.status(401).json({ error: "Invalid system owner Google verification token." });
      }
    }
    if (!verifiedOwnerEmail) {
      recordAdminIpFailure(clientIp);
      return res.status(403).json({
        error: "Only the authorized system owner can reset the Admin Security PIN."
      });
    }
    if (getEnvAdminSecrets()) {
      return res.status(400).json({
        error: "Admin credentials are managed via server environment variables. Update ADMIN_SECURITY_PIN in Settings -> Secrets."
      });
    }
    const cleanTargetEmail = String(targetEmail || verifiedOwnerEmail).trim().toLowerCase();
    const pinStr = typeof newPin === "string" ? newPin.trim() : "";
    const passwordStr = typeof newPassword === "string" ? newPassword : "";
    if (!/^\d{4}$/.test(pinStr)) {
      return res.status(400).json({ error: "New Security PIN must be exactly 4 numeric digits." });
    }
    if (passwordStr && passwordStr.length < 8) {
      return res.status(400).json({ error: "New Admin password must be at least 8 characters long." });
    }
    const { data: targetProfile, error: targetErr } = await supabaseAdmin.from("profiles").select("*").eq("role", "admin").eq("email", cleanTargetEmail).maybeSingle();
    if (targetErr) throw new Error(targetErr.message);
    if (!targetProfile) {
      return res.status(404).json({ error: "Target Admin account not found." });
    }
    const { data: targetCred } = await supabaseAdmin.from("admin_credentials").select("*").eq("profile_id", targetProfile.id).maybeSingle();
    let targetAuthUserId = targetProfile.auth_user_id || null;
    if (passwordStr) {
      targetAuthUserId = await ensureSupabaseAuthUser({
        existingAuthUserId: targetAuthUserId,
        email: cleanTargetEmail,
        password: passwordStr,
        fullName: targetProfile.full_name,
        role: "admin"
      });
      await supabaseAdmin.from("profiles").update({
        auth_user_id: targetAuthUserId,
        uid: targetAuthUserId,
        password_hash: hashPassword(passwordStr),
        updated_at: (/* @__PURE__ */ new Date()).toISOString()
      }).eq("id", targetProfile.id);
    } else if (!targetAuthUserId) {
      targetAuthUserId = await findAuthUserIdByEmail(cleanTargetEmail);
    }
    if (targetAuthUserId && verifiedOwnerProfileId) {
      const { error: provErr } = await supabaseAdmin.rpc("provision_admin_account", {
        p_auth_user_id: targetAuthUserId,
        p_full_name: targetProfile.full_name,
        p_email: cleanTargetEmail,
        p_phone: targetProfile.phone || null,
        p_pin: pinStr,
        p_is_owner: Boolean(targetCred?.is_owner),
        p_created_by_profile_id: verifiedOwnerProfileId
      });
      if (provErr) throw new Error(provErr.message);
    } else {
      const { error: resetPinErr } = await supabaseAdmin.rpc("admin_reset_pin_hash", {
        p_profile_id: targetProfile.id,
        p_pin: pinStr
      });
      if (resetPinErr) throw new Error(resetPinErr.message);
    }
    clearAdminIpFailures(clientIp);
    return res.json({ ok: true, email: cleanTargetEmail });
  } catch (error) {
    console.error("Owner reset PIN error:", error);
    return res.status(500).json({ error: error.message || "Failed to reset Admin Security PIN." });
  }
});
adminRouter.get("/session", requireAuth("admin"), (req, res) => {
  return res.json({
    ok: true,
    admin: {
      email: req.auth.email,
      isOwner: Boolean(req.auth.isOwner)
    }
  });
});
adminRouter.get("/dashboard", requireAuth("admin"), async (_req, res) => {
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
      settings
    ] = await Promise.all([
      supabaseAdmin.from("profiles").select("id, full_name, phone, email"),
      supabaseAdmin.from("students").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("drivers").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("driver_documents").select("*"),
      supabaseAdmin.from("subscriptions").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("payments").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("bookings").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("cancellation_requests").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("sos_alerts").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("password_reset_requests").select("*").order("created_at", { ascending: false }),
      supabaseAdmin.from("notifications").select("*").eq("recipient_role", "admin").order("created_at", { ascending: false }).limit(30),
      getPublicSettings()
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
      notifRes
    ]) {
      if (r.error) throw new Error(r.error.message);
    }
    const profileMap = /* @__PURE__ */ new Map();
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
    const now = /* @__PURE__ */ new Date();
    const studentsEnriched = (studentRes.data || []).map((row) => {
      const st = mapStudentRow(row);
      const prof = profileMap.get(st.profileId);
      const activeSub = allSubs.find(
        (s) => s.studentId === st.id && s.status === "active" && s.expiresAt && new Date(s.expiresAt) > now
      ) || null;
      return {
        ...st,
        fullName: prof?.full_name || "Student",
        phone: prof?.phone || "",
        email: prof?.email || "",
        activeSubscription: activeSub
      };
    });
    const driversEnriched = (driverRes.data || []).map((row) => {
      const dr = mapDriverRow(row);
      const prof = profileMap.get(dr.profileId);
      return {
        ...dr,
        fullName: prof?.full_name || "Driver",
        phone: prof?.phone || "",
        email: prof?.email || "",
        documents: allDriverDocs.filter((d) => d.driverId === dr.id)
      };
    });
    const studentMap = {};
    for (const s of studentsEnriched) studentMap[s.id] = s;
    const driverMap = {};
    for (const d of driversEnriched) driverMap[d.id] = d;
    const paymentsEnriched = allPayments.map((p) => ({
      ...p,
      studentName: studentMap[p.studentId]?.fullName || "Student",
      studentPhone: studentMap[p.studentId]?.phone || ""
    }));
    const bookingsEnriched = allBookings.map((b) => ({
      ...b,
      studentName: studentMap[b.studentId]?.fullName || "Student",
      studentPhone: studentMap[b.studentId]?.phone || "",
      driverName: b.driverId ? driverMap[b.driverId]?.fullName || "Driver" : null,
      driverReg: b.driverId ? driverMap[b.driverId]?.vehicleRegNumber || "" : null
    }));
    const cancellationsEnriched = allCancellations.map((c) => {
      const bk = allBookings.find((b) => b.id === c.bookingId);
      return {
        ...c,
        bookingCode: bk?.bookingCode || `#${c.bookingId}`,
        studentName: studentMap[c.studentId]?.fullName || "Student",
        rideDate: bk?.rideDate || "",
        pickupTime: bk?.pickupTime || ""
      };
    });
    const sosEnriched = allSos.map((s) => ({
      ...s,
      studentName: studentMap[s.studentId]?.fullName || "Student",
      studentPhone: studentMap[s.studentId]?.phone || ""
    }));
    const passwordResetsEnriched = (resetRes.data || []).map((r) => {
      const effectiveStatus = r.status === "approved" && r.approval_expires_at && new Date(r.approval_expires_at) <= now ? "expired" : r.status;
      const st = studentMap[r.student_id];
      return {
        id: r.id,
        studentId: r.student_id,
        studentName: st?.fullName || "Student",
        registeredEmail: st?.email || r.submitted_email,
        registeredPhone: st?.phone || r.submitted_phone,
        submittedEmail: r.submitted_email,
        submittedPhone: r.submitted_phone,
        collegeName: st?.collegeName || "",
        collegeIdNumber: st?.collegeIdNumber || "",
        verificationStatus: st?.verificationStatus || "pending",
        status: effectiveStatus,
        adminNote: r.admin_note ?? null,
        reviewedAt: r.reviewed_at ?? null,
        approvalExpiresAt: r.approval_expires_at ?? null,
        usedAt: r.used_at ?? null,
        createdAt: r.created_at
      };
    });
    const stats = {
      pendingStudents: studentsEnriched.filter((s) => s.verificationStatus === "pending").length,
      totalStudents: studentsEnriched.length,
      pendingPayments: paymentsEnriched.filter((p) => p.status === "pending").length,
      activeSubscriptions: studentsEnriched.filter((s) => Boolean(s.activeSubscription)).length,
      pendingBookings: bookingsEnriched.filter(
        (b) => ["pending_admin", "driver_rejected"].includes(b.status)
      ).length,
      activeRides: bookingsEnriched.filter((b) => b.status === "ride_started").length,
      pendingDrivers: driversEnriched.filter((d) => d.approvalStatus === "pending").length,
      onlineDrivers: driversEnriched.filter((d) => d.approvalStatus === "approved" && d.isOnline).length,
      activeSos: sosEnriched.filter((s) => s.status !== "resolved").length,
      pendingCancellations: cancellationsEnriched.filter((c) => c.status === "pending").length,
      pendingPasswordResets: passwordResetsEnriched.filter((r) => r.status === "pending").length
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
      settings
    });
  } catch (error) {
    console.error("Admin dashboard error:", error);
    return res.status(500).json({ error: error.message || "Failed to load admin dashboard." });
  }
});
adminRouter.post("/students/:id/verify", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = Number(req.params.id);
    if (!Number.isInteger(studentId) || studentId <= 0) {
      return res.status(400).json({ error: "Invalid student ID." });
    }
    const { status, reason } = req.body || {};
    if (status !== "approved" && status !== "rejected") {
      return res.status(400).json({ error: "Status must be approved or rejected." });
    }
    const { data: updatedRow, error } = await supabaseAdmin.from("students").update({
      verification_status: status,
      rejection_reason: status === "rejected" ? String(reason || "Document mismatch").trim() : null,
      verified_by: req.auth.profileId,
      verified_at: (/* @__PURE__ */ new Date()).toISOString()
    }).eq("id", studentId).select("*").maybeSingle();
    if (error) throw new Error(error.message);
    if (!updatedRow) return res.status(404).json({ error: "Student not found." });
    const updated = mapStudentRow(updatedRow);
    const settings = await getPublicSettings();
    if (status === "approved") {
      await appendStudentChatMessage({
        studentId,
        senderRole: "assistant",
        messageType: "status_card",
        content: "Verification approved! Your student profile is now verified. Activate your UNIQRIDE 28-Day EV Pass (\u20B91,250 for 28 days) to start pre-booking EV bike rides.",
        metadataJson: {
          event: "verification_approved",
          verificationStatus: "approved",
          subscriptionPriceInr: settings.subscriptionPriceInr,
          subscriptionDays: settings.subscriptionDays
        }
      });
    } else {
      await appendStudentChatMessage({
        studentId,
        senderRole: "assistant",
        messageType: "status_card",
        content: `Verification rejected: ${updated.rejectionReason}. Please contact UNIQRIDE support or re-register with clear documents.`,
        metadataJson: {
          event: "verification_rejected",
          verificationStatus: "rejected",
          reason: updated.rejectionReason
        }
      });
    }
    broadcastToStudent(studentId, "student:refresh", { reason: `verification_${status}` });
    return res.json({ student: updated });
  } catch (error) {
    console.error("Student verify error:", error);
    return res.status(500).json({ error: error.message || "Failed to update student verification." });
  }
});
adminRouter.post("/payments/:id/verify", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    if (!req.auth || req.auth.role !== "admin" || !Number.isInteger(req.auth.profileId) || req.auth.profileId <= 0) {
      return res.status(403).json({ error: "Admin authorization required." });
    }
    const paymentId = Number(req.params.id);
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      return res.status(400).json({ error: "Invalid payment ID." });
    }
    const { status, note } = req.body || {};
    if (status !== "approved" && status !== "rejected") {
      return res.status(400).json({ error: "Status must be approved or rejected." });
    }
    const { data: rpcOutcome, error: rpcErr } = await supabaseAdmin.rpc("admin_verify_payment", {
      p_payment_id: paymentId,
      p_decision: status,
      p_admin_note: note ? String(note).trim() : null,
      p_admin_profile_id: req.auth.profileId
    });
    if (rpcErr) throw new Error(rpcErr.message);
    const { data: updatedPaymentRow, error: payFetchErr } = await supabaseAdmin.from("payments").select("*").eq("id", paymentId).single();
    if (payFetchErr || !updatedPaymentRow) {
      throw new Error(payFetchErr?.message || "Failed to load verified payment.");
    }
    let createdSubRow = null;
    const subId = rpcOutcome?.subscription_id ?? updatedPaymentRow.subscription_id;
    if (status === "approved" && subId) {
      const { data: subRow, error: subErr } = await supabaseAdmin.from("subscriptions").select("*").eq("id", subId).maybeSingle();
      if (subErr) throw new Error(subErr.message);
      createdSubRow = subRow;
    }
    const outcome = {
      payment: mapPaymentRow(updatedPaymentRow),
      subscription: createdSubRow ? mapSubscriptionRow(createdSubRow) : null
    };
    if (status === "approved" && outcome.subscription) {
      const expDate = new Date(outcome.subscription.expiresAt);
      await appendStudentChatMessage({
        studentId: outcome.payment.studentId,
        senderRole: "assistant",
        messageType: "status_card",
        content: `Payment verified (UTR: ${outcome.payment.utrNumber})! Subscription activated: Your 28-day EV Pass is active until ${expDate.toLocaleDateString("en-IN")}. You can now pre-book EV bike rides.`,
        metadataJson: {
          event: "subscription_activated",
          paymentId: outcome.payment.id,
          subscriptionId: outcome.subscription.id,
          expiresAt: expDate.toISOString()
        }
      });
    } else {
      await appendStudentChatMessage({
        studentId: outcome.payment.studentId,
        senderRole: "assistant",
        messageType: "status_card",
        content: `Payment verification rejected (UTR: ${outcome.payment.utrNumber}). Reason: ${outcome.payment.adminNote}. Please submit a valid payment proof.`,
        metadataJson: {
          event: "payment_rejected",
          paymentId: outcome.payment.id,
          reason: outcome.payment.adminNote
        }
      });
    }
    broadcastToStudent(outcome.payment.studentId, "student:refresh", { reason: `payment_${status}` });
    return res.json(outcome);
  } catch (error) {
    console.error("Payment verify error:", error);
    return res.status(400).json({ error: error.message || "Payment verification failed." });
  }
});
adminRouter.post("/drivers/:id/approve", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = Number(req.params.id);
    if (!Number.isInteger(driverId) || driverId <= 0) {
      return res.status(400).json({ error: "Invalid driver ID." });
    }
    const { status, reason } = req.body || {};
    if (status !== "approved" && status !== "rejected") {
      return res.status(400).json({ error: "Status must be approved or rejected." });
    }
    const updatePayload = {
      approval_status: status,
      rejection_reason: status === "rejected" ? String(reason || "Document check failed").trim() : null,
      approved_by: req.auth.profileId,
      approved_at: (/* @__PURE__ */ new Date()).toISOString()
    };
    if (status === "rejected") {
      updatePayload.is_online = false;
    }
    const { data: updatedRow, error } = await supabaseAdmin.from("drivers").update(updatePayload).eq("id", driverId).select("*").maybeSingle();
    if (error) throw new Error(error.message);
    if (!updatedRow) return res.status(404).json({ error: "Driver not found." });
    broadcastToDriver(driverId, "driver:refresh", { reason: `approval_${status}` });
    return res.json({ driver: mapDriverRow(updatedRow) });
  } catch {
    return res.status(500).json({ error: "Failed to update driver approval." });
  }
});
adminRouter.post("/bookings/:id/assign", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: "Invalid booking ID." });
    }
    const { driverId, reject, reason } = req.body || {};
    const { data: bookingRow, error: bookErr } = await supabaseAdmin.from("bookings").select("*").eq("id", bookingId).maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) {
      return res.status(404).json({ error: "Booking not found." });
    }
    if (reject) {
      if (["completed", "cancelled", "ride_started"].includes(bookingRow.status)) {
        return res.status(400).json({ error: `Cannot reject a booking that is already ${bookingRow.status}.` });
      }
      const { data: rejectedRow, error: rejErr } = await supabaseAdmin.from("bookings").update({
        status: "rejected",
        rejection_reason: String(reason || "No EV bikes available for selected time slot.").trim()
      }).eq("id", bookingId).select("*").single();
      if (rejErr || !rejectedRow) throw new Error(rejErr?.message || "Failed to reject booking.");
      const booking = mapBookingRow(rejectedRow);
      await appendStudentChatMessage({
        studentId: booking.studentId,
        senderRole: "assistant",
        messageType: "status_card",
        content: `Booking rejected (${booking.bookingCode}): ${booking.rejectionReason}`,
        metadataJson: {
          event: "booking_rejected",
          bookingId: booking.id,
          bookingCode: booking.bookingCode,
          reason: booking.rejectionReason
        }
      });
      broadcastToStudent(booking.studentId, "student:refresh", { reason: "booking_rejected" });
      return res.json({ booking });
    }
    if (!["pending_admin", "driver_rejected", "driver_assigned"].includes(bookingRow.status)) {
      return res.status(400).json({ error: `Cannot assign a driver while booking is ${bookingRow.status}.` });
    }
    const dId = Number(driverId);
    if (!Number.isInteger(dId) || dId <= 0) {
      return res.status(400).json({ error: "Select an approved EV bike driver to assign." });
    }
    const { data: driverRow, error: drvErr } = await supabaseAdmin.from("drivers").select("*").eq("id", dId).maybeSingle();
    if (drvErr) throw new Error(drvErr.message);
    if (!driverRow || driverRow.approval_status !== "approved") {
      throw new Error("Selected driver is not approved.");
    }
    const { data: driverProfile, error: dpErr } = await supabaseAdmin.from("profiles").select("id, full_name").eq("id", driverRow.profile_id).single();
    if (dpErr || !driverProfile) throw new Error("Driver profile not found.");
    const { data: assignedRow, error: assignErr } = await supabaseAdmin.from("bookings").update({
      driver_id: dId,
      status: "driver_assigned",
      rejection_reason: null
    }).eq("id", bookingId).select("*").single();
    if (assignErr || !assignedRow) throw new Error(assignErr?.message || "Failed to assign driver.");
    const assigned = mapBookingRow(assignedRow);
    await appendStudentChatMessage({
      studentId: assigned.studentId,
      senderRole: "assistant",
      messageType: "status_card",
      content: `Booking confirmed (${assigned.bookingCode}) & Driver assigned! ${driverProfile.full_name} (${driverRow.ev_bike_model} \xB7 ${driverRow.vehicle_reg_number}) is reviewing your ride request.`,
      metadataJson: {
        event: "driver_assigned",
        bookingId: assigned.id,
        bookingCode: assigned.bookingCode,
        driverName: driverProfile.full_name,
        evBikeModel: driverRow.ev_bike_model,
        vehicleRegNumber: driverRow.vehicle_reg_number
      }
    });
    await createNotification({
      recipientProfileId: driverProfile.id,
      recipientRole: "driver",
      title: `New Ride Assigned (${assigned.bookingCode})`,
      body: `${assigned.pickupAddress} \u2192 ${assigned.dropAddress} on ${assigned.rideDate} at ${assigned.pickupTime}`,
      eventType: "booking_assigned"
    });
    broadcastToDriver(driverRow.id, "driver:booking_assigned", assigned);
    broadcastToStudent(assigned.studentId, "student:refresh", { reason: "driver_assigned" });
    return res.json({ booking: assigned });
  } catch (error) {
    console.error("Assign driver error:", error);
    return res.status(400).json({ error: error.message || "Failed to update booking." });
  }
});
adminRouter.post("/cancellations/:id/review", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const cancelId = Number(req.params.id);
    if (!Number.isInteger(cancelId) || cancelId <= 0) {
      return res.status(400).json({ error: "Invalid cancellation request ID." });
    }
    const { status, note } = req.body || {};
    if (status !== "approved" && status !== "rejected") {
      return res.status(400).json({ error: "Status must be approved or rejected." });
    }
    const { data: reqRow, error: fetchErr } = await supabaseAdmin.from("cancellation_requests").select("*").eq("id", cancelId).maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!reqRow) throw new Error("Cancellation request not found.");
    if (reqRow.status !== "pending") throw new Error("Already reviewed.");
    const { data: reviewedRow, error: updErr } = await supabaseAdmin.from("cancellation_requests").update({
      status,
      admin_note: note ? String(note).trim() : null,
      reviewed_by: req.auth.profileId,
      reviewed_at: (/* @__PURE__ */ new Date()).toISOString()
    }).eq("id", cancelId).eq("status", "pending").select("*").single();
    if (updErr || !reviewedRow) throw new Error(updErr?.message || "Failed to update cancellation.");
    const { data: bkRow } = await supabaseAdmin.from("bookings").select("*").eq("id", reqRow.booking_id).maybeSingle();
    if (status === "approved" && bkRow) {
      await supabaseAdmin.from("bookings").update({ status: "cancelled" }).eq("id", bkRow.id);
    }
    const reviewed = mapCancellationRow(reviewedRow);
    const booking = bkRow ? mapBookingRow(bkRow) : null;
    await appendStudentChatMessage({
      studentId: reviewed.studentId,
      senderRole: "assistant",
      messageType: "status_card",
      content: status === "approved" ? `Cancellation approved for booking ${booking?.bookingCode || ""}.` : `Cancellation rejected for booking ${booking?.bookingCode || ""}. ${reviewed.adminNote || ""}`,
      metadataJson: {
        event: status === "approved" ? "cancellation_approved" : "cancellation_rejected",
        bookingId: reviewed.bookingId,
        status
      }
    });
    if (booking?.driverId) {
      broadcastToDriver(booking.driverId, "driver:refresh", { reason: `cancellation_${status}` });
    }
    broadcastToStudent(reviewed.studentId, "student:refresh", { reason: `cancellation_${status}` });
    return res.json({ reviewed, booking });
  } catch (error) {
    return res.status(400).json({ error: error.message || "Failed to review cancellation." });
  }
});
adminRouter.post("/sos/:id/update", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const sosId = Number(req.params.id);
    if (!Number.isInteger(sosId) || sosId <= 0) {
      return res.status(400).json({ error: "Invalid SOS alert ID." });
    }
    const { status } = req.body || {};
    if (status !== "acknowledged" && status !== "resolved") {
      return res.status(400).json({ error: "Status must be acknowledged or resolved." });
    }
    const updatePayload = { status };
    if (status === "resolved") {
      updatePayload.resolved_by = req.auth.profileId;
      updatePayload.resolved_at = (/* @__PURE__ */ new Date()).toISOString();
    }
    const { data: updatedRow, error } = await supabaseAdmin.from("sos_alerts").update(updatePayload).eq("id", sosId).select("*").maybeSingle();
    if (error) throw new Error(error.message);
    if (!updatedRow) return res.status(404).json({ error: "SOS alert not found." });
    const updated = mapSosAlertRow(updatedRow);
    await appendStudentChatMessage({
      studentId: updated.studentId,
      senderRole: "assistant",
      messageType: "status_card",
      content: status === "acknowledged" ? `SOS Alert #${updated.id} has been ACKNOWLEDGED by UNIQRIDE Safety Team. Help is coordinating with you.` : `SOS Alert #${updated.id} has been marked RESOLVED by Admin.`,
      metadataJson: {
        event: `sos_${status}`,
        sosId: updated.id,
        status: updated.status
      }
    });
    broadcastToStudent(updated.studentId, "student:refresh", { reason: `sos_${status}` });
    return res.json({ alert: updated });
  } catch {
    return res.status(500).json({ error: "Failed to update SOS alert." });
  }
});
adminRouter.post("/password-resets/:id/review", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const requestId = Number(req.params.id);
    if (!Number.isInteger(requestId) || requestId <= 0) {
      return res.status(400).json({ error: "Invalid password reset request ID." });
    }
    const { status, note } = req.body || {};
    if (status !== "approved" && status !== "rejected") {
      return res.status(400).json({ error: "Status must be approved or rejected." });
    }
    const { data: reqRow, error: fetchErr } = await supabaseAdmin.from("password_reset_requests").select("*").eq("id", requestId).maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!reqRow) throw new Error("Password reset request not found.");
    if (reqRow.status !== "pending") {
      throw new Error(`Password reset request has already been ${reqRow.status}.`);
    }
    const approvalExpiresAt = status === "approved" ? new Date(Date.now() + 15 * 60 * 1e3).toISOString() : null;
    const { data: updated, error: updErr } = await supabaseAdmin.from("password_reset_requests").update({
      status,
      admin_note: note ? String(note).trim() : status === "approved" ? "Approved by Admin" : "Rejected by Admin",
      reviewed_by: req.auth.profileId,
      reviewed_at: (/* @__PURE__ */ new Date()).toISOString(),
      approval_expires_at: approvalExpiresAt
    }).eq("id", requestId).eq("status", "pending").select("*").single();
    if (updErr || !updated) throw new Error(updErr?.message || "Failed to update password reset request.");
    await appendStudentChatMessage({
      studentId: updated.student_id,
      senderRole: "assistant",
      messageType: "status_card",
      content: status === "approved" ? "Admin approved your password reset request. Your password reset option is now unlocked in the chatbox (valid for 15 minutes)." : `Your password reset request was rejected by Admin.${updated.admin_note ? ` Reason: ${updated.admin_note}` : ""}`,
      metadataJson: {
        event: `password_reset_${status}`,
        requestId: updated.id,
        status: updated.status
      }
    });
    broadcastToStudent(updated.student_id, "student:refresh", { reason: `password_reset_${status}` });
    return res.json({
      request: {
        id: updated.id,
        studentId: updated.student_id,
        status: updated.status,
        adminNote: updated.admin_note,
        reviewedAt: updated.reviewed_at,
        approvalExpiresAt: updated.approval_expires_at
      }
    });
  } catch (error) {
    console.error("Review password reset error:", error);
    return res.status(400).json({ error: error.message || "Failed to review password reset request." });
  }
});
adminRouter.post("/settings", requireAuth("admin"), async (req, res) => {
  try {
    const {
      upiId,
      upiPayeeName,
      upiQrImageData,
      subscriptionPriceInr,
      subscriptionDays,
      emergencyContactPhone
    } = req.body || {};
    if (upiId !== void 0) await setSetting("upi_id", String(upiId).trim());
    if (upiPayeeName !== void 0) await setSetting("upi_payee_name", String(upiPayeeName).trim());
    if (subscriptionPriceInr !== void 0) {
      const parsedPrice = Math.floor(Number(subscriptionPriceInr));
      const safePrice = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : 1250;
      await setSetting("subscription_price_inr", String(safePrice));
    }
    if (subscriptionDays !== void 0) {
      const parsedDays = Math.floor(Number(subscriptionDays));
      const safeDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 28;
      await setSetting("subscription_days", String(safeDays));
    }
    if (emergencyContactPhone !== void 0) {
      await setSetting("emergency_contact_phone", String(emergencyContactPhone).trim());
    }
    if (upiQrImageData) {
      const qrUrl = await saveBase64Image(upiQrImageData, "upi_qr");
      await setSetting("upi_qr_image_url", qrUrl);
    }
    const updated = await getPublicSettings();
    broadcastToAllStudents("student:refresh", { reason: "settings_updated" });
    return res.json({ settings: updated });
  } catch (error) {
    return res.status(400).json({ error: error.message || "Failed to update settings." });
  }
});
adminRouter.post("/announcements", requireAuth("admin"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { message } = req.body || {};
    if (!message?.trim()) {
      return res.status(400).json({ error: "Announcement message cannot be empty." });
    }
    const clean = String(message).trim();
    await setSetting("service_announcement", clean);
    const { data: allStudents, error } = await supabaseAdmin.from("students").select("id");
    if (error) throw new Error(error.message);
    for (const s of allStudents || []) {
      await appendStudentChatMessage({
        studentId: s.id,
        senderRole: "assistant",
        messageType: "status_card",
        content: `Service Announcement: ${clean}`,
        metadataJson: { event: "service_announcement" }
      });
    }
    broadcastToAllStudents("student:refresh", { reason: "announcement" });
    return res.json({ ok: true, count: (allStudents || []).length });
  } catch {
    return res.status(500).json({ error: "Failed to broadcast announcement." });
  }
});

// src/server/routes-driver.ts
import { Router as Router2 } from "express";
var driverRouter = Router2();
async function hydrateDriverState(driverId) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data: driverRow, error: drvErr } = await supabaseAdmin.from("drivers").select("*").eq("id", driverId).maybeSingle();
  if (drvErr) throw new Error(drvErr.message);
  if (!driverRow) return null;
  const { data: profileRow, error: profErr } = await supabaseAdmin.from("profiles").select("id, full_name, phone, email, avatar_url").eq("id", driverRow.profile_id).maybeSingle();
  if (profErr) throw new Error(profErr.message);
  if (!profileRow) return null;
  const [docRes, bookRes, histRes] = await Promise.all([
    supabaseAdmin.from("driver_documents").select("*").eq("driver_id", driverId),
    supabaseAdmin.from("bookings").select("*").eq("driver_id", driverId).order("created_at", { ascending: false }),
    supabaseAdmin.from("ride_history").select("*").eq("driver_id", driverId).order("completed_at", { ascending: false })
  ]);
  if (docRes.error) throw new Error(docRes.error.message);
  if (bookRes.error) throw new Error(bookRes.error.message);
  if (histRes.error) throw new Error(histRes.error.message);
  const rawBookings = (bookRes.data || []).map(mapBookingRow);
  const studentIds = Array.from(new Set(rawBookings.map((b) => b.studentId)));
  let studentRows = [];
  let studentProfiles = [];
  if (studentIds.length > 0) {
    const { data: stData, error: stErr } = await supabaseAdmin.from("students").select("id, profile_id, college_name").in("id", studentIds);
    if (stErr) throw new Error(stErr.message);
    studentRows = stData || [];
    const stProfileIds = Array.from(new Set(studentRows.map((s) => s.profile_id)));
    if (stProfileIds.length > 0) {
      const { data: spData, error: spErr } = await supabaseAdmin.from("profiles").select("id, full_name, phone").in("id", stProfileIds);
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
      createdAt: mappedDriver.createdAt
    },
    documents: (docRes.data || []).map(mapDriverDocumentRow),
    bookings: rawBookings.map((b) => {
      const st = studentRows.find((s) => s.id === b.studentId);
      const sp = st ? studentProfiles.find((p) => p.id === st.profile_id) : null;
      return {
        ...b,
        studentName: sp?.full_name || "Student",
        studentPhone: sp?.phone || "",
        collegeName: st?.college_name || ""
      };
    }),
    rideHistory: (histRes.data || []).map(mapRideHistoryRow)
  };
}
driverRouter.post("/register", async (req, res) => {
  let supabaseAdmin = null;
  let createdAuthUserId = null;
  let createdProfileId = null;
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
      vehiclePhotoData
    } = req.body || {};
    if (!fullName?.trim() || !phone?.trim() || !email?.trim() || !password || !evBikeModel?.trim() || !vehicleRegNumber?.trim() || !profilePhotoData || !drivingLicenceData || !aadhaarData || !rcDocumentData || !vehiclePhotoData) {
      return res.status(400).json({ error: "All driver details, EV bike info, and 5 documents are required." });
    }
    const trimmedName = String(fullName).trim();
    if (trimmedName.length < 2) {
      return res.status(400).json({ error: "Driver full name must be at least 2 characters long." });
    }
    const cleanModel = String(evBikeModel).trim();
    if (cleanModel.length < 2) {
      return res.status(400).json({ error: "EV bike model must be at least 2 characters long." });
    }
    const cleanReg = String(vehicleRegNumber).trim().toUpperCase();
    if (cleanReg.length < 4) {
      return res.status(400).json({ error: "Vehicle registration number must be at least 4 characters long." });
    }
    const cleanPhone = String(phone).replace(/\s+/g, "");
    if (!/^\+?[0-9]{10,14}$/.test(cleanPhone)) {
      return res.status(400).json({ error: "Please enter a valid mobile number." });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }
    const passwordStr = String(password);
    if (passwordStr.length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters long." });
    }
    const [byEmailRes, byPhoneRes] = await Promise.all([
      supabaseAdmin.from("profiles").select("id").eq("email", cleanEmail).limit(1),
      supabaseAdmin.from("profiles").select("id").eq("phone", cleanPhone).limit(1)
    ]);
    if (byEmailRes.error) throw new Error(byEmailRes.error.message);
    if (byPhoneRes.error) throw new Error(byPhoneRes.error.message);
    if (byEmailRes.data && byEmailRes.data.length > 0 || byPhoneRes.data && byPhoneRes.data.length > 0) {
      return res.status(409).json({ error: "A profile with this email or phone already exists." });
    }
    const { data: existingReg, error: exRegErr } = await supabaseAdmin.from("drivers").select("id").eq("vehicle_reg_number", cleanReg).limit(1);
    if (exRegErr) throw new Error(exRegErr.message);
    if (existingReg && existingReg.length > 0) {
      return res.status(409).json({ error: "This vehicle registration number is already registered." });
    }
    const [
      profilePhotoUrl,
      drivingLicenceUrl,
      aadhaarUrl,
      rcDocumentUrl,
      vehiclePhotoUrl
    ] = await Promise.all([
      saveBase64Image(profilePhotoData, "driver_profile"),
      saveBase64Image(drivingLicenceData, "driver_licence"),
      saveBase64Image(aadhaarData, "driver_aadhaar"),
      saveBase64Image(rcDocumentData, "driver_rc"),
      saveBase64Image(vehiclePhotoData, "driver_vehicle")
    ]);
    const passwordHash = hashPassword(passwordStr);
    const { data: authCreated, error: authCreateErr } = await supabaseAdmin.auth.admin.createUser({
      email: cleanEmail,
      password: passwordStr,
      email_confirm: true,
      user_metadata: {
        role: "driver",
        full_name: trimmedName
      }
    });
    if (authCreateErr || !authCreated?.user) {
      if (authCreateErr?.message?.toLowerCase().includes("already")) {
        return res.status(409).json({
          error: "An account with this email address already exists in Supabase Auth. Please log in instead."
        });
      }
      throw new Error(authCreateErr?.message || "Failed to create Supabase Auth driver account.");
    }
    createdAuthUserId = authCreated.user.id;
    const { data: profile, error: profErr } = await supabaseAdmin.from("profiles").insert({
      auth_user_id: createdAuthUserId,
      uid: createdAuthUserId,
      role: "driver",
      full_name: trimmedName,
      phone: cleanPhone,
      email: cleanEmail,
      password_hash: passwordHash,
      avatar_url: profilePhotoUrl
    }).select("*").single();
    if (profErr || !profile) {
      throw new Error(profErr?.message || "Failed to create driver profile.");
    }
    createdProfileId = profile.id;
    const { data: driver, error: drvErr } = await supabaseAdmin.from("drivers").insert({
      profile_id: profile.id,
      ev_bike_model: String(evBikeModel).trim(),
      vehicle_reg_number: cleanReg,
      approval_status: "pending",
      is_online: false
    }).select("*").single();
    if (drvErr || !driver) {
      throw new Error(drvErr?.message || "Failed to create driver record.");
    }
    const { error: docsErr } = await supabaseAdmin.from("driver_documents").insert([
      { driver_id: driver.id, doc_type: "profile_photo", file_url: profilePhotoUrl },
      { driver_id: driver.id, doc_type: "driving_licence", file_url: drivingLicenceUrl },
      { driver_id: driver.id, doc_type: "aadhaar", file_url: aadhaarUrl },
      { driver_id: driver.id, doc_type: "rc_document", file_url: rcDocumentUrl },
      { driver_id: driver.id, doc_type: "vehicle_photo", file_url: vehiclePhotoUrl }
    ]);
    if (docsErr) throw new Error(docsErr.message);
    const finalAuthId = createdAuthUserId;
    createdAuthUserId = null;
    createdProfileId = null;
    await createNotification({
      recipientRole: "admin",
      title: "New EV Driver Application",
      body: `${profile.full_name} (${driver.ev_bike_model} \xB7 ${driver.vehicle_reg_number}) submitted documents for approval.`,
      eventType: "driver_registered"
    });
    broadcastToAdmin("admin:refresh", { reason: "driver_registered", driverId: driver.id });
    const authClient = createEphemeralAuthClient();
    const { data: signInData } = await authClient.auth.signInWithPassword({
      email: cleanEmail,
      password: passwordStr
    });
    const token = signInData?.session?.access_token || signSessionToken({
      profileId: profile.id,
      role: "driver",
      email: profile.email
    });
    const refreshToken = signInData?.session?.refresh_token || null;
    const state = await hydrateDriverState(driver.id);
    return res.status(201).json({ token, refreshToken, authUserId: finalAuthId, ...state });
  } catch (error) {
    if (createdProfileId && supabaseAdmin) {
      try {
        await supabaseAdmin.from("profiles").delete().eq("id", createdProfileId);
      } catch {
      }
    }
    if (createdAuthUserId && supabaseAdmin) {
      try {
        await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId);
      } catch {
      }
    }
    console.error("Driver register error:", error);
    return res.status(500).json({ error: error.message || "Driver registration failed." });
  }
});
driverRouter.post("/login", async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { identifier, password } = req.body || {};
    if (!identifier?.trim() || !password) {
      return res.status(400).json({ error: "Phone/email and password are required." });
    }
    const clean = String(identifier).trim();
    const isEmail = clean.includes("@");
    const passwordStr = String(password);
    let query = supabaseAdmin.from("profiles").select("*").eq("role", "driver");
    query = isEmail ? query.eq("email", clean.toLowerCase()) : query.eq("phone", clean.replace(/\s+/g, ""));
    const { data: profile, error: profErr } = await query.maybeSingle();
    if (profErr) throw new Error(profErr.message);
    if (!profile) {
      return res.status(401).json({ error: "Invalid credentials." });
    }
    const authClient = createEphemeralAuthClient();
    let { data: signInData, error: signInErr } = await authClient.auth.signInWithPassword({
      email: profile.email,
      password: passwordStr
    });
    if (signInErr || !signInData?.session) {
      if (!profile.password_hash || !verifyPassword(passwordStr, profile.password_hash)) {
        return res.status(401).json({ error: "Invalid credentials." });
      }
      const syncedAuthId = await ensureSupabaseAuthUser({
        existingAuthUserId: profile.auth_user_id,
        email: profile.email,
        password: passwordStr,
        fullName: profile.full_name,
        role: "driver"
      });
      if (profile.auth_user_id !== syncedAuthId) {
        await supabaseAdmin.from("profiles").update({
          auth_user_id: syncedAuthId,
          uid: syncedAuthId,
          updated_at: (/* @__PURE__ */ new Date()).toISOString()
        }).eq("id", profile.id);
      }
      const retry = await authClient.auth.signInWithPassword({
        email: profile.email,
        password: passwordStr
      });
      signInData = retry.data;
    }
    const { data: driver, error: drvErr } = await supabaseAdmin.from("drivers").select("id").eq("profile_id", profile.id).maybeSingle();
    if (drvErr) throw new Error(drvErr.message);
    if (!driver) return res.status(404).json({ error: "Driver record not found." });
    const token = signInData?.session?.access_token || signSessionToken({
      profileId: profile.id,
      role: "driver",
      email: profile.email
    });
    const refreshToken = signInData?.session?.refresh_token || null;
    const state = await hydrateDriverState(driver.id);
    return res.json({ token, refreshToken, ...state });
  } catch (error) {
    console.error("Driver login error:", error);
    return res.status(500).json({ error: error.message || "Driver login failed." });
  }
});
driverRouter.post("/firebase-login", async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { idToken } = req.body || {};
    if (!idToken || typeof idToken !== "string") {
      return res.status(400).json({ error: "Missing idToken" });
    }
    let decoded;
    try {
      decoded = await adminAuth.verifyIdToken(idToken);
    } catch {
      return res.status(401).json({ error: "Invalid Google sign-in token." });
    }
    const email = (decoded.email || "").toLowerCase();
    if (!email) {
      return res.status(401).json({ error: "Google account email is missing from token." });
    }
    const { data: profile, error: profErr } = await supabaseAdmin.from("profiles").select("*").eq("role", "driver").eq("email", email).maybeSingle();
    if (profErr) throw new Error(profErr.message);
    if (!profile) {
      return res.status(404).json({ error: "No driver account is registered with this Google email. Please register first." });
    }
    const { data: driver, error: drvErr } = await supabaseAdmin.from("drivers").select("id").eq("profile_id", profile.id).maybeSingle();
    if (drvErr) throw new Error(drvErr.message);
    if (!driver) return res.status(404).json({ error: "Driver record missing." });
    const token = signSessionToken({ profileId: profile.id, role: "driver", email: profile.email });
    const state = await hydrateDriverState(driver.id);
    return res.json({ token, ...state });
  } catch (error) {
    console.error("Driver firebase-login error:", error);
    return res.status(500).json({ error: error.message || "Driver Google login failed." });
  }
});
driverRouter.get("/state", requireAuth("driver"), async (req, res) => {
  try {
    if (!req.auth?.driverId) return res.status(404).json({ error: "Driver not found." });
    const state = await hydrateDriverState(req.auth.driverId);
    return res.json(state);
  } catch {
    return res.status(500).json({ error: "Failed to load driver console state." });
  }
});
driverRouter.post("/status", requireAuth("driver"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: "Driver not found." });
    const { data: driver, error: fetchErr } = await supabaseAdmin.from("drivers").select("*").eq("id", driverId).maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!driver) return res.status(404).json({ error: "Driver not found." });
    if (driver.approval_status !== "approved") {
      return res.status(403).json({ error: "Admin approval is mandatory before going online." });
    }
    const isOnline = Boolean(req.body?.isOnline);
    const { data: updated, error: updErr } = await supabaseAdmin.from("drivers").update({ is_online: isOnline }).eq("id", driverId).select("*").single();
    if (updErr || !updated) throw new Error(updErr?.message || "Failed to update status.");
    broadcastToAdmin("admin:refresh", { reason: "driver_status_changed", driverId });
    return res.json({ driver: mapDriverRow(updated) });
  } catch {
    return res.status(500).json({ error: "Failed to update driver availability." });
  }
});
driverRouter.post("/bookings/:id/respond", requireAuth("driver"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: "Driver not found." });
    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: "Invalid booking ID." });
    }
    const { action, reason } = req.body || {};
    if (action !== "accept" && action !== "reject") {
      return res.status(400).json({ error: "Action must be accept or reject." });
    }
    const { data: bookingRow, error: bookErr } = await supabaseAdmin.from("bookings").select("*").eq("id", bookingId).eq("driver_id", driverId).maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) throw new Error("Assigned booking not found.");
    if (bookingRow.status !== "driver_assigned") {
      throw new Error(`Booking cannot be modified from status ${bookingRow.status}.`);
    }
    const { data: driverRow, error: drvErr } = await supabaseAdmin.from("drivers").select("*").eq("id", driverId).single();
    if (drvErr || !driverRow) throw new Error("Driver record not found.");
    const { data: driverProf, error: profErr } = await supabaseAdmin.from("profiles").select("full_name, phone").eq("id", driverRow.profile_id).single();
    if (profErr || !driverProf) throw new Error("Driver profile not found.");
    const { data: photoDoc } = await supabaseAdmin.from("driver_documents").select("file_url").eq("driver_id", driverId).eq("doc_type", "profile_photo").maybeSingle();
    if (action === "accept") {
      const { data: updatedBookingRow, error: updErr } = await supabaseAdmin.from("bookings").update({ status: "driver_accepted", rejection_reason: null }).eq("id", bookingId).eq("status", "driver_assigned").select("*").single();
      if (updErr || !updatedBookingRow) throw new Error(updErr?.message || "Failed to accept booking.");
      const otpCode = generateFourDigitOtp();
      const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1e3);
      const { error: otpRpcErr } = await supabaseAdmin.rpc("store_booking_otp", {
        p_booking_id: bookingId,
        p_otp_code: otpCode,
        p_expires_at: expiresAt.toISOString()
      });
      if (otpRpcErr) throw new Error(otpRpcErr.message);
      const updatedBooking = mapBookingRow(updatedBookingRow);
      await appendStudentChatMessage({
        studentId: updatedBooking.studentId,
        senderRole: "assistant",
        messageType: "status_card",
        content: `Driver accepted booking ${updatedBooking.bookingCode}! Ride starting reminder: Please be ready at ${updatedBooking.pickupAddress} at ${updatedBooking.pickupTime}.`,
        metadataJson: {
          event: "driver_accepted",
          bookingId: updatedBooking.id,
          bookingCode: updatedBooking.bookingCode
        }
      });
      await appendStudentChatMessage({
        studentId: updatedBooking.studentId,
        senderRole: "assistant",
        messageType: "driver_card",
        content: `Driver details available for ${updatedBooking.bookingCode}`,
        metadataJson: {
          event: "driver_details",
          bookingId: updatedBooking.id,
          bookingCode: updatedBooking.bookingCode,
          driverName: driverProf.full_name,
          driverPhone: driverProf.phone,
          evBikeModel: driverRow.ev_bike_model,
          vehicleRegNumber: driverRow.vehicle_reg_number,
          photoUrl: photoDoc?.file_url || null
        }
      });
      await appendStudentChatMessage({
        studentId: updatedBooking.studentId,
        senderRole: "assistant",
        messageType: "otp_card",
        content: `OTP generated for booking ${updatedBooking.bookingCode}. Share this single-use code with your EV bike driver to start the ride.`,
        metadataJson: {
          event: "otp_generated",
          bookingId: updatedBooking.id,
          bookingCode: updatedBooking.bookingCode,
          otpCode,
          expiresAt: expiresAt.toISOString()
        }
      });
      broadcastToStudent(updatedBooking.studentId, "student:refresh", { reason: "driver_accepted" });
      broadcastToAdmin("admin:refresh", { reason: "driver_accepted", bookingId: updatedBooking.id });
      return res.json({ booking: updatedBooking });
    } else {
      const { data: updatedBookingRow, error: rejErr } = await supabaseAdmin.from("bookings").update({
        status: "driver_rejected",
        driver_id: null,
        rejection_reason: String(reason || "Driver unavailable").trim()
      }).eq("id", bookingId).eq("status", "driver_assigned").select("*").single();
      if (rejErr || !updatedBookingRow) throw new Error(rejErr?.message || "Failed to reject booking.");
      const updatedBooking = mapBookingRow(updatedBookingRow);
      await appendStudentChatMessage({
        studentId: updatedBooking.studentId,
        senderRole: "assistant",
        messageType: "status_card",
        content: `Your previously assigned driver could not take ${updatedBooking.bookingCode}. Admin is assigning another EV bike driver shortly.`,
        metadataJson: {
          event: "driver_rejected",
          bookingId: updatedBooking.id,
          bookingCode: updatedBooking.bookingCode
        }
      });
      await createNotification({
        recipientRole: "admin",
        title: `Driver Rejected Booking ${updatedBooking.bookingCode}`,
        body: "Please assign another available EV bike driver.",
        eventType: "driver_rejected"
      });
      broadcastToStudent(updatedBooking.studentId, "student:refresh", { reason: "driver_rejected" });
      broadcastToAdmin("admin:refresh", { reason: "driver_rejected", bookingId: updatedBooking.id });
      return res.json({ booking: updatedBooking });
    }
  } catch (error) {
    console.error("Driver respond error:", error);
    return res.status(400).json({ error: error.message || "Failed to respond to booking." });
  }
});
driverRouter.post("/bookings/:id/verify-otp", requireAuth("driver"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: "Driver not found." });
    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: "Invalid booking ID." });
    }
    const otpInput = String(req.body?.otp || "").trim();
    if (!/^\d{4}$/.test(otpInput)) {
      return res.status(400).json({ error: "Enter the 4-digit ride OTP from the student." });
    }
    const { data: bookingRow, error: bookErr } = await supabaseAdmin.from("bookings").select("*").eq("id", bookingId).eq("driver_id", driverId).maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) throw new Error("Booking not found.");
    if (bookingRow.status !== "driver_accepted") {
      throw new Error("Booking must be accepted before starting the ride.");
    }
    const { data: otpCheck, error: otpErr } = await supabaseAdmin.rpc("verify_booking_otp_server", {
      p_booking_id: bookingId,
      p_otp_input: otpInput
    });
    if (otpErr) throw new Error(otpErr.message);
    if (!otpCheck?.ok) {
      const msg = typeof otpCheck?.remaining_attempts === "number" ? `${otpCheck.error} (${otpCheck.remaining_attempts} attempt(s) remaining)` : otpCheck?.error || "Incorrect OTP. Please verify with the student.";
      return res.status(400).json({ error: msg });
    }
    const { data: startedRow, error: startErr } = await supabaseAdmin.from("bookings").update({ status: "ride_started", started_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", bookingId).select("*").single();
    if (startErr || !startedRow) throw new Error(startErr?.message || "Failed to start ride.");
    const updatedBooking = mapBookingRow(startedRow);
    await appendStudentChatMessage({
      studentId: updatedBooking.studentId,
      senderRole: "assistant",
      messageType: "live_map",
      content: `OTP verified! Ride ${updatedBooking.bookingCode} is underway. Live location sharing started.`,
      metadataJson: {
        event: "live_tracking_started",
        bookingId: updatedBooking.id,
        bookingCode: updatedBooking.bookingCode,
        pickupLat: updatedBooking.pickupLat,
        pickupLng: updatedBooking.pickupLng,
        dropLat: updatedBooking.dropLat,
        dropLng: updatedBooking.dropLng,
        pickupAddress: updatedBooking.pickupAddress,
        dropAddress: updatedBooking.dropAddress
      }
    });
    broadcastToStudent(updatedBooking.studentId, "student:refresh", { reason: "ride_started" });
    broadcastToAdmin("admin:refresh", { reason: "ride_started", bookingId: updatedBooking.id });
    return res.json({ booking: updatedBooking });
  } catch (error) {
    console.error("OTP verify error:", error);
    return res.status(400).json({ error: error.message || "OTP verification failed." });
  }
});
driverRouter.post("/location", requireAuth("driver"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: "Driver not found." });
    const { lat, lng, heading, accuracy, bookingId } = req.body || {};
    if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90 || typeof lng !== "number" || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      return res.status(400).json({ error: "Valid lat [-90, 90] and lng [-180, 180] numbers are required." });
    }
    if (typeof accuracy === "number" && (!Number.isFinite(accuracy) || accuracy < 0)) {
      return res.status(400).json({ error: "Location accuracy must be a non-negative number." });
    }
    let validBooking = null;
    if (typeof bookingId === "number") {
      const { data: b } = await supabaseAdmin.from("bookings").select("*").eq("id", bookingId).eq("driver_id", driverId).eq("status", "ride_started").maybeSingle();
      if (b) validBooking = mapBookingRow(b);
    }
    const { data: locRow, error: locErr } = await supabaseAdmin.from("driver_locations").insert({
      driver_id: driverId,
      booking_id: validBooking ? validBooking.id : null,
      lat,
      lng,
      heading: typeof heading === "number" && Number.isFinite(heading) ? heading : null,
      accuracy: typeof accuracy === "number" && Number.isFinite(accuracy) ? accuracy : null
    }).select("*").single();
    if (locErr || !locRow) throw new Error(locErr?.message || "Failed to record live location.");
    const loc = mapDriverLocationRow(locRow);
    if (validBooking) {
      broadcastToStudent(validBooking.studentId, "driver:location", {
        bookingId: validBooking.id,
        lat,
        lng,
        heading: loc.heading,
        recordedAt: loc.recordedAt
      });
    }
    return res.json({ location: loc });
  } catch {
    return res.status(500).json({ error: "Failed to record live location." });
  }
});
driverRouter.post("/bookings/:id/complete", requireAuth("driver"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: "Driver not found." });
    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: "Invalid booking ID." });
    }
    const configuredPayout = Number(await getSetting("ev_bike_base_payout_inr"));
    const PAYOUT_INR = Number.isFinite(configuredPayout) && configuredPayout > 0 ? configuredPayout : 45;
    const { data: bookingRow, error: bookErr } = await supabaseAdmin.from("bookings").select("*").eq("id", bookingId).eq("driver_id", driverId).maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) throw new Error("Booking not found.");
    if (bookingRow.status !== "ride_started") {
      throw new Error("Only an active started ride can be completed.");
    }
    const { data: updatedBookingRow, error: updErr } = await supabaseAdmin.from("bookings").update({ status: "completed", completed_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", bookingId).eq("status", "ride_started").select("*").single();
    if (updErr || !updatedBookingRow) throw new Error(updErr?.message || "Failed to complete booking.");
    const { error: histErr } = await supabaseAdmin.from("ride_history").upsert(
      {
        booking_id: updatedBookingRow.id,
        student_id: updatedBookingRow.student_id,
        driver_id: driverId,
        pickup_address: updatedBookingRow.pickup_address,
        drop_address: updatedBookingRow.drop_address,
        ride_date: updatedBookingRow.ride_date,
        pickup_time: updatedBookingRow.pickup_time,
        fare_covered_by_subscription: true,
        driver_payout_inr: PAYOUT_INR
      },
      { onConflict: "booking_id", ignoreDuplicates: true }
    );
    if (histErr) throw new Error(histErr.message);
    const { data: drv } = await supabaseAdmin.from("drivers").select("total_rides, total_earnings").eq("id", driverId).maybeSingle();
    if (drv) {
      await supabaseAdmin.from("drivers").update({
        total_rides: (drv.total_rides || 0) + 1,
        total_earnings: (drv.total_earnings || 0) + PAYOUT_INR
      }).eq("id", driverId);
    }
    const completed = mapBookingRow(updatedBookingRow);
    await appendStudentChatMessage({
      studentId: completed.studentId,
      senderRole: "assistant",
      messageType: "status_card",
      content: `Ride completed (${completed.bookingCode})! Live location sharing has stopped. Thank you for riding electric with UNIQRIDE.`,
      metadataJson: {
        event: "ride_completed",
        bookingId: completed.id,
        bookingCode: completed.bookingCode
      }
    });
    broadcastToStudent(completed.studentId, "student:refresh", { reason: "ride_completed" });
    broadcastToAdmin("admin:refresh", { reason: "ride_completed", bookingId: completed.id });
    return res.json({ booking: completed });
  } catch (error) {
    console.error("Complete ride error:", error);
    return res.status(400).json({ error: error.message || "Failed to complete ride." });
  }
});

// src/server/routes-student.ts
import crypto3 from "crypto";
import { Router as Router3 } from "express";

// src/lib/college-resolver.ts
var EXACT_COLLEGE_ABBREVIATIONS = {
  VBIT: "Vignana Bharathi Institute of Technology",
  CBIT: "Chaitanya Bharathi Institute of Technology",
  VNRVJIET: "Vallurupalli Nageswara Rao Vignana Jyothi Institute of Engineering and Technology",
  VNR: "Vallurupalli Nageswara Rao Vignana Jyothi Institute of Engineering and Technology",
  GRIET: "Gokaraju Rangaraju Institute of Engineering and Technology",
  JNTUH: "Jawaharlal Nehru Technological University Hyderabad",
  JNTUK: "Jawaharlal Nehru Technological University Kakinada",
  JNTUA: "Jawaharlal Nehru Technological University Anantapur",
  OU: "Osmania University",
  OUCE: "University College of Engineering, Osmania University",
  IIITH: "International Institute of Information Technology, Hyderabad",
  "IIIT-H": "International Institute of Information Technology, Hyderabad",
  MGIT: "Mahatma Gandhi Institute of Technology",
  MVSR: "Maturi Venkata Subba Rao Engineering College",
  CVR: "CVR College of Engineering",
  BVRIT: "B V Raju Institute of Technology",
  VASV: "Vasavi College of Engineering",
  VCE: "Vasavi College of Engineering",
  MLRIT: "Marri Laxman Reddy Institute of Technology",
  KMIT: "Keshav Memorial Institute of Technology",
  SNIST: "Sreenidhi Institute of Science and Technology",
  IARE: "Institute of Aeronautical Engineering",
  GNITS: "G. Narayanamma Institute of Technology and Science",
  VCEH: "Vardhaman College of Engineering",
  VARDHAMAN: "Vardhaman College of Engineering",
  NITW: "National Institute of Technology Warangal",
  IITB: "Indian Institute of Technology Bombay",
  IITD: "Indian Institute of Technology Delhi",
  IITM: "Indian Institute of Technology Madras",
  IITH: "Indian Institute of Technology Hyderabad",
  IITK: "Indian Institute of Technology Kanpur",
  IITKGP: "Indian Institute of Technology Kharagpur",
  RVCE: "R.V. College of Engineering",
  BMSCE: "B.M.S. College of Engineering",
  MSRIT: "M.S. Ramaiah Institute of Technology",
  PESU: "PES University",
  COEP: "COEP Technological University",
  VJTI: "Veermata Jijabai Technological Institute",
  DTU: "Delhi Technological University",
  NSUT: "Netaji Subhas University of Technology",
  MJCET: "Muffakham Jah College of Engineering and Technology",
  DCET: "Deccan College of Engineering and Technology",
  NGIT: "Neil Gogte Institute of Technology",
  KMEC: "Keshav Memorial Engineering College",
  TKR: "TKR College of Engineering and Technology",
  TKRCET: "TKR College of Engineering and Technology",
  GCTC: "Geethanjali College of Engineering and Technology",
  BVRITH: "BVRIT Hyderabad College of Engineering for Women",
  GNI: "Guru Nanak Institutions Technical Campus",
  GNITC: "Guru Nanak Institute of Technology",
  CBITG: "Chaitanya Bharathi Institute of Technology",
  UOH: "University of Hyderabad",
  HCU: "University of Hyderabad"
};
var AMBIGUOUS_COLLEGE_ABBREVIATIONS = {
  CMR: [
    "CMR Institute of Technology",
    "CMR College of Engineering & Technology",
    "CMR Technical Campus",
    "CMR Engineering College"
  ],
  VIT: [
    "Vellore Institute of Technology",
    "VIT-AP University",
    "VIT Bhopal University",
    "Vishwakarma Institute of Technology, Pune"
  ],
  MIT: [
    "Manipal Institute of Technology",
    "Madras Institute of Technology",
    "MIT World Peace University, Pune",
    "Muzaffarpur Institute of Technology"
  ],
  AU: [
    "Andhra University",
    "Anna University",
    "Anurag University",
    "University of Allahabad"
  ],
  SRM: [
    "SRM Institute of Science and Technology, Kattankulathur",
    "SRM University AP",
    "SRM University Delhi-NCR"
  ],
  GITAM: [
    "GITAM (Deemed to be University), Visakhapatnam",
    "GITAM (Deemed to be University), Hyderabad",
    "GITAM (Deemed to be University), Bengaluru"
  ],
  BITS: [
    "Birla Institute of Technology and Science, Pilani",
    "BITS Pilani, Hyderabad Campus",
    "BITS Pilani, K K Birla Goa Campus"
  ],
  KLU: [
    "Koneru Lakshmaiah Education Foundation (KL University), Vijayawada",
    "KL University, Hyderabad"
  ],
  KL: [
    "Koneru Lakshmaiah Education Foundation (KL University), Vijayawada",
    "KL University, Hyderabad"
  ],
  NIT: [
    "National Institute of Technology Warangal",
    "National Institute of Technology Karnataka, Surathkal",
    "National Institute of Technology Tiruchirappalli",
    "National Institute of Technology Calicut"
  ],
  IIT: [
    "Indian Institute of Technology Hyderabad",
    "Indian Institute of Technology Madras",
    "Indian Institute of Technology Bombay",
    "Indian Institute of Technology Delhi"
  ],
  IIIT: [
    "International Institute of Information Technology, Hyderabad",
    "International Institute of Information Technology, Bangalore",
    "Indian Institute of Information Technology Allahabad"
  ],
  MALLA: [
    "Malla Reddy College of Engineering and Technology",
    "Malla Reddy Engineering College",
    "Malla Reddy Institute of Technology and Science",
    "Malla Reddy University"
  ],
  MRCE: [
    "Malla Reddy College of Engineering",
    "Malla Reddy College of Engineering and Technology"
  ],
  MREC: [
    "Malla Reddy Engineering College",
    "Malla Reddy Engineering College for Women"
  ]
};
var ALL_KNOWN_FULL_NAMES = Array.from(
  /* @__PURE__ */ new Set([
    ...Object.values(EXACT_COLLEGE_ABBREVIATIONS),
    ...Object.values(AMBIGUOUS_COLLEGE_ABBREVIATIONS).flat()
  ])
);
function resolveCollegeInput(rawInput) {
  const trimmed = rawInput.trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed.length < 2) {
    return { status: "unclear", originalInput: rawInput };
  }
  const normalizedKey = trimmed.toUpperCase().replace(/[^A-Z0-9-]/g, "");
  const spacedUpper = trimmed.toUpperCase();
  if (EXACT_COLLEGE_ABBREVIATIONS[normalizedKey]) {
    return {
      status: "resolved",
      fullName: EXACT_COLLEGE_ABBREVIATIONS[normalizedKey],
      originalInput: trimmed,
      wasExpanded: true
    };
  }
  if (AMBIGUOUS_COLLEGE_ABBREVIATIONS[normalizedKey]) {
    return {
      status: "ambiguous",
      candidates: AMBIGUOUS_COLLEGE_ABBREVIATIONS[normalizedKey],
      originalInput: trimmed
    };
  }
  const exactFull = ALL_KNOWN_FULL_NAMES.find(
    (name) => name.toLowerCase() === trimmed.toLowerCase()
  );
  if (exactFull) {
    return {
      status: "resolved",
      fullName: exactFull,
      originalInput: trimmed,
      wasExpanded: false
    };
  }
  const words = trimmed.split(" ").filter(Boolean);
  if (words.length >= 2 && trimmed.length >= 10) {
    return {
      status: "resolved",
      fullName: trimmed,
      originalInput: trimmed,
      wasExpanded: false
    };
  }
  const partialMatches = ALL_KNOWN_FULL_NAMES.filter(
    (name) => name.toUpperCase().includes(spacedUpper)
  );
  if (partialMatches.length === 1 && trimmed.length >= 5) {
    return {
      status: "resolved",
      fullName: partialMatches[0],
      originalInput: trimmed,
      wasExpanded: true
    };
  }
  if (partialMatches.length > 1) {
    return {
      status: "ambiguous",
      candidates: partialMatches.slice(0, 5),
      originalInput: trimmed
    };
  }
  return { status: "unclear", originalInput: trimmed };
}

// src/server/routes-student.ts
var studentRouter = Router3();
var ipResetAttempts = /* @__PURE__ */ new Map();
function isIpRateLimited(ip, maxAttempts = 12, windowMs = 15 * 60 * 1e3) {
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
async function hydrateStudentState(studentId) {
  const supabaseAdmin = requireSupabaseAdmin();
  const { data: studentRow, error: studentErr } = await supabaseAdmin.from("students").select("*").eq("id", studentId).maybeSingle();
  if (studentErr) throw new Error(studentErr.message);
  if (!studentRow) return null;
  const { data: profileRow, error: profileErr } = await supabaseAdmin.from("profiles").select("id, full_name, phone, email, avatar_url").eq("id", studentRow.profile_id).maybeSingle();
  if (profileErr) throw new Error(profileErr.message);
  if (!profileRow) return null;
  const conv = await getOrCreateStudentConversation(studentId);
  const [msgRes, subRes, payRes, bookingRes, cancelRes, sosRes, histRes, settings] = await Promise.all([
    supabaseAdmin.from("chat_messages").select("*").eq("conversation_id", conv.id).order("created_at", { ascending: true }).order("id", { ascending: true }),
    supabaseAdmin.from("subscriptions").select("*").eq("student_id", studentId).order("created_at", { ascending: false }),
    supabaseAdmin.from("payments").select("*").eq("student_id", studentId).order("created_at", { ascending: false }),
    supabaseAdmin.from("bookings").select("*").eq("student_id", studentId).order("created_at", { ascending: false }),
    supabaseAdmin.from("cancellation_requests").select("*").eq("student_id", studentId).order("created_at", { ascending: false }),
    supabaseAdmin.from("sos_alerts").select("*").eq("student_id", studentId).order("created_at", { ascending: false }),
    supabaseAdmin.from("ride_history").select("*").eq("student_id", studentId).order("completed_at", { ascending: false }),
    getPublicSettings()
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
  const now = /* @__PURE__ */ new Date();
  const activeSubscription = subList.find((s) => s.status === "active" && s.expiresAt && new Date(s.expiresAt) > now) || null;
  const paymentList = (payRes.data || []).map(mapPaymentRow);
  const bookingRows = (bookingRes.data || []).map(mapBookingRow);
  const bookingIds = bookingRows.map((b) => b.id);
  const driverIds = Array.from(
    new Set(bookingRows.map((b) => b.driverId).filter((d) => typeof d === "number"))
  );
  let otps = [];
  let driverRows = [];
  let driverProfiles = [];
  let driverDocs = [];
  let activeLocations = [];
  if (bookingIds.length > 0) {
    const [otpRes, locRes] = await Promise.all([
      supabaseAdmin.from("booking_otp").select("id, booking_id, otp_code, is_used, expires_at").in("booking_id", bookingIds),
      supabaseAdmin.from("driver_locations").select("*").in("booking_id", bookingIds).order("recorded_at", { ascending: false })
    ]);
    if (otpRes.error) throw new Error(otpRes.error.message);
    if (locRes.error) throw new Error(locRes.error.message);
    otps = otpRes.data || [];
    activeLocations = (locRes.data || []).map(mapDriverLocationRow);
  }
  if (driverIds.length > 0) {
    const [drvRes, docRes] = await Promise.all([
      supabaseAdmin.from("drivers").select("*").in("id", driverIds),
      supabaseAdmin.from("driver_documents").select("driver_id, doc_type, file_url").in("driver_id", driverIds).eq("doc_type", "profile_photo")
    ]);
    if (drvRes.error) throw new Error(drvRes.error.message);
    if (docRes.error) throw new Error(docRes.error.message);
    driverRows = drvRes.data || [];
    driverDocs = docRes.data || [];
    const drvProfileIds = Array.from(new Set(driverRows.map((d) => d.profile_id)));
    if (drvProfileIds.length > 0) {
      const { data: profs, error: profErr } = await supabaseAdmin.from("profiles").select("id, full_name, phone").in("id", drvProfileIds);
      if (profErr) throw new Error(profErr.message);
      driverProfiles = profs || [];
    }
  }
  const enrichedBookings = bookingRows.map((b) => {
    const otp = otps.find((o) => o.booking_id === b.id);
    const drv = driverRows.find((d) => d.id === b.driverId);
    const drvProf = drv ? driverProfiles.find((p) => p.id === drv.profile_id) : null;
    const drvPhoto = driverDocs.find(
      (doc) => doc.driver_id === b.driverId && doc.doc_type === "profile_photo"
    );
    const latestLoc = activeLocations.find((l) => l.bookingId === b.id) || null;
    let activeOtp = null;
    if (otp && !otp.is_used && new Date(otp.expires_at) > now) {
      const matchingCard = [...messages].reverse().find(
        (m) => m.messageType === "otp_card" && Number(m.metadataJson?.bookingId) === b.id && typeof m.metadataJson?.otpCode === "string"
      );
      const otpCode = matchingCard?.metadataJson?.otpCode || (typeof otp.otp_code === "string" ? otp.otp_code : void 0);
      if (otpCode) {
        activeOtp = { otpCode, expiresAt: otp.expires_at };
      }
    }
    return {
      ...b,
      otp: activeOtp,
      driver: drv && drvProf ? {
        id: drv.id,
        fullName: drvProf.full_name,
        phone: drvProf.phone,
        evBikeModel: drv.ev_bike_model,
        vehicleRegNumber: drv.vehicle_reg_number,
        photoUrl: drvPhoto?.file_url || null
      } : null,
      latestLocation: latestLoc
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
      createdAt: mappedStudent.createdAt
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
    settings
  };
}
studentRouter.post("/resolve-college", (req, res) => {
  const input = String(req.body?.input || "");
  const result = resolveCollegeInput(input);
  return res.json(result);
});
studentRouter.post("/register", async (req, res) => {
  let supabaseAdmin = null;
  let createdAuthUserId = null;
  let createdProfileId = null;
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
      selfieData
    } = req.body || {};
    if (!fullName?.trim() || !phone?.trim() || !email?.trim() || !collegeName?.trim() || !collegeIdNumber?.trim() || !password || !collegeIdPhotoData || !selfieData) {
      return res.status(400).json({ error: "All student registration fields and photos are required." });
    }
    const trimmedName = String(fullName).trim();
    if (trimmedName.length < 2) {
      return res.status(400).json({ error: "Full name must be at least 2 characters long." });
    }
    const trimmedCollegeId = String(collegeIdNumber).trim();
    if (trimmedCollegeId.length < 2) {
      return res.status(400).json({ error: "College ID number must be at least 2 characters long." });
    }
    const collegeResolution = resolveCollegeInput(String(collegeName));
    if (collegeResolution.status !== "resolved") {
      return res.status(400).json({
        error: "Please enter or select your complete official full college name before registering."
      });
    }
    const verifiedCollegeName = collegeResolution.fullName;
    const rawCollegeInput = String(collegeInputRaw || collegeName).trim();
    const cleanPhone = String(phone).replace(/\s+/g, "");
    if (!/^\+?[0-9]{10,14}$/.test(cleanPhone)) {
      return res.status(400).json({ error: "Please enter a valid 10-digit mobile number." });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters long." });
    }
    const [byEmailRes, byPhoneRes] = await Promise.all([
      supabaseAdmin.from("profiles").select("id").eq("email", cleanEmail).limit(1),
      supabaseAdmin.from("profiles").select("id").eq("phone", cleanPhone).limit(1)
    ]);
    if (byEmailRes.error) throw new Error(byEmailRes.error.message);
    if (byPhoneRes.error) throw new Error(byPhoneRes.error.message);
    if (byEmailRes.data && byEmailRes.data.length > 0 || byPhoneRes.data && byPhoneRes.data.length > 0) {
      return res.status(409).json({
        error: "An account with this mobile number or email address already exists. Please log in instead."
      });
    }
    const collegeIdPhotoUrl = await saveBase64Image(collegeIdPhotoData, "student_college_id");
    const selfieUrl = await saveBase64Image(selfieData, "student_selfie");
    const passwordStr = String(password);
    const passwordHash = hashPassword(passwordStr);
    const { data: authCreated, error: authCreateErr } = await supabaseAdmin.auth.admin.createUser({
      email: cleanEmail,
      password: passwordStr,
      email_confirm: true,
      user_metadata: {
        role: "student",
        full_name: trimmedName
      }
    });
    if (authCreateErr || !authCreated?.user) {
      if (authCreateErr?.message?.toLowerCase().includes("already")) {
        return res.status(409).json({
          error: "An account with this email address already exists in Supabase Auth. Please log in instead."
        });
      }
      throw new Error(authCreateErr?.message || "Failed to create Supabase Auth account.");
    }
    createdAuthUserId = authCreated.user.id;
    const { data: profile, error: profErr } = await supabaseAdmin.from("profiles").insert({
      auth_user_id: createdAuthUserId,
      uid: createdAuthUserId,
      role: "student",
      full_name: trimmedName,
      phone: cleanPhone,
      email: cleanEmail,
      password_hash: passwordHash,
      avatar_url: selfieUrl
    }).select("*").single();
    if (profErr || !profile) {
      throw new Error(profErr?.message || "Failed to create student profile.");
    }
    createdProfileId = profile.id;
    const { data: student, error: stuErr } = await supabaseAdmin.from("students").insert({
      profile_id: profile.id,
      college_name: verifiedCollegeName,
      college_input_raw: rawCollegeInput,
      college_id_number: String(collegeIdNumber).trim(),
      college_id_photo_url: collegeIdPhotoUrl,
      selfie_url: selfieUrl,
      verification_status: "pending"
    }).select("*").single();
    if (stuErr || !student) {
      throw new Error(stuErr?.message || "Failed to create student record.");
    }
    const { data: conv, error: convErr } = await supabaseAdmin.from("chat_conversations").insert({
      student_id: student.id,
      current_step: "awaiting_verification",
      state_json: {},
      unread_count: 1
    }).select("*").single();
    if (convErr || !conv) {
      throw new Error(convErr?.message || "Failed to create student conversation.");
    }
    const { error: msgErr } = await supabaseAdmin.from("chat_messages").insert([
      {
        conversation_id: conv.id,
        sender_role: "assistant",
        message_type: "text",
        content: "Welcome to UNIQRIDE! Let's create your student account. I'll guide you step by step.",
        status: "read"
      },
      {
        conversation_id: conv.id,
        sender_role: "assistant",
        message_type: "status_card",
        content: "Your registration has been submitted successfully. Your account is waiting for verification.",
        metadata_json: {
          event: "verification_pending",
          verificationStatus: "pending",
          collegeName: student.college_name,
          collegeIdNumber: student.college_id_number
        },
        status: "delivered"
      }
    ]);
    if (msgErr) throw new Error(msgErr.message);
    const finalAuthId = createdAuthUserId;
    createdAuthUserId = null;
    createdProfileId = null;
    await createNotification({
      recipientRole: "admin",
      title: "New Student Verification Request",
      body: `${profile.full_name} (${student.college_name}) registered and is awaiting document verification.`,
      eventType: "student_registered"
    });
    broadcastToAdmin("admin:refresh", { reason: "student_registered", studentId: student.id });
    const authClient = createEphemeralAuthClient();
    const { data: signInData } = await authClient.auth.signInWithPassword({
      email: cleanEmail,
      password: passwordStr
    });
    const token = signInData?.session?.access_token || signSessionToken({
      profileId: profile.id,
      role: "student",
      email: profile.email
    });
    const refreshToken = signInData?.session?.refresh_token || null;
    const state = await hydrateStudentState(student.id);
    return res.status(201).json({
      token,
      refreshToken,
      authUserId: finalAuthId,
      ...state
    });
  } catch (error) {
    if (createdProfileId && supabaseAdmin) {
      try {
        await supabaseAdmin.from("profiles").delete().eq("id", createdProfileId);
      } catch {
      }
    }
    if (createdAuthUserId && supabaseAdmin) {
      try {
        await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId);
      } catch {
      }
    }
    console.error("Student register error:", error);
    return res.status(500).json({ error: error.message || "Registration failed." });
  }
});
studentRouter.post("/login", async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { identifier, password } = req.body || {};
    if (!identifier?.trim() || !password) {
      return res.status(400).json({ error: "Phone/email and password are required." });
    }
    const clean = String(identifier).trim();
    const isEmail = clean.includes("@");
    const passwordStr = String(password);
    let query = supabaseAdmin.from("profiles").select("*").eq("role", "student");
    query = isEmail ? query.eq("email", clean.toLowerCase()) : query.eq("phone", clean.replace(/\s+/g, ""));
    const { data: profile, error: profErr } = await query.maybeSingle();
    if (profErr) throw new Error(profErr.message);
    if (!profile) {
      return res.status(401).json({ error: "Invalid phone/email or password." });
    }
    const authClient = createEphemeralAuthClient();
    let { data: signInData, error: signInErr } = await authClient.auth.signInWithPassword({
      email: profile.email,
      password: passwordStr
    });
    if (signInErr || !signInData?.session) {
      if (!profile.password_hash || !verifyPassword(passwordStr, profile.password_hash)) {
        return res.status(401).json({ error: "Invalid phone/email or password." });
      }
      const syncedAuthId = await ensureSupabaseAuthUser({
        existingAuthUserId: profile.auth_user_id,
        email: profile.email,
        password: passwordStr,
        fullName: profile.full_name,
        role: "student"
      });
      if (profile.auth_user_id !== syncedAuthId) {
        await supabaseAdmin.from("profiles").update({
          auth_user_id: syncedAuthId,
          uid: syncedAuthId,
          updated_at: (/* @__PURE__ */ new Date()).toISOString()
        }).eq("id", profile.id);
      }
      const retry = await authClient.auth.signInWithPassword({
        email: profile.email,
        password: passwordStr
      });
      signInData = retry.data;
    }
    const { data: student, error: stuErr } = await supabaseAdmin.from("students").select("id").eq("profile_id", profile.id).maybeSingle();
    if (stuErr) throw new Error(stuErr.message);
    if (!student) {
      return res.status(404).json({ error: "Student profile not found." });
    }
    await checkAndSendExpiryReminder(student.id);
    const token = signInData?.session?.access_token || signSessionToken({
      profileId: profile.id,
      role: "student",
      email: profile.email
    });
    const refreshToken = signInData?.session?.refresh_token || null;
    const state = await hydrateStudentState(student.id);
    return res.json({ token, refreshToken, ...state });
  } catch (error) {
    console.error("Student login error:", error);
    return res.status(500).json({ error: error.message || "Login failed. Please try again." });
  }
});
studentRouter.post("/forgot-password/request", async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || "unknown";
    if (isIpRateLimited(clientIp, 12, 15 * 60 * 1e3)) {
      return res.status(429).json({ error: "Too many password reset requests. Please wait 15 minutes and try again." });
    }
    const { email, phone } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanPhone = String(phone || "").replace(/\s+/g, "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "Please enter a valid registered email address." });
    }
    if (!/^\+?[0-9]{10,14}$/.test(cleanPhone)) {
      return res.status(400).json({ error: "Please enter a valid registered 10-digit mobile number." });
    }
    const { data: profile, error: profErr } = await supabaseAdmin.from("profiles").select("id, full_name, email, phone").eq("role", "student").eq("email", cleanEmail).eq("phone", cleanPhone).maybeSingle();
    if (profErr) throw new Error(profErr.message);
    if (!profile) {
      return res.status(404).json({
        error: "No registered student account matches both that email address and mobile number."
      });
    }
    const { data: student, error: stuErr } = await supabaseAdmin.from("students").select("id, college_name").eq("profile_id", profile.id).maybeSingle();
    if (stuErr) throw new Error(stuErr.message);
    if (!student) {
      return res.status(404).json({
        error: "No registered student account matches both that email address and mobile number."
      });
    }
    const fifteenMinAgoIso = new Date(Date.now() - 15 * 60 * 1e3).toISOString();
    const { data: recentRequests, error: recentErr } = await supabaseAdmin.from("password_reset_requests").select("id").eq("student_id", student.id).gte("created_at", fifteenMinAgoIso);
    if (recentErr) throw new Error(recentErr.message);
    if ((recentRequests || []).length >= 5) {
      return res.status(429).json({
        error: "Too many password reset requests for this account. Please wait 15 minutes before trying again."
      });
    }
    const requestSecret = crypto3.randomBytes(32).toString("hex");
    const clientChallengeHash = hashPassword(requestSecret);
    await supabaseAdmin.from("password_reset_requests").update({ status: "expired" }).eq("student_id", student.id).in("status", ["pending", "approved"]);
    const { data: created, error: createErr } = await supabaseAdmin.from("password_reset_requests").insert({
      student_id: student.id,
      profile_id: profile.id,
      submitted_email: cleanEmail,
      submitted_phone: cleanPhone,
      status: "pending",
      client_challenge_hash: clientChallengeHash
    }).select("*").single();
    if (createErr || !created) throw new Error(createErr?.message || "Failed to create reset request.");
    await createNotification({
      recipientRole: "admin",
      title: "Password Reset Request Submitted",
      body: `${profile.full_name} (${profile.email} \xB7 ${profile.phone}) requested a password reset approval.`,
      eventType: "password_reset_requested"
    });
    broadcastToAdmin("admin:refresh", {
      reason: "password_reset_requested",
      requestId: created.id,
      studentId: student.id
    });
    return res.status(201).json({
      ok: true,
      requestId: created.id,
      requestSecret,
      status: created.status
    });
  } catch (error) {
    console.error("Forgot password request error:", error);
    return res.status(500).json({ error: "Unable to submit password reset request right now." });
  }
});
studentRouter.post("/forgot-password/status", async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const { requestId, requestSecret, email, phone } = req.body || {};
    const idNum = Number(requestId);
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanPhone = String(phone || "").replace(/\s+/g, "");
    const cleanSecret = String(requestSecret || "").trim();
    if (!idNum || !cleanSecret || !cleanEmail || !cleanPhone) {
      return res.status(400).json({ error: "Invalid password reset status check." });
    }
    const { data: row, error } = await supabaseAdmin.from("password_reset_requests").select("*").eq("id", idNum).eq("submitted_email", cleanEmail).eq("submitted_phone", cleanPhone).maybeSingle();
    if (error) throw new Error(error.message);
    if (!row || !verifyPassword(cleanSecret, row.client_challenge_hash)) {
      return res.status(404).json({ error: "Password reset request not found." });
    }
    if (row.status === "approved" && row.approval_expires_at && new Date(row.approval_expires_at) <= /* @__PURE__ */ new Date()) {
      await supabaseAdmin.from("password_reset_requests").update({ status: "expired" }).eq("id", row.id);
      return res.json({ status: "expired" });
    }
    return res.json({
      status: row.status,
      adminNote: row.admin_note,
      approvalExpiresAt: row.approval_expires_at
    });
  } catch (error) {
    console.error("Forgot password status error:", error);
    return res.status(500).json({ error: "Failed to check password reset request status." });
  }
});
studentRouter.post("/forgot-password/complete", async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const clientIp = req.ip || req.socket.remoteAddress || "unknown";
    if (isIpRateLimited(clientIp, 12, 15 * 60 * 1e3)) {
      return res.status(429).json({ error: "Too many requests. Please wait before trying again." });
    }
    const { requestId, requestSecret, email, phone, newPassword, confirmPassword } = req.body || {};
    const idNum = Number(requestId);
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanPhone = String(phone || "").replace(/\s+/g, "");
    const cleanSecret = String(requestSecret || "").trim();
    const passwordStr = String(newPassword || "");
    const confirmStr = String(confirmPassword || "");
    if (!idNum || !cleanSecret || !cleanEmail || !cleanPhone) {
      return res.status(400).json({ error: "Valid password reset authorization is required." });
    }
    if (passwordStr.length < 6) {
      return res.status(400).json({ error: "New password must be at least 6 characters long." });
    }
    if (passwordStr !== confirmStr) {
      return res.status(400).json({ error: "New password and confirmation password do not match." });
    }
    const { data: profile, error: profErr } = await supabaseAdmin.from("profiles").select("id, auth_user_id, full_name, email").eq("role", "student").eq("email", cleanEmail).eq("phone", cleanPhone).maybeSingle();
    if (profErr) throw new Error(profErr.message);
    if (!profile) {
      return res.status(404).json({ error: "Matching registered student account not found." });
    }
    const { data: student, error: stuErr } = await supabaseAdmin.from("students").select("id").eq("profile_id", profile.id).maybeSingle();
    if (stuErr) throw new Error(stuErr.message);
    if (!student) {
      return res.status(404).json({ error: "Matching registered student account not found." });
    }
    const { data: row, error: rowErr } = await supabaseAdmin.from("password_reset_requests").select("*").eq("id", idNum).eq("student_id", student.id).eq("profile_id", profile.id).eq("submitted_email", cleanEmail).eq("submitted_phone", cleanPhone).maybeSingle();
    if (rowErr) throw new Error(rowErr.message);
    if (!row || !verifyPassword(cleanSecret, row.client_challenge_hash)) {
      return res.status(403).json({ error: "Unauthorized password reset request." });
    }
    if (row.used_at !== null || row.status === "completed") {
      return res.status(409).json({ error: "This password reset authorization has already been used." });
    }
    if (row.status !== "approved") {
      return res.status(403).json({
        error: row.status === "rejected" ? "This password reset request was rejected by Admin." : row.status === "expired" ? "This password reset request has expired. Please submit a new request." : "Admin approval is required before setting a new password."
      });
    }
    if (!row.approval_expires_at || new Date(row.approval_expires_at) <= /* @__PURE__ */ new Date()) {
      await supabaseAdmin.from("password_reset_requests").update({ status: "expired" }).eq("id", row.id);
      return res.status(410).json({
        error: "Admin approval window has expired. Please submit a new Forgot Password request."
      });
    }
    const { data: consumed, error: consumeErr } = await supabaseAdmin.from("password_reset_requests").update({ status: "completed", used_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", row.id).eq("status", "approved").is("used_at", null).select("id").maybeSingle();
    if (consumeErr) throw new Error(consumeErr.message);
    if (!consumed) {
      return res.status(409).json({ error: "This password reset authorization has already been used." });
    }
    const authUserId = await ensureSupabaseAuthUser({
      existingAuthUserId: profile.auth_user_id,
      email: profile.email,
      password: passwordStr,
      fullName: profile.full_name,
      role: "student"
    });
    const newHash = hashPassword(passwordStr);
    const { error: updateProfErr } = await supabaseAdmin.from("profiles").update({
      auth_user_id: authUserId,
      uid: authUserId,
      password_hash: newHash,
      updated_at: (/* @__PURE__ */ new Date()).toISOString()
    }).eq("id", profile.id);
    if (updateProfErr) throw new Error(updateProfErr.message);
    await appendStudentChatMessage({
      studentId: student.id,
      senderRole: "assistant",
      messageType: "status_card",
      content: "Your UNIQRIDE password has been updated successfully after Admin approval.",
      metadataJson: { event: "password_reset_completed" }
    });
    broadcastToAdmin("admin:refresh", { reason: "password_reset_completed", requestId: idNum });
    return res.json({ ok: true });
  } catch (error) {
    console.error("Forgot password complete error:", error);
    return res.status(500).json({ error: error.message || "Failed to update password." });
  }
});
studentRouter.get("/state", requireAuth("student"), async (req, res) => {
  try {
    if (!req.auth?.studentId) {
      return res.status(404).json({ error: "Student account not found." });
    }
    await checkAndSendExpiryReminder(req.auth.studentId);
    const state = await hydrateStudentState(req.auth.studentId);
    return res.json(state);
  } catch (error) {
    console.error("Student state error:", error);
    return res.status(500).json({ error: "Failed to load student chat state." });
  }
});
studentRouter.post("/chat", requireAuth("student"), async (req, res) => {
  try {
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: "Student not found." });
    const { content, messageType, metadataJson } = req.body || {};
    if (!content?.trim()) {
      return res.status(400).json({ error: "Message content cannot be empty." });
    }
    const safeMessageType = messageType === "image" ? "image" : "text";
    const userMsg = await appendStudentChatMessage({
      studentId,
      senderRole: "student",
      messageType: safeMessageType,
      content: String(content).trim(),
      metadataJson
    });
    const lower = String(content).trim().toLowerCase();
    let replyMsg = null;
    const state = await hydrateStudentState(studentId);
    if (state) {
      if (lower.includes("status") || lower.includes("verification") || lower.includes("subscription")) {
        const subText = state.activeSubscription ? `Active 28-Day EV Pass until ${new Date(state.activeSubscription.expiresAt).toLocaleDateString("en-IN")}.` : "No active subscription.";
        replyMsg = await appendStudentChatMessage({
          studentId,
          senderRole: "assistant",
          messageType: "status_card",
          content: `Account verification: ${state.student.verificationStatus.toUpperCase()}. ${subText}`,
          metadataJson: {
            event: "status_summary",
            verificationStatus: state.student.verificationStatus,
            subscriptionStatus: state.activeSubscription ? "active" : "inactive"
          }
        });
      } else if (lower.includes("help") || lower.includes("support")) {
        replyMsg = await appendStudentChatMessage({
          studentId,
          senderRole: "assistant",
          messageType: "text",
          content: "You can use the quick actions below anytime to book an EV bike (up to 7 days in advance), check your subscription or ride history, request a cancellation, or trigger SOS support."
        });
      }
    }
    return res.json({ userMsg, replyMsg });
  } catch (error) {
    console.error("Student chat error:", error);
    return res.status(500).json({ error: "Failed to send message." });
  }
});
studentRouter.post("/chat/read", requireAuth("student"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: "Student not found." });
    const conv = await getOrCreateStudentConversation(studentId);
    await supabaseAdmin.from("chat_conversations").update({ unread_count: 0 }).eq("id", conv.id);
    await supabaseAdmin.from("chat_messages").update({ status: "read" }).eq("conversation_id", conv.id).eq("sender_role", "assistant");
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: "Failed to mark messages read." });
  }
});
studentRouter.post("/payments", requireAuth("student"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: "Student not found." });
    const { data: student, error: stuErr } = await supabaseAdmin.from("students").select("id, verification_status").eq("id", studentId).maybeSingle();
    if (stuErr) throw new Error(stuErr.message);
    if (!student || student.verification_status !== "approved") {
      return res.status(403).json({
        error: "Your student verification must be approved by Admin before submitting a subscription payment."
      });
    }
    const { utrNumber, screenshotData } = req.body || {};
    const cleanUtr = String(utrNumber || "").trim().toUpperCase();
    if (!cleanUtr || cleanUtr.length < 6) {
      return res.status(400).json({ error: "Please enter a valid UTR / transaction reference number (min 6 characters)." });
    }
    if (!screenshotData) {
      return res.status(400).json({ error: "Please upload your UPI payment screenshot." });
    }
    const { data: dup, error: dupErr } = await supabaseAdmin.from("payments").select("id").eq("utr_number", cleanUtr).maybeSingle();
    if (dupErr) throw new Error(dupErr.message);
    if (dup) {
      return res.status(409).json({ error: "This UTR number has already been submitted." });
    }
    const settings = await getPublicSettings();
    const screenshotUrl = await saveBase64Image(screenshotData, "payment_proof");
    const { data: paymentRow, error: payErr } = await supabaseAdmin.from("payments").insert({
      student_id: studentId,
      amount_inr: settings.subscriptionPriceInr,
      utr_number: cleanUtr,
      screenshot_url: screenshotUrl,
      status: "pending"
    }).select("*").single();
    if (payErr || !paymentRow) throw new Error(payErr?.message || "Failed to save payment.");
    const payment = mapPaymentRow(paymentRow);
    await appendStudentChatMessage({
      studentId,
      senderRole: "student",
      messageType: "image",
      content: `Submitted UPI payment screenshot \xB7 UTR: ${cleanUtr} \xB7 Amount: \u20B9${settings.subscriptionPriceInr}`,
      metadataJson: { imageUrl: screenshotUrl, utrNumber: cleanUtr }
    });
    await appendStudentChatMessage({
      studentId,
      senderRole: "assistant",
      messageType: "status_card",
      content: `Subscription payment submitted (UTR: ${cleanUtr}). Your payment is pending Admin verification. Your 28-day EV pass will activate once verified.`,
      metadataJson: {
        event: "payment_submitted",
        paymentId: payment.id,
        utrNumber: cleanUtr,
        amountInr: payment.amountInr,
        status: "pending"
      }
    });
    await createNotification({
      recipientRole: "admin",
      title: "New Subscription Payment Submitted",
      body: `UTR ${cleanUtr} for \u20B9${settings.subscriptionPriceInr} awaiting verification.`,
      eventType: "payment_submitted"
    });
    broadcastToAdmin("admin:refresh", { reason: "payment_submitted", paymentId: payment.id });
    return res.status(201).json({ payment });
  } catch (error) {
    console.error("Payment submit error:", error);
    return res.status(500).json({ error: error.message || "Failed to submit payment." });
  }
});
studentRouter.post("/bookings", requireAuth("student"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: "Student not found." });
    const { data: student, error: stuErr } = await supabaseAdmin.from("students").select("id, verification_status").eq("id", studentId).maybeSingle();
    if (stuErr) throw new Error(stuErr.message);
    if (!student || student.verification_status !== "approved") {
      return res.status(403).json({ error: "Student account must be verified before booking rides." });
    }
    const { data: activeSub, error: subErr } = await supabaseAdmin.from("subscriptions").select("id, expires_at").eq("student_id", studentId).eq("status", "active").order("expires_at", { ascending: false }).limit(1).maybeSingle();
    if (subErr) throw new Error(subErr.message);
    if (!activeSub || !activeSub.expires_at || new Date(activeSub.expires_at) <= /* @__PURE__ */ new Date()) {
      return res.status(403).json({ error: "An active 28-day UNIQRIDE subscription is required to pre-book EV bike rides." });
    }
    const { pickupAddress, pickupLat, pickupLng, dropAddress, dropLat, dropLng, rideDate, pickupTime, vehicleType } = req.body || {};
    if (vehicleType && vehicleType !== "EV_BIKE") {
      return res.status(400).json({ error: "Only EV bikes are allowed on UNIQRIDE. No cars, autos, or petrol bikes." });
    }
    const cleanPickupAddress = String(pickupAddress || "").trim();
    const cleanDropAddress = String(dropAddress || "").trim();
    const cleanRideDate = String(rideDate || "").trim();
    const cleanPickupTime = String(pickupTime || "").trim();
    if (cleanPickupAddress.length < 2 || cleanDropAddress.length < 2 || typeof pickupLat !== "number" || !Number.isFinite(pickupLat) || pickupLat < -90 || pickupLat > 90 || typeof pickupLng !== "number" || !Number.isFinite(pickupLng) || pickupLng < -180 || pickupLng > 180 || typeof dropLat !== "number" || !Number.isFinite(dropLat) || dropLat < -90 || dropLat > 90 || typeof dropLng !== "number" || !Number.isFinite(dropLng) || dropLng < -180 || dropLng > 180 || !/^\d{4}-\d{2}-\d{2}$/.test(cleanRideDate) || !/^\d{2}:\d{2}$/.test(cleanPickupTime)) {
      return res.status(400).json({ error: "Valid pickup, destination, coordinates, ride date (YYYY-MM-DD), and pickup time (HH:MM) are required." });
    }
    const fmtIst = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
    const nowMs = Date.now();
    const todayStr = fmtIst.format(new Date(nowMs));
    const maxDateStr = fmtIst.format(new Date(nowMs + 7 * 24 * 60 * 60 * 1e3));
    if (cleanRideDate < todayStr || cleanRideDate > maxDateStr) {
      return res.status(400).json({
        error: `Pre-booking is allowed only from today (${todayStr}) up to 7 days in advance (${maxDateStr}).`
      });
    }
    const bookingCode = generateBookingCode();
    const { data: bookingRow, error: bookErr } = await supabaseAdmin.from("bookings").insert({
      booking_code: bookingCode,
      student_id: studentId,
      vehicle_type: "EV_BIKE",
      pickup_address: String(pickupAddress).trim(),
      pickup_lat: pickupLat,
      pickup_lng: pickupLng,
      drop_address: String(dropAddress).trim(),
      drop_lat: dropLat,
      drop_lng: dropLng,
      ride_date: String(rideDate),
      pickup_time: String(pickupTime),
      status: "pending_admin"
    }).select("*").single();
    if (bookErr || !bookingRow) throw new Error(bookErr?.message || "Failed to create booking.");
    const booking = mapBookingRow(bookingRow);
    await appendStudentChatMessage({
      studentId,
      senderRole: "assistant",
      messageType: "booking_summary",
      content: `Booking request submitted (${booking.bookingCode}). Awaiting Admin approval and EV bike driver assignment.`,
      metadataJson: {
        event: "booking_submitted",
        bookingId: booking.id,
        bookingCode: booking.bookingCode,
        vehicleType: "EV_BIKE",
        pickupAddress: booking.pickupAddress,
        dropAddress: booking.dropAddress,
        rideDate: booking.rideDate,
        pickupTime: booking.pickupTime,
        status: booking.status
      }
    });
    await createNotification({
      recipientRole: "admin",
      title: `New EV Bike Pre-Booking (${booking.bookingCode})`,
      body: `${booking.pickupAddress} \u2192 ${booking.dropAddress} on ${booking.rideDate} at ${booking.pickupTime}`,
      eventType: "booking_submitted"
    });
    broadcastToAdmin("admin:refresh", { reason: "booking_submitted", bookingId: booking.id });
    return res.status(201).json({ booking });
  } catch (error) {
    console.error("Create booking error:", error);
    return res.status(500).json({ error: error.message || "Failed to create booking." });
  }
});
studentRouter.post("/bookings/:id/cancel", requireAuth("student"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: "Student not found." });
    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: "Invalid booking ID." });
    }
    const { reason } = req.body || {};
    const cleanReason = String(reason || "").trim();
    if (cleanReason.length < 3) {
      return res.status(400).json({ error: "Please provide a cancellation reason (at least 3 characters)." });
    }
    const { data: bookingRow, error: bookErr } = await supabaseAdmin.from("bookings").select("*").eq("id", bookingId).eq("student_id", studentId).maybeSingle();
    if (bookErr) throw new Error(bookErr.message);
    if (!bookingRow) {
      return res.status(404).json({ error: "Booking not found." });
    }
    if (["completed", "cancelled", "rejected"].includes(bookingRow.status)) {
      return res.status(400).json({ error: `Cannot cancel a booking that is already ${bookingRow.status}.` });
    }
    const { data: existingReq, error: exErr } = await supabaseAdmin.from("cancellation_requests").select("id").eq("booking_id", bookingId).eq("status", "pending").maybeSingle();
    if (exErr) throw new Error(exErr.message);
    if (existingReq) {
      return res.status(409).json({ error: "A cancellation request for this booking is already pending Admin review." });
    }
    const { data: cancelRow, error: cancelErr } = await supabaseAdmin.from("cancellation_requests").insert({
      booking_id: bookingId,
      student_id: studentId,
      reason: String(reason).trim(),
      status: "pending"
    }).select("*").single();
    if (cancelErr || !cancelRow) throw new Error(cancelErr?.message || "Failed to submit cancellation.");
    const cancellation = mapCancellationRow(cancelRow);
    await appendStudentChatMessage({
      studentId,
      senderRole: "assistant",
      messageType: "status_card",
      content: `Cancellation request submitted for ${bookingRow.booking_code}. Waiting for Admin review.`,
      metadataJson: {
        event: "cancellation_submitted",
        bookingId,
        bookingCode: bookingRow.booking_code,
        cancellationId: cancellation.id,
        status: "pending"
      }
    });
    await createNotification({
      recipientRole: "admin",
      title: `Cancellation Request (${bookingRow.booking_code})`,
      body: `Reason: ${cancellation.reason}`,
      eventType: "cancellation_submitted"
    });
    broadcastToAdmin("admin:refresh", { reason: "cancellation_submitted", cancellationId: cancellation.id });
    return res.status(201).json({ cancellation });
  } catch (error) {
    console.error("Cancellation request error:", error);
    return res.status(500).json({ error: error.message || "Failed to submit cancellation request." });
  }
});
studentRouter.post("/sos", requireAuth("student"), async (req, res) => {
  try {
    const supabaseAdmin = requireSupabaseAdmin();
    const studentId = req.auth?.studentId;
    if (!studentId) return res.status(404).json({ error: "Student not found." });
    const { bookingId, lat, lng, message } = req.body || {};
    const settings = await getPublicSettings();
    const validCoords = typeof lat === "number" && Number.isFinite(lat) && lat >= -90 && lat <= 90 && typeof lng === "number" && Number.isFinite(lng) && lng >= -180 && lng <= 180;
    const { data: alertRow, error: sosErr } = await supabaseAdmin.from("sos_alerts").insert({
      student_id: studentId,
      booking_id: typeof bookingId === "number" && Number.isFinite(bookingId) ? bookingId : null,
      lat: validCoords ? lat : null,
      lng: validCoords ? lng : null,
      message: String(message || "Student triggered emergency SOS alert from UNIQRIDE chat.").trim(),
      emergency_contact_notified: settings.emergencyContactPhone,
      status: "active"
    }).select("*").single();
    if (sosErr || !alertRow) throw new Error(sosErr?.message || "Failed to save SOS alert.");
    const alert = mapSosAlertRow(alertRow);
    const coordText = typeof alert.lat === "number" && typeof alert.lng === "number" ? ` Location: ${alert.lat.toFixed(5)}, ${alert.lng.toFixed(5)}.` : "";
    await appendStudentChatMessage({
      studentId,
      senderRole: "assistant",
      messageType: "status_card",
      content: `SOS request confirmation: Alert #${alert.id} is ACTIVE. Admin dispatch and emergency contact (${settings.emergencyContactPhone}) have been notified.${coordText}`,
      metadataJson: {
        event: "sos_created",
        sosId: alert.id,
        status: alert.status,
        lat: alert.lat,
        lng: alert.lng,
        emergencyContact: settings.emergencyContactPhone
      }
    });
    await createNotification({
      recipientRole: "admin",
      title: `URGENT SOS ALERT #${alert.id}`,
      body: `${alert.message}${coordText}`,
      eventType: "sos_alert"
    });
    broadcastToAdmin("admin:sos", alert);
    broadcastToStudent(studentId, "student:refresh", { reason: "sos_created" });
    return res.status(201).json({ alert });
  } catch (error) {
    console.error("SOS error:", error);
    return res.status(500).json({ error: error.message || "Failed to send SOS alert." });
  }
});

// src/server/app.ts
function getAllowedCorsOrigins() {
  const origins = /* @__PURE__ */ new Set();
  const raw = [process.env.APP_URL, process.env.ALLOWED_ORIGINS, process.env.ALLOWED_ORIGIN].filter(Boolean).join(",");
  for (const item of raw.split(",")) {
    const trimmed = item.trim().replace(/\/+$/, "");
    if (trimmed && /^https?:\/\//i.test(trimmed)) {
      origins.add(trimmed);
    }
  }
  return origins;
}
function createApiApp() {
  const app = express();
  app.set("trust proxy", 1);
  if (!process.env.VERCEL) {
    ensureUploadDir();
  }
  const allowedOrigins = getAllowedCorsOrigins();
  if (allowedOrigins.size > 0) {
    app.use("/api", (req, res, next) => {
      const origin = typeof req.headers.origin === "string" ? req.headers.origin.replace(/\/+$/, "") : "";
      if (origin && allowedOrigins.has(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");
        if (req.method === "OPTIONS") {
          return res.status(204).end();
        }
      }
      return next();
    });
  }
  app.use((req, _res, next) => {
    const anyReq = req;
    if (anyReq.body !== void 0 && anyReq.readableEnded && !anyReq._body) {
      anyReq._body = true;
    }
    next();
  });
  app.use(express.json({ limit: "15mb" }));
  app.use((err, _req, res, next) => {
    if (err && typeof err === "object" && "status" in err) {
      const status = Number(err.status) || 400;
      const message = status === 413 ? "Uploaded images are too large. Please upload smaller or compressed photos." : "Invalid JSON request payload.";
      return res.status(status).json({ error: message });
    }
    return next(err);
  });
  app.get("/api/uploads/:filename", (req, res) => {
    const rawName = path3.basename(req.params.filename || "");
    const resolved = path3.resolve(UPLOAD_DIR, rawName);
    if (!resolved.startsWith(UPLOAD_DIR + path3.sep) || !fs3.existsSync(resolved)) {
      return res.status(404).json({ error: "File not found" });
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.sendFile(resolved);
  });
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", service: "UNIQRIDE", runtime: process.env.VERCEL ? "vercel" : "node" });
  });
  app.get("/api/settings/public", async (_req, res) => {
    try {
      const settings = await getPublicSettings();
      res.json(settings);
    } catch {
      res.status(500).json({ error: "Failed to load public settings" });
    }
  });
  app.use("/api/student", studentRouter);
  app.use("/api/driver", driverRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found" });
  });
  app.use((err, _req, res, _next) => {
    console.error("Unhandled API error:", err);
    if (res.headersSent) return;
    const message = err instanceof Error ? err.message : "Internal server error";
    res.status(500).json({ error: message });
  });
  return app;
}

// src/server/vercel-entry.ts
var cachedApp = null;
function getApp() {
  if (!cachedApp) {
    cachedApp = createApiApp();
  }
  return cachedApp;
}
function handler(req, res) {
  try {
    const parsedUrl = new URL(req.url || "/", "http://localhost");
    const rewrittenPath = parsedUrl.searchParams.get("__path");
    if (rewrittenPath !== null) {
      parsedUrl.searchParams.delete("__path");
      const cleanSub = rewrittenPath.replace(/^\/+/, "");
      const qs = parsedUrl.searchParams.toString();
      req.url = `/api/${cleanSub}${qs ? `?${qs}` : ""}`;
    } else if (parsedUrl.pathname === "/api/index") {
      const qs = parsedUrl.searchParams.toString();
      req.url = `/api${qs ? `?${qs}` : ""}`;
    }
    const app = getApp();
    return app(req, res);
  } catch (err) {
    console.error("Vercel API handler error:", err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : "Serverless API initialization failed"
        })
      );
    }
  }
}
export {
  handler as default
};
