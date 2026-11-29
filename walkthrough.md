# Security Summary

**Reviewed Files**: 6 (`supabase/migrations/0001_uniqride_schema_and_rls.sql`, `src/db/schema.ts`, `src/server/routes-student.ts`, `src/server/routes-driver.ts`, `src/server/routes-admin.ts`, `src/server/helpers.ts`, plus `bun audit` on `package.json`/`bun.lock`)
**Issues Resolved**: 13

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Missing PostgreSQL Sequence Grants | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 672-705 | All 18 tables use `SERIAL` primary keys, but no `USAGE, SELECT` grants existed on sequences for `authenticated`, causing every client insert to fail, while `admin_credentials_id_seq` lacked explicit revocation. | High | Fixed | Revoked default `PUBLIC`/`anon` sequence privileges, granted `USAGE, SELECT` on the 17 user/app sequences to `authenticated`, and explicitly revoked `admin_credentials` and `admin_credentials_id_seq` from `PUBLIC`, `anon`, and `authenticated`. |
| Recursive RLS Self-Queries & Unprotected Columns | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 486-548, 706-712, 740-827 | `profiles_update_own_only`, `drivers_update_own_online_or_admin`, and `bookings_update_admin_or_assigned_driver` queried their own tables inside `WITH CHECK`, risking infinite RLS recursion; `drivers` allowed approved drivers to alter `ev_bike_model`, `vehicle_reg_number`, `approved_by`, and `approved_at`; `profiles.password_hash` lacked column-level restrictions. | High | Fixed | Replaced self-table subqueries with `BEFORE UPDATE` immutability trigger guards (`guard_profile_immutable_columns`, `guard_driver_immutable_columns`), added `password_hash` with column-level `GRANT SELECT/INSERT/UPDATE` omitting it for browser roles, and locked `drivers` self-updates strictly to `is_online`. |
| Booking OTP Exposure & Verification Bypass | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 162-173, 905-956, 1558-1788 | Assigned drivers had direct `UPDATE` rights on `bookings` allowing status jumps straight to `completed` without OTP verification, and `booking_otp` lacked attempt tracking, format checks, and a driver-blind verification RPC. | Critical | Fixed | Restricted direct `bookings` updates to Admins only, added `attempt_count`/`max_attempts` (5 attempts) and 4-digit regex check on `booking_otp`, and added `driver_respond_booking`, `driver_verify_booking_otp`, and `driver_complete_ride` `SECURITY DEFINER` RPCs using `gen_random_bytes`. |
| Unchecked Signup Role Binding & Missing Chat Policies | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 768-815, 1049-1152, 1223-1431 | `students` and `drivers` inserts did not verify parent `profiles.role` or clear review metadata; `chat_conversations` lacked `INSERT`/`UPDATE` policies, `chat_messages` lacked `UPDATE` (mark read) and Admin `INSERT`, and `notifications` lacked Admin `INSERT`/`UPDATE`. | High | Fixed | Verified `current_profile_role()` and `NULL` review columns on `students`/`drivers` inserts, added `chat_conversations`, `chat_messages`, and `notifications` policies with read-only/owner triggers, and created atomic `complete_student_signup` and `complete_driver_signup` RPCs. |
| Public Admin Registration & Credential Exposure Risk | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 32-46, 702-705, 1434-1500 | `admin_credentials` relied solely on having no policies without explicit table/sequence privilege revocation, and lacked an owner-gated provisioning function. | Critical | Fixed | Revoked all table/sequence grants on `admin_credentials` from `PUBLIC`, `anon`, and `authenticated`, and added `provision_admin_account` executable exclusively by `service_role` with owner verification and bcrypt PIN hashing via `pgcrypto`. |
| Payment & Subscription Race / Approval Bypass | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 92-125, 419-436, 884-895, 1800-1904 | `payments` inserts did not verify student approval or `NULL` admin review fields, `subscriptions` lacked a single-active-pass uniqueness constraint, and payment approval lacked a DB-level atomic transaction function. | High | Fixed | Enforced `is_approved_student(student_id)` and null review columns on `payments` inserts, added partial unique index `subscriptions_one_active_per_student_uidx`, and added `admin_verify_payment` gated by `is_admin()`. |
| Cross-Booking Location Spoofing & Unverified Driver GPS Inserts | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 175-186, 973-988 | Unapproved drivers could insert `driver_locations`, any driver could attach another ride's `booking_id` to inject live coordinates, and latitude/longitude lacked coordinate bounds checks. | High | Fixed | Restricted `driver_locations_insert_own_approved` to approved drivers (`is_approved_driver`) and required any non-null `booking_id` to belong to that driver in `ride_started` status, plus coordinate bounds `CHECK` constraints. |
| Unscoped SOS & Cancellation Inserts | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 188-226, 996-1041 | Students could attach arbitrary `booking_id` values or pre-populate `resolved_by`/`reviewed_by` on `sos_alerts` and `cancellation_requests`, and submit duplicate pending cancellations. | Medium | Fixed | Verified `booking_id` ownership (and cancellable status for cancellations), enforced `NULL` review/resolution columns on `INSERT`, and added `cancellations_one_pending_per_booking_uidx`. |
| Unverified Booking Prerequisites | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 127-160, 914-926 | Students without admin verification or an active unexpired 28-day pass could insert `pending_admin` bookings directly via Supabase client. | High | Fixed | Enforced `has_active_subscription(student_id)` (checking both student approval and active unexpired subscription), `vehicle_type = 'EV_BIKE'`, `driver_id IS NULL`, and null timestamps on `bookings` inserts. |
| Assigned Driver Photo Access & Cross-Role Privacy | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 829-844, 1503-1555 | Students could not read their assigned driver's `profile_photo` under `driver_documents` RLS, blocking the ride card avatar. | Medium | Fixed | Allowed assigned students to read only `doc_type = 'profile_photo'` for active rides while keeping Aadhaar/DL/RC strictly private, and added `get_booking_counterparty` to share only name, phone, and college name without exposing student ID photos or personal emails. |
| Over-Broad `app_settings` Read Policy & `SECURITY DEFINER` Search Path | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 314-455, 1154-1167 | `app_settings` exposed all keys not prefixed with `admin_`, and helper functions omitted `pg_catalog` and `extensions` in `search_path` and failed to revoke `anon` explicitly. | Medium | Fixed | Replaced negative `NOT LIKE 'admin_%'` filter with an explicit 6-key public allowlist for `anon`/`authenticated`, set `SET search_path = pg_catalog, public, extensions`, and revoked execution from `PUBLIC, anon`. |
| Excess `booking_otp` Write Grants & Unvalidated `chat_messages` Type | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | 715-760, 985-1005, 1155-1165 | `booking_otp` granted `INSERT, UPDATE` and sequence access to `authenticated` (plus `INSERT`/`UPDATE` policies), and `chat_messages_insert_own_student` did not restrict `message_type` to `'text'`/`'image'`. | High | Fixed | Explicitly ran `REVOKE ALL ON TABLE public.booking_otp` and `booking_otp_id_seq` from `PUBLIC, anon, authenticated`, granted column-level `SELECT` only on non-secret metadata columns, dropped direct `INSERT`/`UPDATE` policies on `booking_otp`, and restricted `chat_messages_insert_own_student` to `message_type IN ('text', 'image')`. |
| Missing Numeric Route ID & Admin Profile Guards | `src/server/routes-admin.ts`, `src/server/routes-driver.ts`, `src/server/routes-student.ts` | 916-1065 | Non-numeric route `:id` params could reach PostgreSQL RPCs as `NaN`, and `/payments/:id/verify` relied solely on middleware without an inline role/profileId assertion before calling `admin_verify_payment`. | Medium | Fixed | Added positive-integer validation (`Number.isInteger(id) && id > 0`) on admin/driver/student ID routes and an explicit inline `req.auth.role === 'admin'` + `profileId` check in `/payments/:id/verify`. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Admin Secrets & PIN Hashes | `supabase/migrations/0001_uniqride_schema_and_rls.sql` | `admin_credentials` has RLS enabled with zero policies, explicit `REVOKE ALL` on table and sequence for `PUBLIC`, `anon`, and `authenticated`, and bcrypt PIN hashing inside `service_role`-only `provision_admin_account`. |
| Transactional Dependencies (`bun audit`) | `package.json`, `bun.lock` | Read-only dependency audit recorded 3 advisory findings in transitive dev/Firebase gRPC packages (`@grpc/grpc-js`, `esbuild`); no lockfile or package modifications were made during this audit-only pass (`Needs Follow-Up` for future maintenance upgrade). |
| Existing App Routes & Credentials | `src/server/*`, `src/pages/*` | Preserved all existing Express routes, Supabase client config, and UI routes without executing destructive migrations or exposing `service_role` keys. |

## PoC Verification

### 1. Driver Bypassing Booking OTP & Self-Crediting Ride Earnings
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing State Machine Guard & Direct Table Update Access |
| Impact | Critical |
| Affected File | `supabase/migrations/0001_uniqride_schema_and_rls.sql:928-932, 1638-1797` |
| Test Scenario | An authenticated driver sends a direct PostgREST `PATCH /rest/v1/bookings?id=eq.42` with `{"status":"completed"}` and `PATCH /rest/v1/drivers?id=eq.7` with `{"total_earnings":99999}` or tries brute-forcing `driver_verify_booking_otp(42, '0000'..'9999')`. |

#### How It Was Fixed
Removed driver `UPDATE` access from `bookings` completely, added `guard_driver_immutable_columns` to block changes to `total_earnings`/`total_rides`/`approval_status`, kept `booking_otp` unreadable by drivers, and moved OTP verification and ride completion into `driver_verify_booking_otp` (capped at 5 attempts) and `driver_complete_ride`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Driver sends `PATCH /rest/v1/bookings?id=eq.42` with `status: 'completed'` as `authenticated`. | Enters RLS evaluation on `public.bookings`. |
| 2 | `bookings_update_admin_only` (`0001_uniqride_schema_and_rls.sql:928-932`) evaluates `public.is_admin()`. | Evaluates to `FALSE`; zero rows updatable. |
| 3 | Driver attempts `PATCH /rest/v1/drivers?id=eq.7` with `total_earnings: 99999`. | Enters `trg_drivers_guard_immutable` (`line 517`). |
| 4 | `guard_driver_immutable_columns` detects `NEW.total_earnings IS DISTINCT FROM OLD.total_earnings` under role `authenticated`. | Raises SQLSTATE `42501` (`Drivers may only update online availability`). |
| 5 | Driver calls `driver_verify_booking_otp(42, '1234')` repeatedly with wrong codes. | Increments `attempt_count` up to `max_attempts = 5` (`lines 1691-1704`), then locks further attempts. |
| 6 | Final result | **Handled Safely** |

#### Conclusion
**Fix Verified** - Drivers cannot read OTPs, bypass OTP verification, brute-force codes beyond 5 attempts, or directly inflate earnings/rides.

---

### 2. Driver Spoofing Live GPS Location onto Another Student's Ride
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Foreign Ownership Check on Row Insert |
| Impact | High |
| Affected File | `supabase/migrations/0001_uniqride_schema_and_rls.sql:973-988` |
| Test Scenario | An authenticated unapproved (or approved) driver sends `POST /rest/v1/driver_locations` with `{"driver_id": 7, "booking_id": 99, "lat": 17.4, "lng": 78.5}` where booking `99` belongs to driver `12`. |

#### How It Was Fixed
Added `public.is_approved_driver(driver_id)` and an `EXISTS` check verifying that any supplied `booking_id` is assigned to `public.current_driver_id()` and currently in `ride_started` status, alongside latitude/longitude range checks.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request arrives at `POST /rest/v1/driver_locations` as authenticated driver `7`. | Enters `INSERT` policy `driver_locations_insert_own_approved`. |
| 2 | Policy checks `public.is_approved_driver(7)` and `EXISTS (SELECT 1 FROM public.bookings b WHERE b.id = 99 AND b.driver_id = 7 AND b.status = 'ride_started')`. | Fails because booking `99` is assigned to driver `12`. |
| 3 | Final result | **Handled Safely** (rejected by RLS with `42501`). |

#### Conclusion
**Fix Verified** - Only approved drivers can publish GPS coordinates, and never onto another driver's or inactive booking.

---

### 3. Recursive RLS Evaluation & Admin Privilege Escalation on `profiles`
#### Summary
| Field | Value |
|---|---|
| Issue Type | Self-Referential RLS Recursion & Privilege Escalation |
| Impact | High |
| Affected File | `supabase/migrations/0001_uniqride_schema_and_rls.sql:486-515, 706-759, 1434-1500` |
| Test Scenario | Authenticated student sends `PATCH /rest/v1/profiles?id=eq.5` with `{"role":"admin"}` or attempts to call `provision_admin_account(...)` via Supabase RPC. |

#### How It Was Fixed
Replaced the self-referential `SELECT ... FROM public.profiles` inside `WITH CHECK` with the non-recursive `BEFORE UPDATE` trigger `guard_profile_immutable_columns`, enforced column-level `GRANT`s omitting `password_hash`, and restricted `provision_admin_account` exclusively to `service_role`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Student sends `PATCH /rest/v1/profiles?id=eq.5` attempting to set `role: 'admin'`. | Column `role` is excluded from `GRANT UPDATE (full_name, phone, avatar_url, updated_at)` (`line 711`) and rejected at PostgreSQL privilege check. |
| 2 | Even if granted, `trg_profiles_guard_immutable` (`line 487`) detects `NEW.role IS DISTINCT FROM OLD.role` under non-admin caller. | Raises `42501` without self-querying `profiles`. |
| 3 | Student calls `POST /rest/v1/rpc/provision_admin_account`. | `REVOKE ALL ... FROM PUBLIC, anon, authenticated` (`line 1499`) rejects execution with permission denied. |
| 4 | Final result | **Handled Safely** |

#### Conclusion
**Fix Verified** - Browser clients cannot trigger RLS recursion or escalate themselves or others into the `admin` role.

---

### 4. Browser Client Spoofing `p_admin_profile_id` or Mutating `booking_otp` Directly
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Privilege Isolation on OTP Table & RPC Trust Boundary |
| Impact | High |
| Affected File | `supabase/migrations/0001_uniqride_schema_and_rls.sql:752-759, 985-1002, 1926-1964` |
| Test Scenario | An authenticated client calls `POST /rest/v1/booking_otp` or `PATCH /rest/v1/booking_otp` to alter `otp_hash`/`is_used`, selects `otp_hash`, or invokes `POST /rest/v1/rpc/admin_verify_payment` passing another admin's `p_admin_profile_id: 1`. |

#### How It Was Fixed
Explicitly revoked all table and sequence privileges on `public.booking_otp` from `PUBLIC, anon, authenticated`, granted `SELECT` solely on `(id, booking_id, is_used, expires_at, used_at, created_at)`, dropped direct `INSERT`/`UPDATE` policies on `booking_otp`, and enforced inside `admin_verify_payment` that non-`service_role` callers ignore `p_admin_profile_id` and must satisfy `public.is_admin()`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Authenticated user sends `GET /rest/v1/booking_otp?select=otp_hash` or `PATCH /rest/v1/booking_otp`. | PostgreSQL checks column/table privileges (`lines 752-759`). |
| 2 | Table-level `SELECT`/`INSERT`/`UPDATE`/`DELETE` are revoked; `otp_hash` and `otp_code` are excluded from the column `GRANT SELECT`. | Rejected immediately with `permission denied for table/column booking_otp`. |
| 3 | Browser client invokes `admin_verify_payment(10, 'approved', null, 1)` as `authenticated`. | `current_user` is `authenticated` (`line 1947`), so `ELSE` branch (`lines 1958-1963`) ignores `p_admin_profile_id` and checks `public.is_admin()`. |
| 4 | Final result | **Handled Safely** |

#### Conclusion
**Fix Verified** - Authenticated clients cannot read or tamper with `booking_otp` secrets/state or spoof `p_admin_profile_id` on `admin_verify_payment`.
