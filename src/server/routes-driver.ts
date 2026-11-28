import { Router } from 'express';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  bookingOtp,
  bookings,
  driverDocuments,
  driverLocations,
  drivers,
  profiles,
  rideHistory,
  students,
} from '../db/schema.ts';
import {
  generateFourDigitOtp,
  hashPassword,
  saveBase64Image,
  signSessionToken,
  verifyPassword,
} from '../lib/auth-utils.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import {
  appendStudentChatMessage,
  AuthedRequest,
  createNotification,
  requireAuth,
} from './helpers.ts';
import { broadcastToAdmin, broadcastToStudent } from './ws.ts';

export const driverRouter = Router();

async function hydrateDriverState(driverId: number) {
  const [driverRow] = await db
    .select({
      driver: drivers,
      profile: {
        id: profiles.id,
        fullName: profiles.fullName,
        phone: profiles.phone,
        email: profiles.email,
        avatarUrl: profiles.avatarUrl,
      },
    })
    .from(drivers)
    .innerJoin(profiles, eq(drivers.profileId, profiles.id))
    .where(eq(drivers.id, driverId))
    .limit(1);

  if (!driverRow) return null;

  const docs = await db.select().from(driverDocuments).where(eq(driverDocuments.driverId, driverId));

  const assignedBookings = await db
    .select({
      booking: bookings,
      student: students,
      studentProfile: {
        fullName: profiles.fullName,
        phone: profiles.phone,
      },
    })
    .from(bookings)
    .innerJoin(students, eq(bookings.studentId, students.id))
    .innerJoin(profiles, eq(students.profileId, profiles.id))
    .where(eq(bookings.driverId, driverId))
    .orderBy(desc(bookings.createdAt));

  const history = await db
    .select()
    .from(rideHistory)
    .where(eq(rideHistory.driverId, driverId))
    .orderBy(desc(rideHistory.completedAt));

  return {
    driver: {
      id: driverRow.driver.id,
      profileId: driverRow.profile.id,
      fullName: driverRow.profile.fullName,
      phone: driverRow.profile.phone,
      email: driverRow.profile.email,
      avatarUrl: driverRow.profile.avatarUrl,
      evBikeModel: driverRow.driver.evBikeModel,
      vehicleRegNumber: driverRow.driver.vehicleRegNumber,
      approvalStatus: driverRow.driver.approvalStatus,
      isOnline: driverRow.driver.isOnline,
      rejectionReason: driverRow.driver.rejectionReason,
      totalEarnings: driverRow.driver.totalEarnings,
      totalRides: driverRow.driver.totalRides,
      createdAt: driverRow.driver.createdAt,
    },
    documents: docs,
    bookings: assignedBookings.map((row) => ({
      ...row.booking,
      studentName: row.studentProfile.fullName,
      studentPhone: row.studentProfile.phone,
      collegeName: row.student.collegeName,
    })),
    rideHistory: history,
  };
}

// POST /api/driver/register
driverRouter.post('/register', async (req, res) => {
  try {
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
      return res.status(400).json({ error: 'All driver details, EV bike info, and 5 documents are required.' });
    }

    const cleanPhone = String(phone).replace(/\s+/g, '');
    if (!/^\+?[0-9]{10,14}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid mobile number.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const cleanReg = String(vehicleRegNumber).trim().toUpperCase();

    const existingProf = await db
      .select({ id: profiles.id })
      .from(profiles)
      .where(or(eq(profiles.email, cleanEmail), eq(profiles.phone, cleanPhone)))
      .limit(1);
    if (existingProf.length > 0) {
      return res.status(409).json({ error: 'A profile with this email or phone already exists.' });
    }

    const existingReg = await db
      .select({ id: drivers.id })
      .from(drivers)
      .where(eq(drivers.vehicleRegNumber, cleanReg))
      .limit(1);
    if (existingReg.length > 0) {
      return res.status(409).json({ error: 'This vehicle registration number is already registered.' });
    }

    const profilePhotoUrl = saveBase64Image(profilePhotoData, 'driver_profile');
    const drivingLicenceUrl = saveBase64Image(drivingLicenceData, 'driver_licence');
    const aadhaarUrl = saveBase64Image(aadhaarData, 'driver_aadhaar');
    const rcDocumentUrl = saveBase64Image(rcDocumentData, 'driver_rc');
    const vehiclePhotoUrl = saveBase64Image(vehiclePhotoData, 'driver_vehicle');
    const passwordHash = hashPassword(String(password));

    const created = await db.transaction(async (tx) => {
      const [profile] = await tx
        .insert(profiles)
        .values({
          role: 'driver',
          fullName: String(fullName).trim(),
          phone: cleanPhone,
          email: cleanEmail,
          passwordHash,
          avatarUrl: profilePhotoUrl,
        })
        .returning();

      const [driver] = await tx
        .insert(drivers)
        .values({
          profileId: profile.id,
          evBikeModel: String(evBikeModel).trim(),
          vehicleRegNumber: cleanReg,
          approvalStatus: 'pending',
          isOnline: false,
        })
        .returning();

      await tx.insert(driverDocuments).values([
        { driverId: driver.id, docType: 'profile_photo', fileUrl: profilePhotoUrl },
        { driverId: driver.id, docType: 'driving_licence', fileUrl: drivingLicenceUrl },
        { driverId: driver.id, docType: 'aadhaar', fileUrl: aadhaarUrl },
        { driverId: driver.id, docType: 'rc_document', fileUrl: rcDocumentUrl },
        { driverId: driver.id, docType: 'vehicle_photo', fileUrl: vehiclePhotoUrl },
      ]);

      return { profile, driver };
    });

    await createNotification({
      recipientRole: 'admin',
      title: 'New EV Driver Application',
      body: `${created.profile.fullName} (${created.driver.evBikeModel} · ${created.driver.vehicleRegNumber}) submitted documents for approval.`,
      eventType: 'driver_registered',
    });
    broadcastToAdmin('admin:refresh', { reason: 'driver_registered', driverId: created.driver.id });

    const token = signSessionToken({
      profileId: created.profile.id,
      role: 'driver',
      email: created.profile.email,
    });

    const state = await hydrateDriverState(created.driver.id);
    return res.status(201).json({ token, ...state });
  } catch (error: any) {
    console.error('Driver register error:', error);
    return res.status(500).json({ error: error.message || 'Driver registration failed.' });
  }
});

// POST /api/driver/login
driverRouter.post('/login', async (req, res) => {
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
          eq(profiles.role, 'driver'),
          isEmail ? eq(profiles.email, clean.toLowerCase()) : eq(profiles.phone, clean.replace(/\s+/g, ''))
        )
      )
      .limit(1);

    if (!profile || !profile.passwordHash || !verifyPassword(String(password), profile.passwordHash)) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const [driver] = await db.select().from(drivers).where(eq(drivers.profileId, profile.id)).limit(1);
    if (!driver) return res.status(404).json({ error: 'Driver record not found.' });

    const token = signSessionToken({
      profileId: profile.id,
      role: 'driver',
      email: profile.email,
    });

    const state = await hydrateDriverState(driver.id);
    return res.json({ token, ...state });
  } catch (error: any) {
    console.error('Driver login error:', error);
    return res.status(500).json({ error: 'Driver login failed.' });
  }
});

// POST /api/driver/firebase-login
driverRouter.post('/firebase-login', async (req, res) => {
  try {
    const { idToken } = req.body || {};
    if (!idToken) return res.status(400).json({ error: 'Missing idToken' });
    const decoded = await adminAuth.verifyIdToken(idToken);
    const email = (decoded.email || '').toLowerCase();
    const [profile] = await db
      .select()
      .from(profiles)
      .where(and(eq(profiles.role, 'driver'), eq(profiles.email, email)))
      .limit(1);

    if (!profile) {
      return res.status(404).json({ error: 'No driver account is registered with this Google email. Please register first.' });
    }
    const [driver] = await db.select().from(drivers).where(eq(drivers.profileId, profile.id)).limit(1);
    if (!driver) return res.status(404).json({ error: 'Driver record missing.' });

    const token = signSessionToken({ profileId: profile.id, role: 'driver', email: profile.email });
    const state = await hydrateDriverState(driver.id);
    return res.json({ token, ...state });
  } catch {
    return res.status(401).json({ error: 'Invalid Google sign-in token.' });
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
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const [driver] = await db.select().from(drivers).where(eq(drivers.id, driverId)).limit(1);
    if (!driver) return res.status(404).json({ error: 'Driver not found.' });
    if (driver.approvalStatus !== 'approved') {
      return res.status(403).json({ error: 'Admin approval is mandatory before going online.' });
    }

    const isOnline = Boolean(req.body?.isOnline);
    const [updated] = await db
      .update(drivers)
      .set({ isOnline })
      .where(eq(drivers.id, driverId))
      .returning();

    broadcastToAdmin('admin:refresh', { reason: 'driver_status_changed', driverId });
    return res.json({ driver: updated });
  } catch {
    return res.status(500).json({ error: 'Failed to update driver availability.' });
  }
});

// POST /api/driver/bookings/:id/respond
driverRouter.post('/bookings/:id/respond', requireAuth('driver'), async (req: AuthedRequest, res) => {
  try {
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const bookingId = Number(req.params.id);
    const { action, reason } = req.body || {};
    if (action !== 'accept' && action !== 'reject') {
      return res.status(400).json({ error: 'Action must be accept or reject.' });
    }

    const outcome = await db.transaction(async (tx) => {
      const [booking] = await tx
        .select()
        .from(bookings)
        .where(and(eq(bookings.id, bookingId), eq(bookings.driverId, driverId)))
        .limit(1);

      if (!booking) throw new Error('Assigned booking not found.');
      if (booking.status !== 'driver_assigned') {
        throw new Error(`Booking cannot be modified from status ${booking.status}.`);
      }

      const [driverRow] = await tx
        .select({
          driver: drivers,
          profile: profiles,
        })
        .from(drivers)
        .innerJoin(profiles, eq(drivers.profileId, profiles.id))
        .where(eq(drivers.id, driverId))
        .limit(1);

      const [photoDoc] = await tx
        .select()
        .from(driverDocuments)
        .where(and(eq(driverDocuments.driverId, driverId), eq(driverDocuments.docType, 'profile_photo')))
        .limit(1);

      if (action === 'accept') {
        const [updatedBooking] = await tx
          .update(bookings)
          .set({ status: 'driver_accepted' })
          .where(eq(bookings.id, bookingId))
          .returning();

        const otpCode = generateFourDigitOtp();
        const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
        await tx
          .insert(bookingOtp)
          .values({
            bookingId,
            otpCode,
            isUsed: false,
            expiresAt,
          })
          .onConflictDoUpdate({
            target: bookingOtp.bookingId,
            set: { otpCode, isUsed: false, expiresAt, usedAt: null },
          });

        return { action, booking: updatedBooking, otpCode, expiresAt, driverRow, photoUrl: photoDoc?.fileUrl || null };
      } else {
        const [updatedBooking] = await tx
          .update(bookings)
          .set({
            status: 'driver_rejected',
            driverId: null,
            rejectionReason: String(reason || 'Driver unavailable').trim(),
          })
          .where(eq(bookings.id, bookingId))
          .returning();

        return { action, booking: updatedBooking, driverRow, photoUrl: null };
      }
    });

    if (outcome.action === 'accept') {
      await appendStudentChatMessage({
        studentId: outcome.booking.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Driver accepted booking ${outcome.booking.bookingCode}! Ride starting reminder: Please be ready at ${outcome.booking.pickupAddress} at ${outcome.booking.pickupTime}.`,
        metadataJson: {
          event: 'driver_accepted',
          bookingId: outcome.booking.id,
          bookingCode: outcome.booking.bookingCode,
        },
      });

      await appendStudentChatMessage({
        studentId: outcome.booking.studentId,
        senderRole: 'assistant',
        messageType: 'driver_card',
        content: `Driver details available for ${outcome.booking.bookingCode}`,
        metadataJson: {
          event: 'driver_details',
          bookingId: outcome.booking.id,
          bookingCode: outcome.booking.bookingCode,
          driverName: outcome.driverRow.profile.fullName,
          driverPhone: outcome.driverRow.profile.phone,
          evBikeModel: outcome.driverRow.driver.evBikeModel,
          vehicleRegNumber: outcome.driverRow.driver.vehicleRegNumber,
          photoUrl: outcome.photoUrl,
        },
      });

      await appendStudentChatMessage({
        studentId: outcome.booking.studentId,
        senderRole: 'assistant',
        messageType: 'otp_card',
        content: `OTP generated for booking ${outcome.booking.bookingCode}. Share this single-use code with your EV bike driver to start the ride.`,
        metadataJson: {
          event: 'otp_generated',
          bookingId: outcome.booking.id,
          bookingCode: outcome.booking.bookingCode,
          otpCode: outcome.otpCode,
          expiresAt: outcome.expiresAt!.toISOString(),
        },
      });

      broadcastToStudent(outcome.booking.studentId, 'student:refresh', { reason: 'driver_accepted' });
      broadcastToAdmin('admin:refresh', { reason: 'driver_accepted', bookingId: outcome.booking.id });
    } else {
      await appendStudentChatMessage({
        studentId: outcome.booking.studentId,
        senderRole: 'assistant',
        messageType: 'status_card',
        content: `Your previously assigned driver could not take ${outcome.booking.bookingCode}. Admin is assigning another EV bike driver shortly.`,
        metadataJson: {
          event: 'driver_rejected',
          bookingId: outcome.booking.id,
          bookingCode: outcome.booking.bookingCode,
        },
      });

      await createNotification({
        recipientRole: 'admin',
        title: `Driver Rejected Booking ${outcome.booking.bookingCode}`,
        body: 'Please assign another available EV bike driver.',
        eventType: 'driver_rejected',
      });
      broadcastToStudent(outcome.booking.studentId, 'student:refresh', { reason: 'driver_rejected' });
      broadcastToAdmin('admin:refresh', { reason: 'driver_rejected', bookingId: outcome.booking.id });
    }

    return res.json({ booking: outcome.booking });
  } catch (error: any) {
    console.error('Driver respond error:', error);
    return res.status(400).json({ error: error.message || 'Failed to respond to booking.' });
  }
});

// POST /api/driver/bookings/:id/verify-otp
driverRouter.post('/bookings/:id/verify-otp', requireAuth('driver'), async (req: AuthedRequest, res) => {
  try {
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const bookingId = Number(req.params.id);
    const otpInput = String(req.body?.otp || '').trim();
    if (!/^\d{4}$/.test(otpInput)) {
      return res.status(400).json({ error: 'Enter the 4-digit ride OTP from the student.' });
    }

    const updatedBooking = await db.transaction(async (tx) => {
      const [booking] = await tx
        .select()
        .from(bookings)
        .where(and(eq(bookings.id, bookingId), eq(bookings.driverId, driverId)))
        .limit(1);

      if (!booking) throw new Error('Booking not found.');
      if (booking.status !== 'driver_accepted') {
        throw new Error('Booking must be accepted before starting the ride.');
      }

      const [otpRow] = await tx
        .select()
        .from(bookingOtp)
        .where(eq(bookingOtp.bookingId, bookingId))
        .limit(1);

      if (!otpRow) throw new Error('No OTP generated for this booking.');
      if (otpRow.isUsed) throw new Error('This OTP has already been used.');
      if (otpRow.expiresAt <= new Date()) throw new Error('This OTP has expired.');
      if (otpRow.otpCode !== otpInput) throw new Error('Incorrect OTP. Please verify with the student.');

      await tx
        .update(bookingOtp)
        .set({ isUsed: true, usedAt: new Date() })
        .where(and(eq(bookingOtp.id, otpRow.id), eq(bookingOtp.isUsed, false)));

      const [started] = await tx
        .update(bookings)
        .set({ status: 'ride_started', startedAt: new Date() })
        .where(eq(bookings.id, bookingId))
        .returning();

      return started;
    });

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
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const { lat, lng, heading, accuracy, bookingId } = req.body || {};
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ error: 'Valid lat and lng numbers are required.' });
    }

    let validBooking: typeof bookings.$inferSelect | null = null;
    if (typeof bookingId === 'number') {
      const [b] = await db
        .select()
        .from(bookings)
        .where(
          and(
            eq(bookings.id, bookingId),
            eq(bookings.driverId, driverId),
            eq(bookings.status, 'ride_started')
          )
        )
        .limit(1);
      validBooking = b || null;
    }

    const [loc] = await db
      .insert(driverLocations)
      .values({
        driverId,
        bookingId: validBooking ? validBooking.id : null,
        lat,
        lng,
        heading: typeof heading === 'number' ? heading : null,
        accuracy: typeof accuracy === 'number' ? accuracy : null,
      })
      .returning();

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
    const driverId = req.auth?.driverId;
    if (!driverId) return res.status(404).json({ error: 'Driver not found.' });

    const bookingId = Number(req.params.id);
    const PAYOUT_INR = 45;

    const completed = await db.transaction(async (tx) => {
      const [booking] = await tx
        .select()
        .from(bookings)
        .where(and(eq(bookings.id, bookingId), eq(bookings.driverId, driverId)))
        .limit(1);

      if (!booking) throw new Error('Booking not found.');
      if (booking.status !== 'ride_started') {
        throw new Error('Only an active started ride can be completed.');
      }

      const [updatedBooking] = await tx
        .update(bookings)
        .set({ status: 'completed', completedAt: new Date() })
        .where(eq(bookings.id, bookingId))
        .returning();

      await tx.insert(rideHistory).values({
        bookingId: updatedBooking.id,
        studentId: updatedBooking.studentId,
        driverId,
        pickupAddress: updatedBooking.pickupAddress,
        dropAddress: updatedBooking.dropAddress,
        rideDate: updatedBooking.rideDate,
        pickupTime: updatedBooking.pickupTime,
        fareCoveredBySubscription: true,
        driverPayoutInr: PAYOUT_INR,
      });

      const [drv] = await tx.select().from(drivers).where(eq(drivers.id, driverId)).limit(1);
      if (drv) {
        await tx
          .update(drivers)
          .set({
            totalRides: drv.totalRides + 1,
            totalEarnings: drv.totalEarnings + PAYOUT_INR,
          })
          .where(eq(drivers.id, driverId));
      }

      return updatedBooking;
    });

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
