import { validatePhotoReference } from "../uploads/routes.js";
import { Router } from "express";
import { pool, withTransaction } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import { applyPercentDeduction, transportFeePercent } from "../lib/money.js";
import {
  optionalDate,
  optionalText,
  parsePagination,
  rejectUnknownFields,
  requireBoolean,
  requireDate,
  requireDecimal,
  requireEnum,
  requireObject,
  requireText,
  requireUuid,
} from "../lib/validation.js";
import { notify, scheduleSmsFlush } from "../notifications/service.js";
import { schedulePayoutProcessing } from "../payments/service.js";
import {
  acceptJob,
  confirmDelivery,
  confirmPickup,
  eligibleDriverProfile,
  releaseJob,
  remainingCapacity,
} from "./service.js";

const router = Router();
const VEHICLE_TYPES = ["motorcycle", "pickup", "van", "truck"];
const PROFILE_FIELDS = [
  "nationalId", "licenseNumber", "licenseExpiresOn", "vehiclePlate", "vehicleType", "capacityKg",
  "isCovered", "isRefrigerated", "insurancePolicyNumber", "insuranceExpiresOn", "transportPermitNumber",
  "homeDistrict",
];

function driverProfile(row, { includeIdentity = true } = {}) {
  return {
    userId: row.user_id,
    fullName: row.full_name,
    ...(includeIdentity ? {
      phone: row.phone,
      nationalId: row.national_id,
      licenseNumber: row.license_number,
      insurancePolicyNumber: row.insurance_policy_number,
      transportPermitNumber: row.transport_permit_number,
    } : {}),
    licenseExpiresOn: row.license_expires_on,
    insuranceExpiresOn: row.insurance_expires_on,
    vehiclePlate: row.vehicle_plate,
    vehicleType: row.vehicle_type,
    capacityKg: row.capacity_kg,
    isCovered: row.is_covered,
    isRefrigerated: row.is_refrigerated,
    homeDistrict: row.home_district,
    verificationStatus: row.verification_status,
    verificationNote: row.verification_note,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function loadProfile(db, userId) {
  const result = await db.query(
    `SELECT dp.*, u.full_name, u.phone
     FROM driver_profiles dp JOIN users u ON u.id = dp.user_id
     WHERE dp.user_id = $1`,
    [userId],
  );
  return result.rows[0];
}

const jobColumns = `
  j.*, TO_CHAR(j.scheduled_date, 'YYYY-MM-DD') AS scheduled_on,
  o.crop_name, o.unit, o.status AS order_status, o.farmer_id,
  h.name AS hub_name, h.district AS hub_district, h.sector AS hub_sector, h.address AS hub_address,
  f.full_name AS farmer_name, f.phone AS farmer_phone,
  d.full_name AS driver_name, d.phone AS driver_phone, dp.vehicle_plate, dp.vehicle_type
`;

const jobJoins = `
  JOIN group_orders o ON o.id = j.group_order_id
  JOIN delivery_hubs h ON h.id = j.hub_id
  JOIN users f ON f.id = o.farmer_id
  LEFT JOIN users d ON d.id = j.driver_id
  LEFT JOIN driver_profiles dp ON dp.user_id = j.driver_id
`;

/**
 * @param {"public"|"driver"|"farmer"|"buyer"|"admin"} viewer what the requester may see:
 * contact details appear only once a driver is assigned, and codes only to whoever must hand them over.
 */
function transportJob(row, viewer) {
  const assigned = row.driver_id !== null;
  const job = {
    id: row.id,
    groupOrderId: row.group_order_id,
    status: row.status,
    cropName: row.crop_name,
    scheduledDate: row.scheduled_on,
    weightKg: row.weight_kg,
    distanceKm: row.distance_km,
    requiresCovered: row.requires_covered,
    driverFeeRwf: String(applyPercentDeduction(row.fee_rwf, transportFeePercent()).net),
    pickup: { district: row.pickup_district, sector: row.pickup_sector },
    dropoff: {
      hubId: row.hub_id,
      name: row.hub_name,
      district: row.hub_district,
      sector: row.hub_sector,
      address: row.hub_address,
    },
    timeline: {
      createdAt: row.created_at,
      assignedAt: row.assigned_at,
      pickedUpAt: row.picked_up_at,
      deliveredAt: row.delivered_at,
      cancelledAt: row.cancelled_at,
    },
  };

  if (assigned && viewer !== "public") {
    job.driver = {
      id: row.driver_id,
      fullName: row.driver_name,
      phone: row.driver_phone,
      vehiclePlate: row.vehicle_plate,
      vehicleType: row.vehicle_type,
    };
    job.farmer = { fullName: row.farmer_name, phone: row.farmer_phone };
  }
  if (viewer === "farmer" && ["open", "assigned"].includes(row.status)) {
    // The farmer gives this code to the driver at pickup.
    job.pickupCode = row.pickup_code;
  }
  if (viewer === "admin") {
    job.pickupCodeAttempts = row.pickup_code_attempts;
    job.deliveryCodeAttempts = row.delivery_code_attempts;
    job.pickupPhotoUrl = row.pickup_photo_url;
    job.deliveryPhotoUrl = row.delivery_photo_url;
  }

  return job;
}


router.use(authenticate);

// ---- Driver profiles ----

router.get("/drivers/me", requireRole("driver"), asyncRoute(async (request, response) => {
  const profile = await loadProfile(pool, request.authUser.id);
  if (!profile) {
    throw new HttpError(404, "You have not created a driver profile yet.");
  }

  response.json({ profile: driverProfile(profile) });
}));

// Any change sends the profile back for verification.
router.put("/drivers/me", requireRole("driver"), asyncRoute(async (request, response) => {
  const body = requireObject(request.body);
  rejectUnknownFields(body, PROFILE_FIELDS);
  const today = new Date().toISOString().slice(0, 10);
  const licenseExpiresOn = requireDate(body.licenseExpiresOn, "licenseExpiresOn");
  const insuranceExpiresOn = requireDate(body.insuranceExpiresOn, "insuranceExpiresOn");
  if (licenseExpiresOn < today || insuranceExpiresOn < today) {
    throw new HttpError(400, "Driving licence and insurance must not be expired.");
  }

  const values = [
    request.authUser.id,
    requireText(body.nationalId, "nationalId", { min: 5, max: 32 }),
    requireText(body.licenseNumber, "licenseNumber", { min: 3, max: 32 }),
    licenseExpiresOn,
    requireText(body.vehiclePlate, "vehiclePlate", { min: 3, max: 16 }).replace(/\s+/g, "").toUpperCase(),
    requireEnum(body.vehicleType, "vehicleType", VEHICLE_TYPES),
    requireDecimal(body.capacityKg, "capacityKg", /^(?:0|[1-9]\d{0,7})(?:\.\d)?$/),
    body.isCovered === undefined ? false : requireBoolean(body.isCovered, "isCovered"),
    body.isRefrigerated === undefined ? false : requireBoolean(body.isRefrigerated, "isRefrigerated"),
    requireText(body.insurancePolicyNumber, "insurancePolicyNumber", { min: 3, max: 64 }),
    insuranceExpiresOn,
    optionalText(body.transportPermitNumber, "transportPermitNumber", { max: 64 }),
    await resolveDistrict(pool, body.homeDistrict ?? request.authUser.district, "homeDistrict"),
  ];

  await pool.query(
    `INSERT INTO driver_profiles (
       user_id, national_id, license_number, license_expires_on, vehicle_plate, vehicle_type, capacity_kg,
       is_covered, is_refrigerated, insurance_policy_number, insurance_expires_on, transport_permit_number,
       home_district
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (user_id) DO UPDATE SET
       national_id = EXCLUDED.national_id,
       license_number = EXCLUDED.license_number,
       license_expires_on = EXCLUDED.license_expires_on,
       vehicle_plate = EXCLUDED.vehicle_plate,
       vehicle_type = EXCLUDED.vehicle_type,
       capacity_kg = EXCLUDED.capacity_kg,
       is_covered = EXCLUDED.is_covered,
       is_refrigerated = EXCLUDED.is_refrigerated,
       insurance_policy_number = EXCLUDED.insurance_policy_number,
       insurance_expires_on = EXCLUDED.insurance_expires_on,
       transport_permit_number = EXCLUDED.transport_permit_number,
       home_district = EXCLUDED.home_district,
       verification_status = CASE
         WHEN driver_profiles.verification_status = 'suspended' THEN 'suspended'
         ELSE 'pending'
       END,
       updated_at = NOW()`,
    values,
  );

  response.json({ profile: driverProfile(await loadProfile(pool, request.authUser.id)) });
}));

router.get("/drivers", requireRole("admin"), asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const status = request.query.status === undefined
    ? null
    : requireEnum(request.query.status, "status", ["pending", "approved", "rejected", "suspended"]);
  const result = await pool.query(
    `SELECT dp.*, u.full_name, u.phone,
            (SELECT COUNT(*)::int FROM driver_no_shows n
             WHERE n.driver_id = dp.user_id AND n.created_at >= NOW() - INTERVAL '90 days') AS no_shows_90_days
     FROM driver_profiles dp JOIN users u ON u.id = dp.user_id
     WHERE ($1::text IS NULL OR dp.verification_status = $1)
     ORDER BY dp.updated_at, dp.user_id
     LIMIT $2 OFFSET $3`,
    [status, limit, offset],
  );
  response.json({
    items: result.rows.map((row) => ({ ...driverProfile(row), noShows90Days: row.no_shows_90_days })),
    pagination: { limit, offset },
  });
}));

router.post("/drivers/:userId/review", requireRole("admin"), asyncRoute(async (request, response) => {
  const userId = requireUuid(request.params.userId, "userId");
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["decision", "note"]);
  const decision = requireEnum(body.decision, "decision", ["approved", "rejected", "suspended"]);
  const note = optionalText(body.note, "note", { max: 500 });

  await withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE driver_profiles
       SET verification_status = $2, verification_note = $3, reviewed_by = $4, reviewed_at = NOW(), updated_at = NOW()
       WHERE user_id = $1`,
      [userId, decision, note, request.authUser.id],
    );
    if (result.rowCount === 0) {
      throw new HttpError(404, "Driver profile not found.");
    }

    await notify(client, {
      userId,
      type: "driver.reviewed",
      params: { status: decision, note: note ?? "" },
      sms: true,
    });
  });
  scheduleSmsFlush();
  response.json({ profile: driverProfile(await loadProfile(pool, userId)) });
}));

// ---- Jobs ----

router.get("/jobs", requireRole("driver"), asyncRoute(async (request, response) => {
  const profile = await eligibleDriverProfile(pool, request.authUser.id);
  const { limit, offset } = parsePagination(request.query);
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const hubDistrict = request.query.hubDistrict ? await resolveDistrict(pool, request.query.hubDistrict) : null;
  const date = optionalDate(request.query.date, "date");

  const result = await pool.query(
    `SELECT ${jobColumns}
     FROM transport_jobs j ${jobJoins}
     WHERE j.status = 'open'
       AND ($1::text IS NULL OR j.pickup_district = $1)
       AND ($2::text IS NULL OR h.district = $2)
       AND ($3::date IS NULL OR j.scheduled_date = $3)
       AND j.weight_kg <= $4
       AND (j.requires_covered = FALSE OR $5)
     ORDER BY j.scheduled_date, j.created_at
     LIMIT $6 OFFSET $7`,
    [district, hubDistrict, date, profile.capacity_kg, profile.is_covered || profile.is_refrigerated, limit, offset],
  );
  response.json({ items: result.rows.map((row) => transportJob(row, "public")), pagination: { limit, offset } });
}));

// Open jobs that can share a trip with the driver's assigned jobs: same day, same pickup
// district or same destination district, and still fitting in the vehicle.
router.get("/jobs/suggestions", requireRole("driver"), asyncRoute(async (request, response) => {
  const profile = await eligibleDriverProfile(pool, request.authUser.id);
  const assigned = await pool.query(
    `SELECT DISTINCT TO_CHAR(j.scheduled_date, 'YYYY-MM-DD') AS scheduled_on, j.pickup_district, h.district AS hub_district
     FROM transport_jobs j JOIN delivery_hubs h ON h.id = j.hub_id
     WHERE j.driver_id = $1 AND j.status = 'assigned'`,
    [request.authUser.id],
  );

  const suggestions = [];
  const seen = new Set();
  for (const trip of assigned.rows) {
    const capacity = await remainingCapacity(pool, profile, trip.scheduled_on);
    const result = await pool.query(
      `SELECT ${jobColumns}
       FROM transport_jobs j ${jobJoins}
       WHERE j.status = 'open'
         AND j.scheduled_date = $1
         AND (j.pickup_district = $2 OR h.district = $3)
         AND j.weight_kg <= $4
         AND (j.requires_covered = FALSE OR $5)
       ORDER BY j.weight_kg DESC
       LIMIT 20`,
      [trip.scheduled_on, trip.pickup_district, trip.hub_district, capacity,
        profile.is_covered || profile.is_refrigerated],
    );
    for (const row of result.rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        suggestions.push({ ...transportJob(row, "public"), remainingCapacityKg: capacity.toFixed(1) });
      }
    }
  }

  response.json({ items: suggestions });
}));

router.get("/jobs/mine", requireRole("driver"), asyncRoute(async (request, response) => {
  const { limit, offset } = parsePagination(request.query);
  const result = await pool.query(
    `SELECT ${jobColumns}
     FROM transport_jobs j ${jobJoins}
     WHERE j.driver_id = $1
     ORDER BY CASE WHEN j.status IN ('assigned', 'picked_up') THEN 0 ELSE 1 END, j.scheduled_date, j.created_at
     LIMIT $2 OFFSET $3`,
    [request.authUser.id, limit, offset],
  );
  response.json({ items: result.rows.map((row) => transportJob(row, "driver")), pagination: { limit, offset } });
}));

// The transport job of a group order, for its farmer, buyers and admins.
router.get("/orders/:orderId", asyncRoute(async (request, response) => {
  const orderId = requireUuid(request.params.orderId, "orderId");
  const result = await pool.query(
    `SELECT ${jobColumns},
            EXISTS (SELECT 1 FROM group_order_participants p
                    WHERE p.group_order_id = o.id AND p.buyer_id = $2 AND p.status IN ('joined', 'paid')) AS is_buyer
     FROM transport_jobs j ${jobJoins}
     WHERE j.group_order_id = $1`,
    [orderId, request.authUser.id],
  );
  const row = result.rows[0];
  const user = request.authUser;
  let viewer = null;
  if (row?.farmer_id === user.id) {
    viewer = "farmer";
  } else if (row?.is_buyer) {
    viewer = "buyer";
  } else if (row && user.role === "admin") {
    viewer = "admin";
  } else if (row?.driver_id === user.id) {
    viewer = "driver";
  }
  if (!viewer) {
    throw new HttpError(404, "Transport job not found.");
  }

  response.json({ job: transportJob(row, viewer) });
}));

router.get("/jobs/:jobId", asyncRoute(async (request, response) => {
  const jobId = requireUuid(request.params.jobId, "jobId");
  const result = await pool.query(`SELECT ${jobColumns} FROM transport_jobs j ${jobJoins} WHERE j.id = $1`, [jobId]);
  const row = result.rows[0];
  if (!row) {
    throw new HttpError(404, "Transport job not found.");
  }

  const user = request.authUser;
  if (user.role === "admin") {
    return response.json({ job: transportJob(row, "admin") });
  }
  if (row.driver_id === user.id) {
    return response.json({ job: transportJob(row, "driver") });
  }
  if (row.farmer_id === user.id) {
    return response.json({ job: transportJob(row, "farmer") });
  }
  if (user.role === "driver" && row.status === "open") {
    return response.json({ job: transportJob(row, "public") });
  }

  throw new HttpError(404, "Transport job not found.");
}));

router.post("/jobs/:jobId/accept", requireRole("driver"), asyncRoute(async (request, response) => {
  const jobId = requireUuid(request.params.jobId, "jobId");
  await withTransaction((client) => acceptJob(client, jobId, request.authUser.id));
  scheduleSmsFlush();
  const result = await pool.query(`SELECT ${jobColumns} FROM transport_jobs j ${jobJoins} WHERE j.id = $1`, [jobId]);
  response.json({ job: transportJob(result.rows[0], "driver") });
}));

router.post("/jobs/:jobId/release", requireRole("driver"), asyncRoute(async (request, response) => {
  const jobId = requireUuid(request.params.jobId, "jobId");
  await withTransaction((client) => releaseJob(client, jobId, request.authUser.id));
  response.status(204).end();
}));

async function confirmationBody(request) {
  const body = requireObject(request.body);
  rejectUnknownFields(body, ["code", "photoUrl"]);
  return { code: body.code, photoUrl: await validatePhotoReference(pool, body.photoUrl, request.authUser.id) };
}

router.post("/jobs/:jobId/pickup", requireRole("driver"), asyncRoute(async (request, response) => {
  const jobId = requireUuid(request.params.jobId, "jobId");
  const input = await confirmationBody(request);
  const result = await withTransaction((client) => confirmPickup(client, jobId, request.authUser.id, input));
  if (!result.ok) {
    throw new HttpError(400, "The pickup code is not correct.");
  }

  scheduleSmsFlush();
  const job = await pool.query(`SELECT ${jobColumns} FROM transport_jobs j ${jobJoins} WHERE j.id = $1`, [jobId]);
  response.json({ job: transportJob(job.rows[0], "driver") });
}));

router.post("/jobs/:jobId/deliver", requireRole("driver"), asyncRoute(async (request, response) => {
  const jobId = requireUuid(request.params.jobId, "jobId");
  const input = await confirmationBody(request);
  const result = await withTransaction((client) => confirmDelivery(client, jobId, request.authUser.id, input));
  if (!result.ok) {
    throw new HttpError(400, "The delivery code is not correct.");
  }

  scheduleSmsFlush();
  schedulePayoutProcessing();
  const job = await pool.query(`SELECT ${jobColumns} FROM transport_jobs j ${jobJoins} WHERE j.id = $1`, [jobId]);
  response.json({ job: transportJob(job.rows[0], "driver") });
}));

export default router;
