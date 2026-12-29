import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { asyncRoute } from "../http.js";
import { authenticate, optionalAuthenticate, requireRole } from "../auth/middleware.js";
import { HttpError } from "../auth/errors.js";
import { resolveDistrict } from "../lib/districts.js";
import {
  optionalText,
  rejectUnknownFields,
  requireBoolean,
  requireCoordinate,
  requireObject,
  requireText,
  requireUuid,
} from "../lib/validation.js";

const router = Router();
const FIELDS = ["name", "district", "sector", "address", "latitude", "longitude", "isActive"];

function hub(row) {
  return {
    id: row.id,
    name: row.name,
    district: row.district,
    sector: row.sector,
    address: row.address,
    latitude: row.latitude,
    longitude: row.longitude,
    isActive: row.is_active,
  };
}

// Open hubs for everyone. Admins can add ?includeClosed=true to manage closed hubs too.
router.get("/", optionalAuthenticate, asyncRoute(async (request, response) => {
  const district = request.query.district ? await resolveDistrict(pool, request.query.district) : null;
  const includeClosed = request.query.includeClosed === "true" && request.authUser?.role === "admin";
  const result = await pool.query(
    `SELECT * FROM delivery_hubs
     WHERE ($2 OR is_active = TRUE) AND ($1::text IS NULL OR district = $1)
     ORDER BY is_active DESC, district, name`,
    [district, includeClosed],
  );
  response.json({ items: result.rows.map(hub) });
}));

async function validateHub(body, { partial }) {
  rejectUnknownFields(body, FIELDS);
  const values = {};
  if (!partial || Object.hasOwn(body, "name")) {
    values.name = requireText(body.name, "name");
  }
  if (!partial || Object.hasOwn(body, "district")) {
    values.district = await resolveDistrict(pool, body.district);
  }
  if (Object.hasOwn(body, "sector")) {
    values.sector = optionalText(body.sector, "sector");
  }
  if (Object.hasOwn(body, "address")) {
    values.address = optionalText(body.address, "address", { max: 300 });
  }
  if (Object.hasOwn(body, "latitude") || Object.hasOwn(body, "longitude")) {
    if (body.latitude === null && body.longitude === null) {
      values.latitude = null;
      values.longitude = null;
    } else {
      values.latitude = requireCoordinate(body.latitude, "latitude", 90);
      values.longitude = requireCoordinate(body.longitude, "longitude", 180);
    }
  }
  if (Object.hasOwn(body, "isActive")) {
    values.isActive = requireBoolean(body.isActive, "isActive");
  }

  return values;
}

router.post("/", authenticate, requireRole("admin"), asyncRoute(async (request, response) => {
  const values = await validateHub(requireObject(request.body), { partial: false });
  const result = await pool.query(
    `INSERT INTO delivery_hubs (id, name, district, sector, address, latitude, longitude, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [randomUUID(), values.name, values.district, values.sector ?? null, values.address ?? null,
      values.latitude ?? null, values.longitude ?? null, request.authUser.id],
  );
  response.status(201).json({ hub: hub(result.rows[0]) });
}));

router.patch("/:hubId", authenticate, requireRole("admin"), asyncRoute(async (request, response) => {
  const id = requireUuid(request.params.hubId, "hubId");
  const values = await validateHub(requireObject(request.body), { partial: true });
  const columns = {
    name: "name",
    district: "district",
    sector: "sector",
    address: "address",
    latitude: "latitude",
    longitude: "longitude",
    isActive: "is_active",
  };
  const entries = Object.entries(values);
  if (entries.length === 0) {
    throw new HttpError(400, "At least one hub field is required.");
  }

  const params = entries.map(([, value]) => value);
  params.push(id);
  const result = await pool.query(
    `UPDATE delivery_hubs
     SET ${entries.map(([field], index) => `${columns[field]} = $${index + 1}`).join(", ")}
     WHERE id = $${params.length}
     RETURNING *`,
    params,
  );
  if (result.rowCount === 0) {
    throw new HttpError(404, "Delivery hub not found.");
  }

  response.json({ hub: hub(result.rows[0]) });
}));

export default router;
