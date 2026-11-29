-- UNIQRIDE Supabase PostgreSQL Schema, Constraints, Functions & Row Level Security (RLS) Migration
-- Audited & Hardened Version — Review in staging before running in Supabase SQL Editor or `supabase db push`.
-- IMPORTANT: Never expose `service_role` keys to browser clients.

BEGIN;

-- ============================================================================
-- 0. EXTENSIONS
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. TABLES, CONSTRAINTS & INDEXES (18 TABLES)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.profiles (
  id SERIAL PRIMARY KEY,
  auth_user_id UUID UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL,
  uid TEXT UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('student', 'driver', 'admin')),
  full_name TEXT NOT NULL CHECK (length(trim(full_name)) >= 2),
  phone TEXT UNIQUE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT, -- Legacy server-only column; SELECT revoked from anon/authenticated
  avatar_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS auth_user_id UUID UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS uid TEXT UNIQUE;
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.profiles
  ALTER COLUMN password_hash DROP NOT NULL;
CREATE INDEX IF NOT EXISTS profiles_role_idx ON public.profiles(role);
CREATE INDEX IF NOT EXISTS profiles_phone_idx ON public.profiles(phone);
CREATE INDEX IF NOT EXISTS profiles_auth_user_idx ON public.profiles(auth_user_id);

-- Server-only admin credential metadata (RLS enabled with NO client policies; privileges revoked)
CREATE TABLE IF NOT EXISTS public.admin_credentials (
  id SERIAL PRIMARY KEY,
  profile_id INTEGER NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  pin_hash TEXT NOT NULL,
  is_owner BOOLEAN NOT NULL DEFAULT FALSE,
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until TIMESTAMPTZ,
  token_version INTEGER NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  created_by INTEGER REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS admin_credentials_profile_idx ON public.admin_credentials(profile_id);
CREATE INDEX IF NOT EXISTS admin_credentials_created_by_idx ON public.admin_credentials(created_by);

CREATE TABLE IF NOT EXISTS public.students (
  id SERIAL PRIMARY KEY,
  profile_id INTEGER NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  college_name TEXT NOT NULL CHECK (length(trim(college_name)) >= 2),
  college_input_raw TEXT,
  college_id_number TEXT NOT NULL CHECK (length(trim(college_id_number)) >= 2),
  college_id_photo_url TEXT NOT NULL,
  selfie_url TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending', 'approved', 'rejected')),
  rejection_reason TEXT,
  verified_by INTEGER REFERENCES public.profiles(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS students_status_idx ON public.students(verification_status);
CREATE INDEX IF NOT EXISTS students_verified_by_idx ON public.students(verified_by);

CREATE TABLE IF NOT EXISTS public.drivers (
  id SERIAL PRIMARY KEY,
  profile_id INTEGER NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  ev_bike_model TEXT NOT NULL CHECK (length(trim(ev_bike_model)) >= 2),
  vehicle_reg_number TEXT NOT NULL UNIQUE CHECK (length(trim(vehicle_reg_number)) >= 4),
  approval_status TEXT NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  rejection_reason TEXT,
  total_earnings INTEGER NOT NULL DEFAULT 0 CHECK (total_earnings >= 0),
  total_rides INTEGER NOT NULL DEFAULT 0 CHECK (total_rides >= 0),
  approved_by INTEGER REFERENCES public.profiles(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS drivers_status_online_idx ON public.drivers(approval_status, is_online);
CREATE INDEX IF NOT EXISTS drivers_approved_by_idx ON public.drivers(approved_by);

CREATE TABLE IF NOT EXISTS public.driver_documents (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES public.drivers(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('profile_photo', 'driving_licence', 'aadhaar', 'rc_document', 'vehicle_photo')),
  file_url TEXT NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT driver_documents_driver_doc_type_uniq UNIQUE (driver_id, doc_type)
);
CREATE INDEX IF NOT EXISTS driver_docs_driver_idx ON public.driver_documents(driver_id);

CREATE TABLE IF NOT EXISTS public.subscriptions (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  plan_name TEXT NOT NULL DEFAULT 'UNIQRIDE 28-Day EV Pass',
  amount_inr INTEGER NOT NULL DEFAULT 1250 CHECK (amount_inr > 0),
  duration_days INTEGER NOT NULL DEFAULT 28 CHECK (duration_days > 0),
  status TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('inactive', 'active', 'expired')),
  starts_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  expiry_reminder_sent BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT subscriptions_window_chk CHECK (starts_at IS NULL OR expires_at IS NULL OR expires_at > starts_at)
);
CREATE INDEX IF NOT EXISTS subscriptions_student_status_idx ON public.subscriptions(student_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_one_active_per_student_uidx
  ON public.subscriptions(student_id)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS public.payments (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  subscription_id INTEGER REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  amount_inr INTEGER NOT NULL DEFAULT 1250 CHECK (amount_inr > 0),
  utr_number TEXT NOT NULL UNIQUE CHECK (length(trim(utr_number)) >= 6),
  screenshot_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  admin_note TEXT,
  reviewed_by INTEGER REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS payments_student_status_idx ON public.payments(student_id, status);
CREATE INDEX IF NOT EXISTS payments_subscription_idx ON public.payments(subscription_id);
CREATE INDEX IF NOT EXISTS payments_reviewed_by_idx ON public.payments(reviewed_by);

CREATE TABLE IF NOT EXISTS public.bookings (
  id SERIAL PRIMARY KEY,
  booking_code TEXT NOT NULL UNIQUE,
  student_id INTEGER NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  driver_id INTEGER REFERENCES public.drivers(id) ON DELETE SET NULL,
  vehicle_type TEXT NOT NULL DEFAULT 'EV_BIKE' CHECK (vehicle_type = 'EV_BIKE'),
  pickup_address TEXT NOT NULL CHECK (length(trim(pickup_address)) >= 2),
  pickup_lat DOUBLE PRECISION NOT NULL CHECK (pickup_lat BETWEEN -90 AND 90),
  pickup_lng DOUBLE PRECISION NOT NULL CHECK (pickup_lng BETWEEN -180 AND 180),
  drop_address TEXT NOT NULL CHECK (length(trim(drop_address)) >= 2),
  drop_lat DOUBLE PRECISION NOT NULL CHECK (drop_lat BETWEEN -90 AND 90),
  drop_lng DOUBLE PRECISION NOT NULL CHECK (drop_lng BETWEEN -180 AND 180),
  ride_date TEXT NOT NULL CHECK (ride_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  pickup_time TEXT NOT NULL CHECK (pickup_time ~ '^[0-9]{2}:[0-9]{2}$'),
  status TEXT NOT NULL DEFAULT 'pending_admin' CHECK (
    status IN (
      'pending_admin',
      'driver_assigned',
      'driver_accepted',
      'driver_rejected',
      'ride_started',
      'completed',
      'cancelled',
      'rejected'
    )
  ),
  rejection_reason TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bookings_student_idx ON public.bookings(student_id);
CREATE INDEX IF NOT EXISTS bookings_driver_idx ON public.bookings(driver_id);
CREATE INDEX IF NOT EXISTS bookings_status_idx ON public.bookings(status);

CREATE TABLE IF NOT EXISTS public.booking_otp (
  id SERIAL PRIMARY KEY,
  booking_id INTEGER NOT NULL UNIQUE REFERENCES public.bookings(id) ON DELETE CASCADE,
  otp_code TEXT CHECK (otp_code IS NULL OR otp_code ~ '^[0-9]{4}$'),
  otp_hash TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  is_used BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT booking_otp_secret_chk CHECK (otp_code IS NOT NULL OR otp_hash IS NOT NULL)
);
ALTER TABLE public.booking_otp ADD COLUMN IF NOT EXISTS otp_hash TEXT;
ALTER TABLE public.booking_otp ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.booking_otp ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 5;
ALTER TABLE public.booking_otp ALTER COLUMN otp_code DROP NOT NULL;
CREATE INDEX IF NOT EXISTS booking_otp_booking_idx ON public.booking_otp(booking_id);

CREATE TABLE IF NOT EXISTS public.driver_locations (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES public.drivers(id) ON DELETE CASCADE,
  booking_id INTEGER REFERENCES public.bookings(id) ON DELETE CASCADE,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  heading DOUBLE PRECISION,
  accuracy DOUBLE PRECISION CHECK (accuracy IS NULL OR accuracy >= 0),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS driver_locations_driver_idx ON public.driver_locations(driver_id);
CREATE INDEX IF NOT EXISTS driver_locations_booking_idx ON public.driver_locations(booking_id);

CREATE TABLE IF NOT EXISTS public.sos_alerts (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  booking_id INTEGER REFERENCES public.bookings(id) ON DELETE SET NULL,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  message TEXT NOT NULL CHECK (length(trim(message)) >= 1),
  emergency_contact_notified TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'acknowledged', 'resolved')),
  resolved_by INTEGER REFERENCES public.profiles(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT sos_alerts_coords_chk CHECK (
    (lat IS NULL AND lng IS NULL) OR (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180)
  )
);
CREATE INDEX IF NOT EXISTS sos_alerts_status_idx ON public.sos_alerts(status);
CREATE INDEX IF NOT EXISTS sos_alerts_student_idx ON public.sos_alerts(student_id);
CREATE INDEX IF NOT EXISTS sos_alerts_booking_idx ON public.sos_alerts(booking_id);
CREATE INDEX IF NOT EXISTS sos_alerts_resolved_by_idx ON public.sos_alerts(resolved_by);

CREATE TABLE IF NOT EXISTS public.cancellation_requests (
  id SERIAL PRIMARY KEY,
  booking_id INTEGER NOT NULL REFERENCES public.bookings(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 3),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  admin_note TEXT,
  reviewed_by INTEGER REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS cancellations_status_idx ON public.cancellation_requests(status);
CREATE INDEX IF NOT EXISTS cancellations_booking_idx ON public.cancellation_requests(booking_id);
CREATE INDEX IF NOT EXISTS cancellations_student_idx ON public.cancellation_requests(student_id);
CREATE INDEX IF NOT EXISTS cancellations_reviewed_by_idx ON public.cancellation_requests(reviewed_by);
CREATE UNIQUE INDEX IF NOT EXISTS cancellations_one_pending_per_booking_uidx
  ON public.cancellation_requests(booking_id)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.chat_conversations (
  id SERIAL PRIMARY KEY,
  student_id INTEGER UNIQUE REFERENCES public.students(id) ON DELETE CASCADE,
  guest_session_token TEXT UNIQUE,
  current_step TEXT NOT NULL DEFAULT 'welcome',
  state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  unread_count INTEGER NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chat_conv_owner_chk CHECK (student_id IS NOT NULL OR guest_session_token IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS chat_conv_student_idx ON public.chat_conversations(student_id);

CREATE TABLE IF NOT EXISTS public.chat_messages (
  id SERIAL PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES public.chat_conversations(id) ON DELETE CASCADE,
  sender_role TEXT NOT NULL CHECK (sender_role IN ('assistant', 'student', 'system')),
  message_type TEXT NOT NULL DEFAULT 'text' CHECK (
    message_type IN ('text', 'image', 'qr_payment', 'booking_summary', 'otp_card', 'live_map', 'status_card', 'driver_card')
  ),
  content TEXT NOT NULL,
  metadata_json JSONB,
  status TEXT NOT NULL DEFAULT 'delivered' CHECK (status IN ('sent', 'delivered', 'read')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS chat_messages_conv_created_idx ON public.chat_messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS public.notifications (
  id SERIAL PRIMARY KEY,
  recipient_profile_id INTEGER REFERENCES public.profiles(id) ON DELETE CASCADE,
  recipient_role TEXT NOT NULL CHECK (recipient_role IN ('student', 'driver', 'admin')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  event_type TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS notifications_recipient_idx ON public.notifications(recipient_profile_id, recipient_role);

CREATE TABLE IF NOT EXISTS public.app_settings (
  id SERIAL PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.ride_history (
  id SERIAL PRIMARY KEY,
  booking_id INTEGER NOT NULL UNIQUE REFERENCES public.bookings(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  driver_id INTEGER NOT NULL REFERENCES public.drivers(id) ON DELETE CASCADE,
  pickup_address TEXT NOT NULL,
  drop_address TEXT NOT NULL,
  ride_date TEXT NOT NULL,
  pickup_time TEXT NOT NULL,
  fare_covered_by_subscription BOOLEAN NOT NULL DEFAULT TRUE,
  driver_payout_inr INTEGER NOT NULL DEFAULT 45 CHECK (driver_payout_inr >= 0),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ride_history_student_idx ON public.ride_history(student_id);
CREATE INDEX IF NOT EXISTS ride_history_driver_idx ON public.ride_history(driver_id);

CREATE TABLE IF NOT EXISTS public.password_reset_requests (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  profile_id INTEGER NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  submitted_email TEXT NOT NULL,
  submitted_phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'completed', 'expired')),
  client_challenge_hash TEXT NOT NULL,
  admin_note TEXT,
  reviewed_by INTEGER REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  approval_expires_at TIMESTAMPTZ,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS password_reset_req_student_status_idx ON public.password_reset_requests(student_id, status);
CREATE INDEX IF NOT EXISTS password_reset_req_status_created_idx ON public.password_reset_requests(status, created_at);
CREATE INDEX IF NOT EXISTS password_reset_req_profile_idx ON public.password_reset_requests(profile_id);
CREATE INDEX IF NOT EXISTS password_reset_req_reviewed_by_idx ON public.password_reset_requests(reviewed_by);

-- ============================================================================
-- 2. SECURITY DEFINER HELPER FUNCTIONS FOR RLS (NON-RECURSIVE)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.current_profile_id()
RETURNS INTEGER
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
  SELECT id
  FROM public.profiles
  WHERE auth_user_id IS NOT NULL
    AND auth_user_id = auth.uid()
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_profile_role()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
  SELECT role
  FROM public.profiles
  WHERE auth_user_id IS NOT NULL
    AND auth_user_id = auth.uid()
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_student_id()
RETURNS INTEGER
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
  SELECT s.id
  FROM public.students s
  JOIN public.profiles p ON p.id = s.profile_id
  WHERE p.auth_user_id IS NOT NULL
    AND p.auth_user_id = auth.uid()
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_driver_id()
RETURNS INTEGER
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
  SELECT d.id
  FROM public.drivers d
  JOIN public.profiles p ON p.id = d.profile_id
  WHERE p.auth_user_id IS NOT NULL
    AND p.auth_user_id = auth.uid()
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    JOIN public.admin_credentials ac ON ac.profile_id = p.id
    WHERE p.auth_user_id IS NOT NULL
      AND p.auth_user_id = auth.uid()
      AND p.role = 'admin'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_auth_email_confirmed()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM auth.users u
    WHERE u.id = auth.uid()
      AND u.email_confirmed_at IS NOT NULL
  );
$$;

CREATE OR REPLACE FUNCTION public.is_approved_student(p_student_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.students s
    WHERE s.id = p_student_id
      AND s.verification_status = 'approved'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_approved_driver(p_driver_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.drivers d
    WHERE d.id = p_driver_id
      AND d.approval_status = 'approved'
  );
$$;

CREATE OR REPLACE FUNCTION public.has_active_subscription(p_student_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.students s
    JOIN public.subscriptions sub ON sub.student_id = s.id
    WHERE s.id = p_student_id
      AND s.verification_status = 'approved'
      AND sub.status = 'active'
      AND sub.expires_at IS NOT NULL
      AND sub.expires_at > NOW()
  );
$$;

REVOKE ALL ON FUNCTION public.current_profile_id() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_profile_role() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_student_id() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_driver_id() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_auth_email_confirmed() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_approved_student(INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_approved_driver(INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.has_active_subscription(INTEGER) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.current_profile_id() TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_profile_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_student_id() TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_driver_id() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_auth_email_confirmed() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_approved_student(INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_approved_driver(INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.has_active_subscription(INTEGER) TO authenticated;

-- ============================================================================
-- 3. IMMUTABILITY & UPDATED_AT TRIGGERS (PREVENTS RECURSIVE RLS & PRIVILEGE ESCALATION)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_touch_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_touch_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS trg_admin_credentials_touch_updated_at ON public.admin_credentials;
CREATE TRIGGER trg_admin_credentials_touch_updated_at
  BEFORE UPDATE ON public.admin_credentials
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS trg_app_settings_touch_updated_at ON public.app_settings;
CREATE TRIGGER trg_app_settings_touch_updated_at
  BEFORE UPDATE ON public.app_settings
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- Prevent browser clients from mutating profile role, id, auth_user_id, uid, or password_hash
CREATE OR REPLACE FUNCTION public.guard_profile_immutable_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role') OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.auth_user_id IS DISTINCT FROM OLD.auth_user_id
     OR NEW.uid IS DISTINCT FROM OLD.uid
     OR NEW.role IS DISTINCT FROM OLD.role
     OR NEW.email IS DISTINCT FROM OLD.email
     OR NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
    RAISE EXCEPTION 'Protected profile fields cannot be modified by client'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_guard_immutable ON public.profiles;
CREATE TRIGGER trg_profiles_guard_immutable
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_immutable_columns();

-- Drivers can only toggle `is_online` directly; earnings/rides/approval remain server/RPC-controlled
CREATE OR REPLACE FUNCTION public.guard_driver_immutable_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role') OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.profile_id IS DISTINCT FROM OLD.profile_id
     OR NEW.ev_bike_model IS DISTINCT FROM OLD.ev_bike_model
     OR NEW.vehicle_reg_number IS DISTINCT FROM OLD.vehicle_reg_number
     OR NEW.approval_status IS DISTINCT FROM OLD.approval_status
     OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
     OR NEW.total_earnings IS DISTINCT FROM OLD.total_earnings
     OR NEW.total_rides IS DISTINCT FROM OLD.total_rides
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
     OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
    RAISE EXCEPTION 'Drivers may only update online availability'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.approval_status <> 'approved' THEN
    RAISE EXCEPTION 'Only approved drivers can update availability'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_drivers_guard_immutable ON public.drivers;
CREATE TRIGGER trg_drivers_guard_immutable
  BEFORE UPDATE ON public.drivers
  FOR EACH ROW EXECUTE FUNCTION public.guard_driver_immutable_columns();

-- Prevent students from reassigning chat_conversations.student_id or guest_session_token
CREATE OR REPLACE FUNCTION public.guard_chat_conversation_owner()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role') OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.guest_session_token IS DISTINCT FROM OLD.guest_session_token THEN
    RAISE EXCEPTION 'Conversation ownership cannot be changed'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_chat_conv_guard_owner ON public.chat_conversations;
CREATE TRIGGER trg_chat_conv_guard_owner
  BEFORE UPDATE ON public.chat_conversations
  FOR EACH ROW EXECUTE FUNCTION public.guard_chat_conversation_owner();

-- Students may only mark messages as 'read' (cannot alter message content, role, or metadata)
CREATE OR REPLACE FUNCTION public.guard_chat_message_read_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role') OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
     OR NEW.sender_role IS DISTINCT FROM OLD.sender_role
     OR NEW.message_type IS DISTINCT FROM OLD.message_type
     OR NEW.content IS DISTINCT FROM OLD.content
     OR NEW.metadata_json IS DISTINCT FROM OLD.metadata_json
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.status <> 'read' THEN
    RAISE EXCEPTION 'Only marking messages as read is permitted'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_chat_messages_guard_read ON public.chat_messages;
CREATE TRIGGER trg_chat_messages_guard_read
  BEFORE UPDATE ON public.chat_messages
  FOR EACH ROW EXECUTE FUNCTION public.guard_chat_message_read_only();

-- Recipients may only mark notifications as read (cannot alter title, body, event_type, or recipient)
CREATE OR REPLACE FUNCTION public.guard_notification_read_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role') OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.recipient_profile_id IS DISTINCT FROM OLD.recipient_profile_id
     OR NEW.recipient_role IS DISTINCT FROM OLD.recipient_role
     OR NEW.title IS DISTINCT FROM OLD.title
     OR NEW.body IS DISTINCT FROM OLD.body
     OR NEW.event_type IS DISTINCT FROM OLD.event_type
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Only notification read status may be updated'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notifications_guard_read ON public.notifications;
CREATE TRIGGER trg_notifications_guard_read
  BEFORE UPDATE ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.guard_notification_read_only();

-- ============================================================================
-- 4. ENABLE ROW LEVEL SECURITY ON ALL 18 TABLES (DEFAULT DENY)
-- ============================================================================

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.driver_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.booking_otp ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.driver_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sos_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cancellation_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ride_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.password_reset_requests ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- 5. TABLE, COLUMN & SEQUENCE PERMISSIONS (POSTGRES GRANTS)
-- ============================================================================

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- Revoke all default table/sequence access from anon & authenticated first
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- Service role retains full access for server-side backend operations
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- Sequence access for authenticated SERIAL inserts (excluding admin_credentials_id_seq)
GRANT USAGE, SELECT ON SEQUENCE public.profiles_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.students_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.drivers_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.driver_documents_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.subscriptions_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.payments_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.bookings_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.driver_locations_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.sos_alerts_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.cancellation_requests_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.chat_conversations_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.chat_messages_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.notifications_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.app_settings_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.ride_history_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.password_reset_requests_id_seq TO authenticated;

-- Explicitly ensure admin_credentials & its sequence are NEVER accessible to browser clients
REVOKE ALL ON TABLE public.admin_credentials FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.admin_credentials_id_seq FROM PUBLIC, anon, authenticated;

-- Column-level grants on profiles so password_hash is never selectable or writable by browser clients
GRANT SELECT (id, auth_user_id, uid, role, full_name, phone, email, avatar_url, created_at, updated_at)
  ON public.profiles TO authenticated;
GRANT INSERT (auth_user_id, uid, role, full_name, phone, email, avatar_url)
  ON public.profiles TO authenticated;
GRANT UPDATE (full_name, phone, avatar_url, updated_at)
  ON public.profiles TO authenticated;

-- Public read-only grant on app_settings (further filtered by RLS allowlist)
GRANT SELECT ON public.app_settings TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.app_settings TO authenticated;

-- Authenticated table grants (enforced by RLS + triggers + RPCs)
GRANT SELECT, INSERT, UPDATE ON public.students TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.drivers TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.driver_documents TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.subscriptions TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.payments TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.bookings TO authenticated;
-- Explicitly revoke all table & sequence privileges on booking_otp before granting non-secret columns only.
-- Direct INSERT/UPDATE/DELETE remain revoked so otp_hash, otp_code, and verification state can ONLY be mutated
-- via server service_role or SECURITY DEFINER RPCs (store_booking_otp, verify_booking_otp_server, driver_respond_booking, driver_verify_booking_otp).
REVOKE ALL ON TABLE public.booking_otp FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.booking_otp_id_seq FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, booking_id, is_used, expires_at, used_at, created_at)
  ON public.booking_otp TO authenticated;
GRANT SELECT, INSERT ON public.driver_locations TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.sos_alerts TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.cancellation_requests TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.chat_conversations TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.chat_messages TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.notifications TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ride_history TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.password_reset_requests TO authenticated;

-- ============================================================================
-- 6. RLS POLICIES (LEAST PRIVILEGE, ZERO RECURSION)
-- ============================================================================

-- profiles
DROP POLICY IF EXISTS "profiles_select_own_or_admin" ON public.profiles;
CREATE POLICY "profiles_select_own_or_admin"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (auth_user_id = auth.uid() OR public.is_admin());

DROP POLICY IF EXISTS "profiles_insert_self_non_admin" ON public.profiles;
CREATE POLICY "profiles_insert_self_non_admin"
  ON public.profiles FOR INSERT
  TO authenticated
  WITH CHECK (
    auth_user_id = auth.uid()
    AND role IN ('student', 'driver')
    AND password_hash IS NULL
    AND lower(email) = lower(COALESCE(auth.jwt() ->> 'email', ''))
    AND public.is_auth_email_confirmed()
  );

DROP POLICY IF EXISTS "profiles_update_own_or_admin" ON public.profiles;
CREATE POLICY "profiles_update_own_or_admin"
  ON public.profiles FOR UPDATE
  TO authenticated
  USING (auth_user_id = auth.uid() OR public.is_admin())
  WITH CHECK (auth_user_id = auth.uid() OR public.is_admin());

-- admin_credentials: deliberately ZERO policies (never exposed to browser clients)

-- students
DROP POLICY IF EXISTS "students_select_own_or_admin" ON public.students;
CREATE POLICY "students_select_own_or_admin"
  ON public.students FOR SELECT
  TO authenticated
  USING (profile_id = public.current_profile_id() OR public.is_admin());

DROP POLICY IF EXISTS "students_insert_own_pending" ON public.students;
CREATE POLICY "students_insert_own_pending"
  ON public.students FOR INSERT
  TO authenticated
  WITH CHECK (
    profile_id = public.current_profile_id()
    AND public.current_profile_role() = 'student'
    AND verification_status = 'pending'
    AND rejection_reason IS NULL
    AND verified_by IS NULL
    AND verified_at IS NULL
  );

DROP POLICY IF EXISTS "students_update_admin_only" ON public.students;
CREATE POLICY "students_update_admin_only"
  ON public.students FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- drivers
DROP POLICY IF EXISTS "drivers_select_own_assigned_or_admin" ON public.drivers;
CREATE POLICY "drivers_select_own_assigned_or_admin"
  ON public.drivers FOR SELECT
  TO authenticated
  USING (
    profile_id = public.current_profile_id()
    OR public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.bookings b
      WHERE b.driver_id = drivers.id
        AND b.student_id = public.current_student_id()
        AND b.status IN ('driver_assigned', 'driver_accepted', 'ride_started')
    )
  );

DROP POLICY IF EXISTS "drivers_insert_own_pending" ON public.drivers;
CREATE POLICY "drivers_insert_own_pending"
  ON public.drivers FOR INSERT
  TO authenticated
  WITH CHECK (
    profile_id = public.current_profile_id()
    AND public.current_profile_role() = 'driver'
    AND approval_status = 'pending'
    AND is_online = FALSE
    AND rejection_reason IS NULL
    AND total_earnings = 0
    AND total_rides = 0
    AND approved_by IS NULL
    AND approved_at IS NULL
  );

DROP POLICY IF EXISTS "drivers_update_own_online_or_admin" ON public.drivers;
CREATE POLICY "drivers_update_own_online_or_admin"
  ON public.drivers FOR UPDATE
  TO authenticated
  USING (
    (profile_id = public.current_profile_id() AND approval_status = 'approved')
    OR public.is_admin()
  )
  WITH CHECK (
    public.is_admin()
    OR (profile_id = public.current_profile_id() AND approval_status = 'approved')
  );

-- driver_documents: driver owns docs; assigned student may only view profile_photo; admins manage all
DROP POLICY IF EXISTS "driver_docs_select_own_assigned_photo_or_admin" ON public.driver_documents;
CREATE POLICY "driver_docs_select_own_assigned_photo_or_admin"
  ON public.driver_documents FOR SELECT
  TO authenticated
  USING (
    driver_id = public.current_driver_id()
    OR public.is_admin()
    OR (
      doc_type = 'profile_photo'
      AND EXISTS (
        SELECT 1 FROM public.bookings b
        WHERE b.driver_id = driver_documents.driver_id
          AND b.student_id = public.current_student_id()
          AND b.status IN ('driver_assigned', 'driver_accepted', 'ride_started')
      )
    )
  );

DROP POLICY IF EXISTS "driver_docs_insert_own" ON public.driver_documents;
CREATE POLICY "driver_docs_insert_own"
  ON public.driver_documents FOR INSERT
  TO authenticated
  WITH CHECK (driver_id = public.current_driver_id());

DROP POLICY IF EXISTS "driver_docs_delete_admin_only" ON public.driver_documents;
CREATE POLICY "driver_docs_delete_admin_only"
  ON public.driver_documents FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- subscriptions: student reads own; admins manage
DROP POLICY IF EXISTS "subscriptions_select_own_or_admin" ON public.subscriptions;
CREATE POLICY "subscriptions_select_own_or_admin"
  ON public.subscriptions FOR SELECT
  TO authenticated
  USING (student_id = public.current_student_id() OR public.is_admin());

DROP POLICY IF EXISTS "subscriptions_insert_admin_only" ON public.subscriptions;
CREATE POLICY "subscriptions_insert_admin_only"
  ON public.subscriptions FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "subscriptions_update_admin_only" ON public.subscriptions;
CREATE POLICY "subscriptions_update_admin_only"
  ON public.subscriptions FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "subscriptions_delete_admin_only" ON public.subscriptions;
CREATE POLICY "subscriptions_delete_admin_only"
  ON public.subscriptions FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- payments: approved student reads own & inserts pending payment; admins review/approve
DROP POLICY IF EXISTS "payments_select_own_or_admin" ON public.payments;
CREATE POLICY "payments_select_own_or_admin"
  ON public.payments FOR SELECT
  TO authenticated
  USING (student_id = public.current_student_id() OR public.is_admin());

DROP POLICY IF EXISTS "payments_insert_own_pending" ON public.payments;
CREATE POLICY "payments_insert_own_pending"
  ON public.payments FOR INSERT
  TO authenticated
  WITH CHECK (
    student_id = public.current_student_id()
    AND public.is_approved_student(student_id)
    AND status = 'pending'
    AND subscription_id IS NULL
    AND admin_note IS NULL
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
  );

DROP POLICY IF EXISTS "payments_update_admin_only" ON public.payments;
CREATE POLICY "payments_update_admin_only"
  ON public.payments FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- bookings: participant/admin reads; subscribed approved student inserts pending_admin;
-- direct UPDATE restricted to admin (drivers transition state solely via SECURITY DEFINER RPCs)
DROP POLICY IF EXISTS "bookings_select_participant_or_admin" ON public.bookings;
CREATE POLICY "bookings_select_participant_or_admin"
  ON public.bookings FOR SELECT
  TO authenticated
  USING (
    student_id = public.current_student_id()
    OR driver_id = public.current_driver_id()
    OR public.is_admin()
  );

DROP POLICY IF EXISTS "bookings_insert_student_pending" ON public.bookings;
CREATE POLICY "bookings_insert_student_pending"
  ON public.bookings FOR INSERT
  TO authenticated
  WITH CHECK (
    student_id = public.current_student_id()
    AND public.has_active_subscription(student_id)
    AND status = 'pending_admin'
    AND driver_id IS NULL
    AND vehicle_type = 'EV_BIKE'
    AND rejection_reason IS NULL
    AND started_at IS NULL
    AND completed_at IS NULL
  );

DROP POLICY IF EXISTS "bookings_update_admin_only" ON public.bookings;
CREATE POLICY "bookings_update_admin_only"
  ON public.bookings FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- booking_otp: ONLY owning student and admin can SELECT metadata columns;
-- all INSERT/UPDATE/DELETE remain denied to browser clients (server service_role & SECURITY DEFINER RPCs handle OTP lifecycle)
DROP POLICY IF EXISTS "booking_otp_select_student_or_admin" ON public.booking_otp;
CREATE POLICY "booking_otp_select_student_or_admin"
  ON public.booking_otp FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.bookings b
      WHERE b.id = booking_otp.booking_id
        AND b.student_id = public.current_student_id()
    )
  );

DROP POLICY IF EXISTS "booking_otp_insert_admin_only" ON public.booking_otp;
DROP POLICY IF EXISTS "booking_otp_update_admin_only" ON public.booking_otp;

-- driver_locations: approved driver inserts for self & own active ride; student tracks own active ride; admin reads all
DROP POLICY IF EXISTS "driver_locations_select_participant_or_admin" ON public.driver_locations;
CREATE POLICY "driver_locations_select_participant_or_admin"
  ON public.driver_locations FOR SELECT
  TO authenticated
  USING (
    driver_id = public.current_driver_id()
    OR public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.bookings b
      WHERE b.id = driver_locations.booking_id
        AND b.student_id = public.current_student_id()
        AND b.status IN ('driver_accepted', 'ride_started')
    )
  );

DROP POLICY IF EXISTS "driver_locations_insert_own_approved" ON public.driver_locations;
CREATE POLICY "driver_locations_insert_own_approved"
  ON public.driver_locations FOR INSERT
  TO authenticated
  WITH CHECK (
    driver_id = public.current_driver_id()
    AND public.is_approved_driver(driver_id)
    AND (
      booking_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.bookings b
        WHERE b.id = driver_locations.booking_id
          AND b.driver_id = public.current_driver_id()
          AND b.status = 'ride_started'
      )
    )
  );

-- sos_alerts: student inserts/reads own (and only for own booking if provided); admins read/resolve
DROP POLICY IF EXISTS "sos_select_own_or_admin" ON public.sos_alerts;
CREATE POLICY "sos_select_own_or_admin"
  ON public.sos_alerts FOR SELECT
  TO authenticated
  USING (student_id = public.current_student_id() OR public.is_admin());

DROP POLICY IF EXISTS "sos_insert_own_active" ON public.sos_alerts;
CREATE POLICY "sos_insert_own_active"
  ON public.sos_alerts FOR INSERT
  TO authenticated
  WITH CHECK (
    student_id = public.current_student_id()
    AND status = 'active'
    AND resolved_by IS NULL
    AND resolved_at IS NULL
    AND (
      booking_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.bookings b
        WHERE b.id = sos_alerts.booking_id
          AND b.student_id = public.current_student_id()
      )
    )
  );

DROP POLICY IF EXISTS "sos_update_admin_only" ON public.sos_alerts;
CREATE POLICY "sos_update_admin_only"
  ON public.sos_alerts FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- cancellation_requests: student reads/inserts own pending for own cancellable booking; admins review
DROP POLICY IF EXISTS "cancellations_select_own_or_admin" ON public.cancellation_requests;
CREATE POLICY "cancellations_select_own_or_admin"
  ON public.cancellation_requests FOR SELECT
  TO authenticated
  USING (student_id = public.current_student_id() OR public.is_admin());

DROP POLICY IF EXISTS "cancellations_insert_own_pending" ON public.cancellation_requests;
CREATE POLICY "cancellations_insert_own_pending"
  ON public.cancellation_requests FOR INSERT
  TO authenticated
  WITH CHECK (
    student_id = public.current_student_id()
    AND status = 'pending'
    AND admin_note IS NULL
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.bookings b
      WHERE b.id = cancellation_requests.booking_id
        AND b.student_id = public.current_student_id()
        AND b.status IN ('pending_admin', 'driver_assigned', 'driver_accepted')
    )
  );

DROP POLICY IF EXISTS "cancellations_update_admin_only" ON public.cancellation_requests;
CREATE POLICY "cancellations_update_admin_only"
  ON public.cancellation_requests FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- chat_conversations: student owns own conversation; admins manage all (guest tokens stay server-side only)
DROP POLICY IF EXISTS "chat_conv_select_own_or_admin" ON public.chat_conversations;
CREATE POLICY "chat_conv_select_own_or_admin"
  ON public.chat_conversations FOR SELECT
  TO authenticated
  USING (student_id = public.current_student_id() OR public.is_admin());

DROP POLICY IF EXISTS "chat_conv_insert_own_or_admin" ON public.chat_conversations;
CREATE POLICY "chat_conv_insert_own_or_admin"
  ON public.chat_conversations FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_admin()
    OR (student_id = public.current_student_id() AND guest_session_token IS NULL)
  );

DROP POLICY IF EXISTS "chat_conv_update_own_or_admin" ON public.chat_conversations;
CREATE POLICY "chat_conv_update_own_or_admin"
  ON public.chat_conversations FOR UPDATE
  TO authenticated
  USING (student_id = public.current_student_id() OR public.is_admin())
  WITH CHECK (student_id = public.current_student_id() OR public.is_admin());

DROP POLICY IF EXISTS "chat_conv_delete_admin_only" ON public.chat_conversations;
CREATE POLICY "chat_conv_delete_admin_only"
  ON public.chat_conversations FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- chat_messages: student reads/inserts own messages and marks assistant messages read; admins insert/manage
DROP POLICY IF EXISTS "chat_messages_select_own_or_admin" ON public.chat_messages;
CREATE POLICY "chat_messages_select_own_or_admin"
  ON public.chat_messages FOR SELECT
  TO authenticated
  USING (
    public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.chat_conversations c
      WHERE c.id = chat_messages.conversation_id
        AND c.student_id = public.current_student_id()
    )
  );

DROP POLICY IF EXISTS "chat_messages_insert_own_student" ON public.chat_messages;
CREATE POLICY "chat_messages_insert_own_student"
  ON public.chat_messages FOR INSERT
  TO authenticated
  WITH CHECK (
    sender_role = 'student'
    AND message_type IN ('text', 'image')
    AND EXISTS (
      SELECT 1 FROM public.chat_conversations c
      WHERE c.id = chat_messages.conversation_id
        AND c.student_id = public.current_student_id()
    )
  );

DROP POLICY IF EXISTS "chat_messages_insert_admin_only" ON public.chat_messages;
CREATE POLICY "chat_messages_insert_admin_only"
  ON public.chat_messages FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "chat_messages_update_own_read_or_admin" ON public.chat_messages;
CREATE POLICY "chat_messages_update_own_read_or_admin"
  ON public.chat_messages FOR UPDATE
  TO authenticated
  USING (
    public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.chat_conversations c
      WHERE c.id = chat_messages.conversation_id
        AND c.student_id = public.current_student_id()
    )
  )
  WITH CHECK (
    public.is_admin()
    OR (
      status = 'read'
      AND EXISTS (
        SELECT 1 FROM public.chat_conversations c
        WHERE c.id = chat_messages.conversation_id
          AND c.student_id = public.current_student_id()
      )
    )
  );

-- notifications: user reads/marks own; admins read/mark admin notifications and dispatch
DROP POLICY IF EXISTS "notifications_select_own_or_admin" ON public.notifications;
CREATE POLICY "notifications_select_own_or_admin"
  ON public.notifications FOR SELECT
  TO authenticated
  USING (
    recipient_profile_id = public.current_profile_id()
    OR (recipient_role = 'admin' AND public.is_admin())
  );

DROP POLICY IF EXISTS "notifications_insert_admin_only" ON public.notifications;
CREATE POLICY "notifications_insert_admin_only"
  ON public.notifications FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "notifications_update_own_read_or_admin" ON public.notifications;
CREATE POLICY "notifications_update_own_read_or_admin"
  ON public.notifications FOR UPDATE
  TO authenticated
  USING (
    recipient_profile_id = public.current_profile_id()
    OR (recipient_role = 'admin' AND public.is_admin())
  )
  WITH CHECK (
    recipient_profile_id = public.current_profile_id()
    OR (recipient_role = 'admin' AND public.is_admin())
  );

-- app_settings: strict allowlist for public read; admin-only write
DROP POLICY IF EXISTS "app_settings_select_public_allowlist" ON public.app_settings;
CREATE POLICY "app_settings_select_public_allowlist"
  ON public.app_settings FOR SELECT
  TO anon, authenticated
  USING (
    key IN (
      'upi_id',
      'upi_payee_name',
      'upi_qr_image_url',
      'subscription_price_inr',
      'subscription_days',
      'ev_bike_base_payout_inr',
      'emergency_contact_phone',
      'support_phone',
      'service_announcement'
    )
    OR public.is_admin()
  );

DROP POLICY IF EXISTS "app_settings_insert_admin_only" ON public.app_settings;
CREATE POLICY "app_settings_insert_admin_only"
  ON public.app_settings FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "app_settings_update_admin_only" ON public.app_settings;
CREATE POLICY "app_settings_update_admin_only"
  ON public.app_settings FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "app_settings_delete_admin_only" ON public.app_settings;
CREATE POLICY "app_settings_delete_admin_only"
  ON public.app_settings FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- ride_history: participants read own rides; admin manages all (driver completion inserts via RPC)
DROP POLICY IF EXISTS "ride_history_select_participant_or_admin" ON public.ride_history;
CREATE POLICY "ride_history_select_participant_or_admin"
  ON public.ride_history FOR SELECT
  TO authenticated
  USING (
    student_id = public.current_student_id()
    OR driver_id = public.current_driver_id()
    OR public.is_admin()
  );

DROP POLICY IF EXISTS "ride_history_insert_admin_only" ON public.ride_history;
CREATE POLICY "ride_history_insert_admin_only"
  ON public.ride_history FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "ride_history_update_admin_only" ON public.ride_history;
CREATE POLICY "ride_history_update_admin_only"
  ON public.ride_history FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "ride_history_delete_admin_only" ON public.ride_history;
CREATE POLICY "ride_history_delete_admin_only"
  ON public.ride_history FOR DELETE
  TO authenticated
  USING (public.is_admin());

-- password_reset_requests: admin management only (unauthenticated intake runs on trusted server routes)
DROP POLICY IF EXISTS "password_reset_requests_admin_only" ON public.password_reset_requests;
CREATE POLICY "password_reset_requests_admin_only"
  ON public.password_reset_requests FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ============================================================================
-- 7. SECURE WORKFLOW RPCS (SIGNUP, ADMIN PROVISIONING, OTP, RIDE & PAYMENT)
-- ============================================================================

-- 7A. Student Signup Completion (authenticated user only; hardcodes role='student')
CREATE OR REPLACE FUNCTION public.complete_student_signup(
  p_full_name TEXT,
  p_phone TEXT,
  p_college_name TEXT,
  p_college_input_raw TEXT,
  p_college_id_number TEXT,
  p_college_id_photo_url TEXT,
  p_selfie_url TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_auth_uid UUID := auth.uid();
  v_email TEXT;
  v_email_confirmed TIMESTAMPTZ;
  v_profile_id INTEGER;
  v_student_id INTEGER;
  v_conv_id INTEGER;
BEGIN
  IF v_auth_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT lower(email), email_confirmed_at INTO v_email, v_email_confirmed
  FROM auth.users WHERE id = v_auth_uid;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'Verified auth email is required' USING ERRCODE = '22023';
  END IF;
  IF v_email_confirmed IS NULL THEN
    RAISE EXCEPTION 'Email confirmation is required before completing registration' USING ERRCODE = '42501';
  END IF;

  IF length(trim(COALESCE(p_full_name, ''))) < 2
     OR length(trim(COALESCE(p_phone, ''))) < 8
     OR length(trim(COALESCE(p_college_name, ''))) < 2
     OR length(trim(COALESCE(p_college_id_number, ''))) < 2
     OR length(trim(COALESCE(p_college_id_photo_url, ''))) = 0
     OR length(trim(COALESCE(p_selfie_url, ''))) = 0 THEN
    RAISE EXCEPTION 'All student registration fields and documents are required' USING ERRCODE = '22023';
  END IF;

  SELECT id INTO v_profile_id FROM public.profiles WHERE auth_user_id = v_auth_uid LIMIT 1;

  IF v_profile_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.profiles WHERE id = v_profile_id AND role <> 'student') THEN
      RAISE EXCEPTION 'Account is already registered under a different role' USING ERRCODE = '42501';
    END IF;
    SELECT id INTO v_student_id FROM public.students WHERE profile_id = v_profile_id LIMIT 1;
    IF v_student_id IS NOT NULL THEN
      RETURN jsonb_build_object('profile_id', v_profile_id, 'student_id', v_student_id, 'already_exists', TRUE);
    END IF;
  ELSE
    INSERT INTO public.profiles (auth_user_id, uid, role, full_name, phone, email)
    VALUES (v_auth_uid, v_auth_uid::TEXT, 'student', trim(p_full_name), trim(p_phone), v_email)
    RETURNING id INTO v_profile_id;
  END IF;

  INSERT INTO public.students (
    profile_id, college_name, college_input_raw, college_id_number,
    college_id_photo_url, selfie_url, verification_status
  )
  VALUES (
    v_profile_id,
    trim(p_college_name),
    COALESCE(NULLIF(trim(p_college_input_raw), ''), trim(p_college_name)),
    trim(p_college_id_number),
    trim(p_college_id_photo_url),
    trim(p_selfie_url),
    'pending'
  )
  RETURNING id INTO v_student_id;

  INSERT INTO public.chat_conversations (student_id, current_step)
  VALUES (v_student_id, 'verification_pending')
  ON CONFLICT (student_id) DO NOTHING
  RETURNING id INTO v_conv_id;

  IF v_conv_id IS NOT NULL THEN
    INSERT INTO public.chat_messages (conversation_id, sender_role, message_type, content, status)
    VALUES (
      v_conv_id,
      'assistant',
      'status_card',
      'Your student registration has been submitted for Admin verification.',
      'delivered'
    );
  END IF;

  INSERT INTO public.notifications (recipient_role, title, body, event_type)
  VALUES (
    'admin',
    'New Student Registration',
    format('%s (%s) submitted verification documents.', trim(p_full_name), trim(p_college_name)),
    'student_registered'
  );

  RETURN jsonb_build_object(
    'profile_id', v_profile_id,
    'student_id', v_student_id,
    'verification_status', 'pending'
  );
END;
$$;

-- 7B. Driver Signup Completion (authenticated user only; hardcodes role='driver')
CREATE OR REPLACE FUNCTION public.complete_driver_signup(
  p_full_name TEXT,
  p_phone TEXT,
  p_ev_bike_model TEXT,
  p_vehicle_reg_number TEXT,
  p_profile_photo_url TEXT,
  p_driving_licence_url TEXT,
  p_aadhaar_url TEXT,
  p_rc_document_url TEXT,
  p_vehicle_photo_url TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_auth_uid UUID := auth.uid();
  v_email TEXT;
  v_email_confirmed TIMESTAMPTZ;
  v_profile_id INTEGER;
  v_driver_id INTEGER;
BEGIN
  IF v_auth_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT lower(email), email_confirmed_at INTO v_email, v_email_confirmed
  FROM auth.users WHERE id = v_auth_uid;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'Verified auth email is required' USING ERRCODE = '22023';
  END IF;
  IF v_email_confirmed IS NULL THEN
    RAISE EXCEPTION 'Email confirmation is required before completing registration' USING ERRCODE = '42501';
  END IF;

  IF length(trim(COALESCE(p_full_name, ''))) < 2
     OR length(trim(COALESCE(p_phone, ''))) < 8
     OR length(trim(COALESCE(p_ev_bike_model, ''))) < 2
     OR length(trim(COALESCE(p_vehicle_reg_number, ''))) < 4
     OR length(trim(COALESCE(p_profile_photo_url, ''))) = 0
     OR length(trim(COALESCE(p_driving_licence_url, ''))) = 0
     OR length(trim(COALESCE(p_aadhaar_url, ''))) = 0
     OR length(trim(COALESCE(p_rc_document_url, ''))) = 0 THEN
    RAISE EXCEPTION 'All driver registration fields and KYC documents are required' USING ERRCODE = '22023';
  END IF;

  SELECT id INTO v_profile_id FROM public.profiles WHERE auth_user_id = v_auth_uid LIMIT 1;

  IF v_profile_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.profiles WHERE id = v_profile_id AND role <> 'driver') THEN
      RAISE EXCEPTION 'Account is already registered under a different role' USING ERRCODE = '42501';
    END IF;
    SELECT id INTO v_driver_id FROM public.drivers WHERE profile_id = v_profile_id LIMIT 1;
    IF v_driver_id IS NOT NULL THEN
      RETURN jsonb_build_object('profile_id', v_profile_id, 'driver_id', v_driver_id, 'already_exists', TRUE);
    END IF;
  ELSE
    INSERT INTO public.profiles (auth_user_id, uid, role, full_name, phone, email)
    VALUES (v_auth_uid, v_auth_uid::TEXT, 'driver', trim(p_full_name), trim(p_phone), v_email)
    RETURNING id INTO v_profile_id;
  END IF;

  INSERT INTO public.drivers (
    profile_id, ev_bike_model, vehicle_reg_number,
    approval_status, is_online, total_earnings, total_rides
  )
  VALUES (
    v_profile_id,
    trim(p_ev_bike_model),
    upper(trim(p_vehicle_reg_number)),
    'pending',
    FALSE,
    0,
    0
  )
  RETURNING id INTO v_driver_id;

  INSERT INTO public.driver_documents (driver_id, doc_type, file_url)
  VALUES
    (v_driver_id, 'profile_photo', trim(p_profile_photo_url)),
    (v_driver_id, 'driving_licence', trim(p_driving_licence_url)),
    (v_driver_id, 'aadhaar', trim(p_aadhaar_url)),
    (v_driver_id, 'rc_document', trim(p_rc_document_url));

  IF NULLIF(trim(COALESCE(p_vehicle_photo_url, '')), '') IS NOT NULL THEN
    INSERT INTO public.driver_documents (driver_id, doc_type, file_url)
    VALUES (v_driver_id, 'vehicle_photo', trim(p_vehicle_photo_url));
  END IF;

  INSERT INTO public.notifications (recipient_role, title, body, event_type)
  VALUES (
    'admin',
    'New Driver Registration',
    format('%s (%s) submitted KYC documents for approval.', trim(p_full_name), upper(trim(p_vehicle_reg_number))),
    'driver_registered'
  );

  RETURN jsonb_build_object(
    'profile_id', v_profile_id,
    'driver_id', v_driver_id,
    'approval_status', 'pending'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.complete_student_signup(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_student_signup(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.complete_driver_signup(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_driver_signup(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- 7C. Server-Only Admin Provisioning (NO public admin registration)
CREATE OR REPLACE FUNCTION public.provision_admin_account(
  p_auth_user_id UUID,
  p_full_name TEXT,
  p_email TEXT,
  p_phone TEXT,
  p_pin TEXT,
  p_is_owner BOOLEAN DEFAULT FALSE,
  p_created_by_profile_id INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_profile_id INTEGER;
  v_owner_exists BOOLEAN;
  v_existing_role TEXT;
  v_clean_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_clean_name TEXT := trim(COALESCE(p_full_name, ''));
BEGIN
  IF p_auth_user_id IS NULL THEN
    RAISE EXCEPTION 'auth_user_id is required' USING ERRCODE = '22023';
  END IF;
  IF length(v_clean_name) < 2 THEN
    RAISE EXCEPTION 'Admin full name must be at least 2 characters' USING ERRCODE = '22023';
  END IF;
  IF v_clean_email = '' THEN
    RAISE EXCEPTION 'Admin email is required' USING ERRCODE = '22023';
  END IF;
  IF p_pin !~ '^[0-9]{4}$' THEN
    RAISE EXCEPTION 'Admin PIN must be exactly 4 numeric digits' USING ERRCODE = '22023';
  END IF;

  SELECT role INTO v_existing_role
  FROM public.profiles
  WHERE lower(email) = v_clean_email
  LIMIT 1;

  IF v_existing_role IS NOT NULL AND v_existing_role <> 'admin' THEN
    RAISE EXCEPTION 'Email already belongs to a non-admin account (%)' , v_existing_role USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (SELECT 1 FROM public.admin_credentials WHERE is_owner = TRUE) INTO v_owner_exists;
  IF v_owner_exists THEN
    IF p_created_by_profile_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.admin_credentials ac
      JOIN public.profiles p ON p.id = ac.profile_id
      WHERE p.id = p_created_by_profile_id AND p.role = 'admin' AND ac.is_owner = TRUE
    ) THEN
      RAISE EXCEPTION 'Only the authorized system owner can provision admin accounts' USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.profiles (auth_user_id, uid, role, full_name, phone, email)
  VALUES (p_auth_user_id, p_auth_user_id::TEXT, 'admin', v_clean_name, NULLIF(trim(COALESCE(p_phone, '')), ''), v_clean_email)
  ON CONFLICT (email) DO UPDATE
    SET auth_user_id = EXCLUDED.auth_user_id,
        uid = EXCLUDED.uid,
        role = 'admin',
        full_name = EXCLUDED.full_name,
        updated_at = NOW()
  RETURNING id INTO v_profile_id;

  INSERT INTO public.admin_credentials (profile_id, pin_hash, is_owner, created_by)
  VALUES (
    v_profile_id,
    crypt(p_pin, gen_salt('bf', 10)),
    p_is_owner,
    p_created_by_profile_id
  )
  ON CONFLICT (profile_id) DO UPDATE
    SET pin_hash = EXCLUDED.pin_hash,
        is_owner = EXCLUDED.is_owner,
        failed_attempts = 0,
        locked_until = NULL,
        token_version = public.admin_credentials.token_version + 1,
        updated_at = NOW();

  RETURN jsonb_build_object('profile_id', v_profile_id, 'role', 'admin', 'is_owner', p_is_owner);
END;
$$;

REVOKE ALL ON FUNCTION public.provision_admin_account(UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.provision_admin_account(UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER) TO service_role;

-- 7D. Safe Ride Counterparty Contact Card (avoids exposing student ID/selfie or emails across roles)
CREATE OR REPLACE FUNCTION public.get_booking_counterparty(p_booking_id INTEGER)
RETURNS TABLE (
  full_name TEXT,
  phone TEXT,
  college_name TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_student_id INTEGER := public.current_student_id();
  v_driver_id INTEGER := public.current_driver_id();
BEGIN
  IF public.is_admin() THEN
    RETURN QUERY
    SELECT p.full_name, p.phone, s.college_name
    FROM public.bookings b
    JOIN public.students s ON s.id = b.student_id
    JOIN public.profiles p ON p.id = s.profile_id
    WHERE b.id = p_booking_id;
    RETURN;
  END IF;

  IF v_driver_id IS NOT NULL THEN
    RETURN QUERY
    SELECT p.full_name, p.phone, s.college_name
    FROM public.bookings b
    JOIN public.students s ON s.id = b.student_id
    JOIN public.profiles p ON p.id = s.profile_id
    WHERE b.id = p_booking_id
      AND b.driver_id = v_driver_id
      AND b.status IN ('driver_assigned', 'driver_accepted', 'ride_started');
    RETURN;
  END IF;

  IF v_student_id IS NOT NULL THEN
    RETURN QUERY
    SELECT p.full_name, p.phone, NULL::TEXT
    FROM public.bookings b
    JOIN public.drivers d ON d.id = b.driver_id
    JOIN public.profiles p ON p.id = d.profile_id
    WHERE b.id = p_booking_id
      AND b.student_id = v_student_id
      AND b.status IN ('driver_assigned', 'driver_accepted', 'ride_started');
    RETURN;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.get_booking_counterparty(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_booking_counterparty(INTEGER) TO authenticated;

-- 7E. Driver Booking Accept/Reject + Cryptographic 4-Digit OTP Generation (never returns OTP to driver)
CREATE OR REPLACE FUNCTION public.driver_respond_booking(
  p_booking_id INTEGER,
  p_action TEXT,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_driver_id INTEGER := public.current_driver_id();
  v_booking public.bookings%ROWTYPE;
  v_raw_bytes BYTEA;
  v_otp TEXT;
  v_expires TIMESTAMPTZ := NOW() + INTERVAL '2 hours';
BEGIN
  IF v_driver_id IS NULL OR NOT public.is_approved_driver(v_driver_id) THEN
    RAISE EXCEPTION 'Approved driver authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_action NOT IN ('accept', 'reject') THEN
    RAISE EXCEPTION 'Invalid action; expected accept or reject' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_booking
  FROM public.bookings
  WHERE id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND OR v_booking.driver_id <> v_driver_id THEN
    RAISE EXCEPTION 'Assigned booking not found' USING ERRCODE = '42501';
  END IF;

  IF v_booking.status <> 'driver_assigned' THEN
    RAISE EXCEPTION 'Booking is not awaiting driver response (status: %)', v_booking.status USING ERRCODE = '22023';
  END IF;

  IF p_action = 'accept' THEN
    v_raw_bytes := gen_random_bytes(2);
    v_otp := lpad((((get_byte(v_raw_bytes, 0) * 256 + get_byte(v_raw_bytes, 1)) % 9000) + 1000)::TEXT, 4, '0');

    UPDATE public.bookings
    SET status = 'driver_accepted',
        rejection_reason = NULL
    WHERE id = v_booking.id;

    INSERT INTO public.booking_otp (booking_id, otp_code, otp_hash, attempt_count, max_attempts, is_used, expires_at, used_at)
    VALUES (v_booking.id, NULL, crypt(v_otp, gen_salt('bf', 8)), 0, 5, FALSE, v_expires, NULL)
    ON CONFLICT (booking_id) DO UPDATE
      SET otp_code = NULL,
          otp_hash = EXCLUDED.otp_hash,
          attempt_count = 0,
          max_attempts = 5,
          is_used = FALSE,
          expires_at = EXCLUDED.expires_at,
          used_at = NULL;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'booking_id', v_booking.id,
      'status', 'driver_accepted',
      'otp_expires_at', v_expires
    );
  ELSE
    UPDATE public.bookings
    SET status = 'driver_rejected',
        driver_id = NULL,
        rejection_reason = COALESCE(NULLIF(trim(p_reason), ''), 'Driver declined the ride')
    WHERE id = v_booking.id;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'booking_id', v_booking.id,
      'status', 'driver_rejected'
    );
  END IF;
END;
$$;

-- 7F. Driver OTP Verification (brute-force rate limited; hash-verified; atomically starts ride)
CREATE OR REPLACE FUNCTION public.driver_verify_booking_otp(
  p_booking_id INTEGER,
  p_otp_input TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_driver_id INTEGER := public.current_driver_id();
  v_booking public.bookings%ROWTYPE;
  v_otp_row public.booking_otp%ROWTYPE;
  v_clean_otp TEXT := trim(COALESCE(p_otp_input, ''));
  v_otp_valid BOOLEAN := FALSE;
BEGIN
  IF v_driver_id IS NULL OR NOT public.is_approved_driver(v_driver_id) THEN
    RAISE EXCEPTION 'Approved driver authentication required' USING ERRCODE = '42501';
  END IF;

  IF v_clean_otp !~ '^[0-9]{4}$' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'OTP must be 4 numeric digits');
  END IF;

  SELECT * INTO v_booking
  FROM public.bookings
  WHERE id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND OR v_booking.driver_id <> v_driver_id THEN
    RAISE EXCEPTION 'Assigned booking not found' USING ERRCODE = '42501';
  END IF;

  IF v_booking.status <> 'driver_accepted' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'Booking must be in driver_accepted status');
  END IF;

  SELECT * INTO v_otp_row
  FROM public.booking_otp
  WHERE booking_id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'OTP has not been generated for this ride');
  END IF;

  IF v_otp_row.is_used THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'OTP has already been used');
  END IF;

  IF v_otp_row.expires_at <= NOW() THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'OTP has expired');
  END IF;

  IF v_otp_row.attempt_count >= v_otp_row.max_attempts THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'Maximum OTP attempts exceeded; contact Admin');
  END IF;

  IF v_otp_row.otp_hash IS NOT NULL THEN
    v_otp_valid := (crypt(v_clean_otp, v_otp_row.otp_hash) = v_otp_row.otp_hash);
  ELSIF v_otp_row.otp_code IS NOT NULL THEN
    v_otp_valid := (v_otp_row.otp_code = v_clean_otp);
  END IF;

  IF NOT v_otp_valid THEN
    UPDATE public.booking_otp
    SET attempt_count = attempt_count + 1
    WHERE id = v_otp_row.id;

    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', 'Invalid OTP',
      'remaining_attempts', GREATEST(0, v_otp_row.max_attempts - (v_otp_row.attempt_count + 1))
    );
  END IF;

  UPDATE public.booking_otp
  SET is_used = TRUE,
      used_at = NOW(),
      otp_code = NULL
  WHERE id = v_otp_row.id;

  UPDATE public.bookings
  SET status = 'ride_started',
      started_at = NOW()
  WHERE id = v_booking.id;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'booking_id', v_booking.id,
    'status', 'ride_started',
    'started_at', NOW()
  );
END;
$$;

-- 7G. Driver Ride Completion (atomically records ride_history and updates driver payout)
CREATE OR REPLACE FUNCTION public.driver_complete_ride(p_booking_id INTEGER)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_driver_id INTEGER := public.current_driver_id();
  v_booking public.bookings%ROWTYPE;
  v_payout INTEGER := 45;
  v_setting TEXT;
BEGIN
  IF v_driver_id IS NULL OR NOT public.is_approved_driver(v_driver_id) THEN
    RAISE EXCEPTION 'Approved driver authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_booking
  FROM public.bookings
  WHERE id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND OR v_booking.driver_id <> v_driver_id THEN
    RAISE EXCEPTION 'Assigned booking not found' USING ERRCODE = '42501';
  END IF;

  IF v_booking.status <> 'ride_started' THEN
    RAISE EXCEPTION 'Only started rides with verified OTP can be completed' USING ERRCODE = '22023';
  END IF;

  SELECT value INTO v_setting FROM public.app_settings WHERE key = 'ev_bike_base_payout_inr' LIMIT 1;
  IF v_setting ~ '^[0-9]+$' AND v_setting::INTEGER > 0 THEN
    v_payout := v_setting::INTEGER;
  END IF;

  UPDATE public.bookings
  SET status = 'completed',
      completed_at = NOW()
  WHERE id = v_booking.id;

  INSERT INTO public.ride_history (
    booking_id, student_id, driver_id, pickup_address, drop_address,
    ride_date, pickup_time, fare_covered_by_subscription, driver_payout_inr, completed_at
  )
  VALUES (
    v_booking.id, v_booking.student_id, v_driver_id, v_booking.pickup_address, v_booking.drop_address,
    v_booking.ride_date, v_booking.pickup_time, TRUE, v_payout, NOW()
  )
  ON CONFLICT (booking_id) DO NOTHING;

  UPDATE public.drivers
  SET total_rides = total_rides + 1,
      total_earnings = total_earnings + v_payout
  WHERE id = v_driver_id;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'booking_id', v_booking.id,
    'status', 'completed',
    'payout_inr', v_payout
  );
END;
$$;

REVOKE ALL ON FUNCTION public.driver_respond_booking(INTEGER, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.driver_respond_booking(INTEGER, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.driver_verify_booking_otp(INTEGER, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.driver_verify_booking_otp(INTEGER, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.driver_complete_ride(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.driver_complete_ride(INTEGER) TO authenticated;

-- 7H. Admin Payment Verification & Atomic 28-Day Subscription Activation
DROP FUNCTION IF EXISTS public.admin_verify_payment(INTEGER, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.admin_verify_payment(
  p_payment_id INTEGER,
  p_decision TEXT,
  p_admin_note TEXT DEFAULT NULL,
  p_admin_profile_id INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_admin_profile_id INTEGER;
  v_payment public.payments%ROWTYPE;
  v_duration_days INTEGER := 28;
  v_setting TEXT;
  v_starts_at TIMESTAMPTZ := NOW();
  v_expires_at TIMESTAMPTZ;
  v_sub_id INTEGER;
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role') THEN
    v_admin_profile_id := COALESCE(p_admin_profile_id, public.current_profile_id());
    IF v_admin_profile_id IS NULL OR NOT EXISTS (
      SELECT 1
      FROM public.profiles p
      JOIN public.admin_credentials ac ON ac.profile_id = p.id
      WHERE p.id = v_admin_profile_id
        AND p.role = 'admin'
    ) THEN
      RAISE EXCEPTION 'Valid admin profile_id is required' USING ERRCODE = '42501';
    END IF;
  ELSE
    v_admin_profile_id := public.current_profile_id();
    IF NOT public.is_admin() OR v_admin_profile_id IS NULL THEN
      RAISE EXCEPTION 'Admin authorization required' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'Decision must be approved or rejected' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_payment
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_payment.status <> 'pending' THEN
    RAISE EXCEPTION 'Payment has already been reviewed (status: %)', v_payment.status USING ERRCODE = '22023';
  END IF;

  IF p_decision = 'approved' THEN
    IF NOT public.is_approved_student(v_payment.student_id) THEN
      RAISE EXCEPTION 'Student account must be verified before activating subscription' USING ERRCODE = '22023';
    END IF;

    SELECT value INTO v_setting FROM public.app_settings WHERE key = 'subscription_days' LIMIT 1;
    IF v_setting ~ '^[0-9]+$' AND v_setting::INTEGER > 0 THEN
      v_duration_days := v_setting::INTEGER;
    END IF;

    v_expires_at := v_starts_at + make_interval(days => v_duration_days);

    UPDATE public.subscriptions
    SET status = 'expired'
    WHERE student_id = v_payment.student_id
      AND status = 'active';

    INSERT INTO public.subscriptions (
      student_id, plan_name, amount_inr, duration_days, status, starts_at, expires_at
    )
    VALUES (
      v_payment.student_id,
      format('UNIQRIDE %s-Day EV Pass', v_duration_days),
      v_payment.amount_inr,
      v_duration_days,
      'active',
      v_starts_at,
      v_expires_at
    )
    RETURNING id INTO v_sub_id;

    UPDATE public.payments
    SET status = 'approved',
        subscription_id = v_sub_id,
        admin_note = COALESCE(NULLIF(trim(COALESCE(p_admin_note, '')), ''), 'Verified by Admin'),
        reviewed_by = v_admin_profile_id,
        reviewed_at = NOW()
    WHERE id = v_payment.id;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'payment_id', v_payment.id,
      'status', 'approved',
      'subscription_id', v_sub_id,
      'expires_at', v_expires_at
    );
  ELSE
    UPDATE public.payments
    SET status = 'rejected',
        admin_note = COALESCE(NULLIF(trim(COALESCE(p_admin_note, '')), ''), 'UTR or payment proof could not be verified'),
        reviewed_by = v_admin_profile_id,
        reviewed_at = NOW()
    WHERE id = v_payment.id;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'payment_id', v_payment.id,
      'status', 'rejected'
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_verify_payment(INTEGER, TEXT, TEXT, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_verify_payment(INTEGER, TEXT, TEXT, INTEGER) TO authenticated, service_role;

-- 7I. Server-Only Helpers (Hash-based OTP storage/verification & Admin PIN verification)
CREATE OR REPLACE FUNCTION public.store_booking_otp(
  p_booking_id INTEGER,
  p_otp_code TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
BEGIN
  IF p_otp_code !~ '^[0-9]{4}$' THEN
    RAISE EXCEPTION 'OTP must be 4 numeric digits' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.booking_otp (booking_id, otp_code, otp_hash, attempt_count, max_attempts, is_used, expires_at, used_at)
  VALUES (p_booking_id, NULL, crypt(p_otp_code, gen_salt('bf', 8)), 0, 5, FALSE, p_expires_at, NULL)
  ON CONFLICT (booking_id) DO UPDATE
    SET otp_code = NULL,
        otp_hash = EXCLUDED.otp_hash,
        attempt_count = 0,
        max_attempts = 5,
        is_used = FALSE,
        expires_at = EXCLUDED.expires_at,
        used_at = NULL;

  RETURN jsonb_build_object('ok', TRUE, 'booking_id', p_booking_id, 'expires_at', p_expires_at);
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_booking_otp_server(
  p_booking_id INTEGER,
  p_otp_input TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_otp_row public.booking_otp%ROWTYPE;
  v_clean_otp TEXT := trim(COALESCE(p_otp_input, ''));
  v_otp_valid BOOLEAN := FALSE;
BEGIN
  IF v_clean_otp !~ '^[0-9]{4}$' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'OTP must be 4 numeric digits.');
  END IF;

  SELECT * INTO v_otp_row FROM public.booking_otp WHERE booking_id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'No OTP generated for this booking.');
  END IF;
  IF v_otp_row.is_used THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'This OTP has already been used.');
  END IF;
  IF v_otp_row.expires_at <= NOW() THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'This OTP has expired.');
  END IF;
  IF v_otp_row.attempt_count >= v_otp_row.max_attempts THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', 'Maximum OTP attempts exceeded.');
  END IF;

  IF v_otp_row.otp_hash IS NOT NULL THEN
    v_otp_valid := (crypt(v_clean_otp, v_otp_row.otp_hash) = v_otp_row.otp_hash);
  ELSIF v_otp_row.otp_code IS NOT NULL THEN
    v_otp_valid := (v_otp_row.otp_code = v_clean_otp);
  END IF;

  IF NOT v_otp_valid THEN
    UPDATE public.booking_otp SET attempt_count = attempt_count + 1 WHERE id = v_otp_row.id;
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', 'Incorrect OTP. Please verify with the student.',
      'remaining_attempts', GREATEST(0, v_otp_row.max_attempts - (v_otp_row.attempt_count + 1))
    );
  END IF;

  UPDATE public.booking_otp SET is_used = TRUE, used_at = NOW(), otp_code = NULL WHERE id = v_otp_row.id;
  RETURN jsonb_build_object('ok', TRUE);
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_admin_pin(
  p_profile_id INTEGER,
  p_pin TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.admin_credentials ac
    WHERE ac.profile_id = p_profile_id
      AND p_pin ~ '^[0-9]{4}$'
      AND ac.pin_hash = crypt(p_pin, ac.pin_hash)
  );
$$;

CREATE OR REPLACE FUNCTION public.admin_reset_pin_hash(
  p_profile_id INTEGER,
  p_pin TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_clean_pin TEXT := trim(COALESCE(p_pin, ''));
  v_new_version INTEGER;
BEGIN
  IF v_clean_pin !~ '^[0-9]{4}$' THEN
    RAISE EXCEPTION 'Admin PIN must be exactly 4 numeric digits' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_profile_id AND role = 'admin'
  ) THEN
    RAISE EXCEPTION 'Target admin profile not found' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.admin_credentials
  SET pin_hash = crypt(v_clean_pin, gen_salt('bf', 10)),
      failed_attempts = 0,
      locked_until = NULL,
      token_version = token_version + 1,
      updated_at = NOW()
  WHERE profile_id = p_profile_id
  RETURNING token_version INTO v_new_version;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target admin credentials row not found' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object('ok', TRUE, 'profile_id', p_profile_id, 'token_version', v_new_version);
END;
$$;

REVOKE ALL ON FUNCTION public.store_booking_otp(INTEGER, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_booking_otp(INTEGER, TEXT, TIMESTAMPTZ) TO service_role;

REVOKE ALL ON FUNCTION public.verify_booking_otp_server(INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_booking_otp_server(INTEGER, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.verify_admin_pin(INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_admin_pin(INTEGER, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.admin_reset_pin_hash(INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reset_pin_hash(INTEGER, TEXT) TO service_role;

COMMIT;
