import { relations } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

// 1. profiles
export const profiles = pgTable(
  'profiles',
  {
    id: serial('id').primaryKey(),
    authUserId: uuid('auth_user_id').unique(),
    uid: text('uid').unique(),
    role: text('role').notNull(), // 'student' | 'driver' | 'admin'
    fullName: text('full_name').notNull(),
    phone: text('phone').unique(),
    email: text('email').notNull().unique(),
    passwordHash: text('password_hash'),
    avatarUrl: text('avatar_url'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('profiles_role_idx').on(table.role),
    index('profiles_phone_idx').on(table.phone),
  ]
);

// 2. students
export const students = pgTable(
  'students',
  {
    id: serial('id').primaryKey(),
    profileId: integer('profile_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    collegeName: text('college_name').notNull(),
    collegeInputRaw: text('college_input_raw'),
    collegeIdNumber: text('college_id_number').notNull(),
    collegeIdPhotoUrl: text('college_id_photo_url').notNull(),
    selfieUrl: text('selfie_url').notNull(),
    verificationStatus: text('verification_status').default('pending').notNull(), // 'pending' | 'approved' | 'rejected'
    rejectionReason: text('rejection_reason'),
    verifiedBy: integer('verified_by').references(() => profiles.id),
    verifiedAt: timestamp('verified_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('students_status_idx').on(table.verificationStatus)]
);

// 3. drivers
export const drivers = pgTable(
  'drivers',
  {
    id: serial('id').primaryKey(),
    profileId: integer('profile_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    evBikeModel: text('ev_bike_model').notNull(),
    vehicleRegNumber: text('vehicle_reg_number').notNull().unique(),
    approvalStatus: text('approval_status').default('pending').notNull(), // 'pending' | 'approved' | 'rejected'
    isOnline: boolean('is_online').default(false).notNull(),
    rejectionReason: text('rejection_reason'),
    totalEarnings: integer('total_earnings').default(0).notNull(),
    totalRides: integer('total_rides').default(0).notNull(),
    approvedBy: integer('approved_by').references(() => profiles.id),
    approvedAt: timestamp('approved_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('drivers_status_online_idx').on(table.approvalStatus, table.isOnline)]
);

// 4. driver_documents
export const driverDocuments = pgTable(
  'driver_documents',
  {
    id: serial('id').primaryKey(),
    driverId: integer('driver_id')
      .references(() => drivers.id, { onDelete: 'cascade' })
      .notNull(),
    docType: text('doc_type').notNull(), // 'profile_photo' | 'driving_licence' | 'aadhaar' | 'rc_document' | 'vehicle_photo'
    fileUrl: text('file_url').notNull(),
    uploadedAt: timestamp('uploaded_at').defaultNow().notNull(),
  },
  (table) => [index('driver_docs_driver_idx').on(table.driverId)]
);

// 5. subscriptions
export const subscriptions = pgTable(
  'subscriptions',
  {
    id: serial('id').primaryKey(),
    studentId: integer('student_id')
      .references(() => students.id, { onDelete: 'cascade' })
      .notNull(),
    planName: text('plan_name').default('UNIQRIDE 28-Day EV Pass').notNull(),
    amountInr: integer('amount_inr').default(1250).notNull(),
    durationDays: integer('duration_days').default(28).notNull(),
    status: text('status').default('inactive').notNull(), // 'inactive' | 'active' | 'expired'
    startsAt: timestamp('starts_at'),
    expiresAt: timestamp('expires_at'),
    expiryReminderSent: boolean('expiry_reminder_sent').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('subscriptions_student_status_idx').on(table.studentId, table.status)]
);

// 6. payments
export const payments = pgTable(
  'payments',
  {
    id: serial('id').primaryKey(),
    studentId: integer('student_id')
      .references(() => students.id, { onDelete: 'cascade' })
      .notNull(),
    subscriptionId: integer('subscription_id').references(() => subscriptions.id),
    amountInr: integer('amount_inr').default(1250).notNull(),
    utrNumber: text('utr_number').notNull().unique(),
    screenshotUrl: text('screenshot_url').notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'approved' | 'rejected'
    adminNote: text('admin_note'),
    reviewedBy: integer('reviewed_by').references(() => profiles.id),
    reviewedAt: timestamp('reviewed_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('payments_student_status_idx').on(table.studentId, table.status)]
);

// 7. bookings
export const bookings = pgTable(
  'bookings',
  {
    id: serial('id').primaryKey(),
    bookingCode: text('booking_code').notNull().unique(),
    studentId: integer('student_id')
      .references(() => students.id, { onDelete: 'cascade' })
      .notNull(),
    driverId: integer('driver_id').references(() => drivers.id),
    vehicleType: text('vehicle_type').default('EV_BIKE').notNull(),
    pickupAddress: text('pickup_address').notNull(),
    pickupLat: doublePrecision('pickup_lat').notNull(),
    pickupLng: doublePrecision('pickup_lng').notNull(),
    dropAddress: text('drop_address').notNull(),
    dropLat: doublePrecision('drop_lat').notNull(),
    dropLng: doublePrecision('drop_lng').notNull(),
    rideDate: text('ride_date').notNull(), // YYYY-MM-DD
    pickupTime: text('pickup_time').notNull(), // HH:MM
    status: text('status').default('pending_admin').notNull(),
    // 'pending_admin' | 'driver_assigned' | 'driver_accepted' | 'driver_rejected' | 'ride_started' | 'completed' | 'cancelled' | 'rejected'
    rejectionReason: text('rejection_reason'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('bookings_student_idx').on(table.studentId),
    index('bookings_driver_idx').on(table.driverId),
    index('bookings_status_idx').on(table.status),
  ]
);

// 8. booking_otp
export const bookingOtp = pgTable(
  'booking_otp',
  {
    id: serial('id').primaryKey(),
    bookingId: integer('booking_id')
      .references(() => bookings.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    otpCode: text('otp_code'),
    otpHash: text('otp_hash'),
    attemptCount: integer('attempt_count').default(0).notNull(),
    maxAttempts: integer('max_attempts').default(5).notNull(),
    isUsed: boolean('is_used').default(false).notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    usedAt: timestamp('used_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('booking_otp_booking_idx').on(table.bookingId)]
);

// 9. driver_locations
export const driverLocations = pgTable(
  'driver_locations',
  {
    id: serial('id').primaryKey(),
    driverId: integer('driver_id')
      .references(() => drivers.id, { onDelete: 'cascade' })
      .notNull(),
    bookingId: integer('booking_id').references(() => bookings.id, { onDelete: 'cascade' }),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    heading: doublePrecision('heading'),
    accuracy: doublePrecision('accuracy'),
    recordedAt: timestamp('recorded_at').defaultNow().notNull(),
  },
  (table) => [
    index('driver_locations_driver_idx').on(table.driverId),
    index('driver_locations_booking_idx').on(table.bookingId),
  ]
);

// 10. sos_alerts
export const sosAlerts = pgTable(
  'sos_alerts',
  {
    id: serial('id').primaryKey(),
    studentId: integer('student_id')
      .references(() => students.id, { onDelete: 'cascade' })
      .notNull(),
    bookingId: integer('booking_id').references(() => bookings.id),
    lat: doublePrecision('lat'),
    lng: doublePrecision('lng'),
    message: text('message').notNull(),
    emergencyContactNotified: text('emergency_contact_notified'),
    status: text('status').default('active').notNull(), // 'active' | 'acknowledged' | 'resolved'
    resolvedBy: integer('resolved_by').references(() => profiles.id),
    resolvedAt: timestamp('resolved_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('sos_alerts_status_idx').on(table.status)]
);

// 11. cancellation_requests
export const cancellationRequests = pgTable(
  'cancellation_requests',
  {
    id: serial('id').primaryKey(),
    bookingId: integer('booking_id')
      .references(() => bookings.id, { onDelete: 'cascade' })
      .notNull(),
    studentId: integer('student_id')
      .references(() => students.id, { onDelete: 'cascade' })
      .notNull(),
    reason: text('reason').notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'approved' | 'rejected'
    adminNote: text('admin_note'),
    reviewedBy: integer('reviewed_by').references(() => profiles.id),
    reviewedAt: timestamp('reviewed_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('cancellations_status_idx').on(table.status)]
);

// 12. chat_conversations
export const chatConversations = pgTable(
  'chat_conversations',
  {
    id: serial('id').primaryKey(),
    studentId: integer('student_id')
      .references(() => students.id, { onDelete: 'cascade' })
      .unique(),
    guestSessionToken: text('guest_session_token').unique(),
    currentStep: text('current_step').default('welcome').notNull(),
    stateJson: jsonb('state_json').$type<Record<string, unknown>>().default({}).notNull(),
    unreadCount: integer('unread_count').default(0).notNull(),
    lastMessageAt: timestamp('last_message_at').defaultNow().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('chat_conv_student_idx').on(table.studentId)]
);

// 13. chat_messages
export const chatMessages = pgTable(
  'chat_messages',
  {
    id: serial('id').primaryKey(),
    conversationId: integer('conversation_id')
      .references(() => chatConversations.id, { onDelete: 'cascade' })
      .notNull(),
    senderRole: text('sender_role').notNull(), // 'assistant' | 'student' | 'system'
    messageType: text('message_type').default('text').notNull(),
    // 'text' | 'image' | 'qr_payment' | 'booking_summary' | 'otp_card' | 'live_map' | 'status_card' | 'driver_card'
    content: text('content').notNull(),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>(),
    status: text('status').default('delivered').notNull(), // 'sent' | 'delivered' | 'read'
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('chat_messages_conv_created_idx').on(table.conversationId, table.createdAt)]
);

// 14. notifications
export const notifications = pgTable(
  'notifications',
  {
    id: serial('id').primaryKey(),
    recipientProfileId: integer('recipient_profile_id').references(() => profiles.id, {
      onDelete: 'cascade',
    }),
    recipientRole: text('recipient_role').notNull(), // 'student' | 'driver' | 'admin'
    title: text('title').notNull(),
    body: text('body').notNull(),
    eventType: text('event_type').notNull(),
    isRead: boolean('is_read').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('notifications_recipient_idx').on(table.recipientProfileId, table.recipientRole)]
);

// 15. app_settings
export const appSettings = pgTable('app_settings', {
  id: serial('id').primaryKey(),
  key: text('key').notNull().unique(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 16. ride_history
export const rideHistory = pgTable(
  'ride_history',
  {
    id: serial('id').primaryKey(),
    bookingId: integer('booking_id')
      .references(() => bookings.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    studentId: integer('student_id')
      .references(() => students.id, { onDelete: 'cascade' })
      .notNull(),
    driverId: integer('driver_id')
      .references(() => drivers.id, { onDelete: 'cascade' })
      .notNull(),
    pickupAddress: text('pickup_address').notNull(),
    dropAddress: text('drop_address').notNull(),
    rideDate: text('ride_date').notNull(),
    pickupTime: text('pickup_time').notNull(),
    fareCoveredBySubscription: boolean('fare_covered_by_subscription').default(true).notNull(),
    driverPayoutInr: integer('driver_payout_inr').default(45).notNull(),
    completedAt: timestamp('completed_at').defaultNow().notNull(),
  },
  (table) => [
    index('ride_history_student_idx').on(table.studentId),
    index('ride_history_driver_idx').on(table.driverId),
  ]
);

// 17. password_reset_requests
export const passwordResetRequests = pgTable(
  'password_reset_requests',
  {
    id: serial('id').primaryKey(),
    studentId: integer('student_id')
      .references(() => students.id, { onDelete: 'cascade' })
      .notNull(),
    profileId: integer('profile_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    submittedEmail: text('submitted_email').notNull(),
    submittedPhone: text('submitted_phone').notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'approved' | 'rejected' | 'completed' | 'expired'
    clientChallengeHash: text('client_challenge_hash').notNull(),
    adminNote: text('admin_note'),
    reviewedBy: integer('reviewed_by').references(() => profiles.id),
    reviewedAt: timestamp('reviewed_at'),
    approvalExpiresAt: timestamp('approval_expires_at'),
    usedAt: timestamp('used_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('password_reset_req_student_status_idx').on(table.studentId, table.status),
    index('password_reset_req_status_created_idx').on(table.status, table.createdAt),
  ]
);

// 18. admin_credentials
export const adminCredentials = pgTable(
  'admin_credentials',
  {
    id: serial('id').primaryKey(),
    profileId: integer('profile_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    pinHash: text('pin_hash').notNull(),
    isOwner: boolean('is_owner').default(false).notNull(),
    failedAttempts: integer('failed_attempts').default(0).notNull(),
    lockedUntil: timestamp('locked_until'),
    tokenVersion: integer('token_version').default(1).notNull(),
    createdBy: integer('created_by').references(() => profiles.id),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('admin_credentials_profile_idx').on(table.profileId)]
);

// Relations
export const profilesRelations = relations(profiles, ({ one }) => ({
  student: one(students, {
    fields: [profiles.id],
    references: [students.profileId],
  }),
  driver: one(drivers, {
    fields: [profiles.id],
    references: [drivers.profileId],
  }),
}));

export const studentsRelations = relations(students, ({ one, many }) => ({
  profile: one(profiles, {
    fields: [students.profileId],
    references: [profiles.id],
  }),
  subscriptions: many(subscriptions),
  payments: many(payments),
  bookings: many(bookings),
  conversation: one(chatConversations, {
    fields: [students.id],
    references: [chatConversations.studentId],
  }),
}));

export const driversRelations = relations(drivers, ({ one, many }) => ({
  profile: one(profiles, {
    fields: [drivers.profileId],
    references: [profiles.id],
  }),
  documents: many(driverDocuments),
  bookings: many(bookings),
}));
