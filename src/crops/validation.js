import { HttpError } from "../auth/errors.js";
import { optionalText, requireDate } from "../lib/validation.js";

const CROP_NAME_MAX_LENGTH = 100;
const UNIT_MAX_LENGTH = 32;
const QUANTITY_PATTERN = /^(?:0|[1-9]\d{0,10})(?:\.\d{1,3})?$/;
const PRICE_PATTERN = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/;
const WEIGHT_PATTERN = /^(?:0|[1-9]\d{0,6})(?:\.\d{1,3})?$/;
const QUALITY_GRADES = ["A", "B", "C"];
const KILOGRAM_UNITS = new Set(["kg", "kgs", "kilogram", "kilograms"]);

function requireObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "A JSON object is required.");
  }

  return value;
}

function requireName(value, field, maxLength) {
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} must be a string.`);
  }

  const result = value.trim();
  if (result.length < 1 || result.length > maxLength) {
    throw new HttpError(400, `${field} must be between 1 and ${maxLength} characters.`);
  }

  return result;
}

function requireDecimal(value, field, pattern, { allowNull = false } = {}) {
  if (allowNull && value === null) {
    return null;
  }

  if (typeof value !== "string" && typeof value !== "number") {
    throw new HttpError(400, `${field} must be a positive decimal number.`);
  }

  const decimal = String(value);
  if (!pattern.test(decimal) || Number(decimal) <= 0) {
    throw new HttpError(400, `${field} must be a positive decimal number with supported precision.`);
  }

  return decimal;
}

function qualityGrade(value) {
  if (value === null) {
    return null;
  }

  if (typeof value !== "string" || !QUALITY_GRADES.includes(value.toUpperCase())) {
    throw new HttpError(400, "qualityGrade must be one of: A, B, C.");
  }

  return value.toUpperCase();
}

function booleanField(value, field) {
  if (typeof value !== "boolean") {
    throw new HttpError(400, `${field} must be a boolean.`);
  }

  return value;
}

export function isKilogramUnit(unit) {
  return KILOGRAM_UNITS.has(unit.trim().toLowerCase());
}

export function validateCropId(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new HttpError(400, "cropId must be a valid UUID.");
  }

  return value;
}

export function validateCropCreate(value) {
  const body = requireObject(value);
  const unit = requireName(body.unit, "unit", UNIT_MAX_LENGTH);
  const unitWeightKg = body.unitWeightKg === undefined || body.unitWeightKg === null
    ? (isKilogramUnit(unit) ? "1" : null)
    : requireDecimal(body.unitWeightKg, "unitWeightKg", WEIGHT_PATTERN);

  if (isKilogramUnit(unit) && Number(unitWeightKg) !== 1) {
    throw new HttpError(400, "unitWeightKg must be 1 when the unit is kilograms.");
  }

  return {
    cropName: requireName(body.cropName, "cropName", CROP_NAME_MAX_LENGTH),
    quantityAvailable: requireDecimal(body.quantityAvailable, "quantityAvailable", QUANTITY_PATTERN),
    unit,
    pricePerUnitRwf: body.pricePerUnitRwf === undefined
      ? null
      : requireDecimal(body.pricePerUnitRwf, "pricePerUnitRwf", PRICE_PATTERN, { allowNull: true }),
    unitWeightKg,
    qualityGrade: body.qualityGrade === undefined ? null : qualityGrade(body.qualityGrade),
    availableFrom: body.availableFrom === undefined || body.availableFrom === null
      ? null
      : requireDate(body.availableFrom, "availableFrom"),
    district: body.district === undefined || body.district === null
      ? null
      : requireName(body.district, "district", 120),
    sector: optionalText(body.sector, "sector", { max: 120 }),
    description: optionalText(body.description, "description", { max: 1000 }),
    isPerishable: body.isPerishable === undefined ? false : booleanField(body.isPerishable, "isPerishable"),
    // Checked against the farmer's uploads in the route.
    photoUrl: body.photoUrl ?? null,
  };
}

export function validateCropUpdate(value) {
  const body = requireObject(value);
  const fields = [
    "cropName", "quantityAvailable", "unit", "pricePerUnitRwf", "isAvailable",
    "unitWeightKg", "qualityGrade", "availableFrom", "district", "sector", "description", "isPerishable", "photoUrl",
  ];
  const unknownFields = Object.keys(body).filter((key) => !fields.includes(key));
  if (unknownFields.length > 0) {
    throw new HttpError(400, `Unsupported crop listing field: ${unknownFields[0]}.`);
  }

  const updates = {};
  if (Object.hasOwn(body, "cropName")) {
    updates.cropName = requireName(body.cropName, "cropName", CROP_NAME_MAX_LENGTH);
  }
  if (Object.hasOwn(body, "quantityAvailable")) {
    updates.quantityAvailable = requireDecimal(body.quantityAvailable, "quantityAvailable", QUANTITY_PATTERN);
  }
  if (Object.hasOwn(body, "unit")) {
    updates.unit = requireName(body.unit, "unit", UNIT_MAX_LENGTH);
  }
  if (Object.hasOwn(body, "pricePerUnitRwf")) {
    updates.pricePerUnitRwf = requireDecimal(
      body.pricePerUnitRwf,
      "pricePerUnitRwf",
      PRICE_PATTERN,
      { allowNull: true },
    );
  }
  if (Object.hasOwn(body, "isAvailable")) {
    updates.isAvailable = booleanField(body.isAvailable, "isAvailable");
  }
  if (Object.hasOwn(body, "unitWeightKg")) {
    updates.unitWeightKg = requireDecimal(body.unitWeightKg, "unitWeightKg", WEIGHT_PATTERN, { allowNull: true });
  }
  if (Object.hasOwn(body, "qualityGrade")) {
    updates.qualityGrade = qualityGrade(body.qualityGrade);
  }
  if (Object.hasOwn(body, "availableFrom")) {
    updates.availableFrom = requireDate(body.availableFrom, "availableFrom");
  }
  if (Object.hasOwn(body, "district")) {
    updates.district = requireName(body.district, "district", 120);
  }
  if (Object.hasOwn(body, "sector")) {
    updates.sector = optionalText(body.sector, "sector", { max: 120 });
  }
  if (Object.hasOwn(body, "description")) {
    updates.description = optionalText(body.description, "description", { max: 1000 });
  }
  if (Object.hasOwn(body, "isPerishable")) {
    updates.isPerishable = booleanField(body.isPerishable, "isPerishable");
  }
  if (Object.hasOwn(body, "photoUrl")) {
    updates.photoUrl = body.photoUrl ?? null;
  }
  if (Object.keys(updates).length === 0) {
    throw new HttpError(400, "At least one supported crop listing field is required.");
  }

  return updates;
}

function optionalQueryDecimal(value, field, pattern) {
  if (value === undefined || value === "") {
    return null;
  }

  return requireDecimal(value, field, pattern);
}

export function validateCropListQuery(query) {
  const limit = query.limit === undefined ? 20 : Number(query.limit);
  const offset = query.offset === undefined ? 0 : Number(query.offset);

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new HttpError(400, "limit must be an integer between 1 and 100.");
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000_000) {
    throw new HttpError(400, "offset must be a non-negative integer.");
  }

  let search = "";
  if (query.search !== undefined) {
    if (typeof query.search !== "string" || query.search.trim().length > 100) {
      throw new HttpError(400, "search must be a string of at most 100 characters.");
    }

    search = query.search.trim();
  }

  let district = "";
  if (query.district !== undefined) {
    district = requireName(query.district, "district", 120);
  }

  let province = "";
  if (query.province !== undefined) {
    province = requireName(query.province, "province", 60);
  }

  return {
    limit,
    offset,
    search,
    district,
    province,
    availableBy: query.availableBy === undefined ? null : requireDate(query.availableBy, "availableBy"),
    minQuantity: optionalQueryDecimal(query.minQuantity, "minQuantity", QUANTITY_PATTERN),
    maxPrice: optionalQueryDecimal(query.maxPrice, "maxPrice", PRICE_PATTERN),
    qualityGrade: query.qualityGrade === undefined ? null : qualityGrade(query.qualityGrade),
  };
}
