import { HttpError } from "../auth/errors.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const QUANTITY_PATTERN = /^(?:0|[1-9]\d{0,10})(?:\.\d{1,3})?$/;
export const MONEY_PATTERN = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/;

export function requireObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "A JSON object is required.");
  }

  return value;
}

export function rejectUnknownFields(body, allowed) {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new HttpError(400, `Unsupported field: ${unknown[0]}.`);
  }
}

export function requireText(value, field, { min = 1, max = 120 } = {}) {
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} must be a string.`);
  }

  const result = value.trim();
  if (result.length < min || result.length > max) {
    throw new HttpError(400, `${field} must be between ${min} and ${max} characters.`);
  }

  return result;
}

export function optionalText(value, field, options = {}) {
  if (value === undefined || value === null) {
    return null;
  }

  const result = requireText(value, field, { min: 0, ...options });
  return result.length === 0 ? null : result;
}

export function requireDecimal(value, field, pattern = QUANTITY_PATTERN, { allowZero = false } = {}) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new HttpError(400, `${field} must be a positive decimal number.`);
  }

  const decimal = String(value);
  const number = Number(decimal);
  if (!pattern.test(decimal) || (allowZero ? number < 0 : number <= 0)) {
    throw new HttpError(400, `${field} must be a positive decimal number with supported precision.`);
  }

  return decimal;
}

export function optionalDecimal(value, field, pattern = QUANTITY_PATTERN) {
  if (value === undefined || value === null) {
    return null;
  }

  return requireDecimal(value, field, pattern);
}

export function requireInteger(value, field, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new HttpError(400, `${field} must be an integer between ${min} and ${max}.`);
  }

  return number;
}

export function requireBoolean(value, field) {
  if (typeof value !== "boolean") {
    throw new HttpError(400, `${field} must be a boolean.`);
  }

  return value;
}

export function requireEnum(value, field, allowed) {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new HttpError(400, `${field} must be one of: ${allowed.join(", ")}.`);
  }

  return value;
}

export function requireUuid(value, field = "id") {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new HttpError(400, `${field} must be a valid UUID.`);
  }

  return value.toLowerCase();
}

export function optionalUuid(value, field) {
  if (value === undefined || value === null) {
    return null;
  }

  return requireUuid(value, field);
}

export function requireDate(value, field) {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) {
    throw new HttpError(400, `${field} must be a date in YYYY-MM-DD format.`);
  }

  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, `${field} must be a valid calendar date.`);
  }

  return value;
}

export function optionalDate(value, field) {
  if (value === undefined || value === null) {
    return null;
  }

  return requireDate(value, field);
}

export function requireTimestamp(value, field) {
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} must be an ISO 8601 timestamp.`);
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, `${field} must be an ISO 8601 timestamp.`);
  }

  return date;
}

export function requireCoordinate(value, field, limit) {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > limit) {
    throw new HttpError(400, `${field} must be a number between -${limit} and ${limit}.`);
  }

  return value;
}

export function parsePagination(query, { defaultLimit = 20, maxLimit = 100 } = {}) {
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit);
  const offset = query.offset === undefined ? 0 : Number(query.offset);

  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new HttpError(400, `limit must be an integer between 1 and ${maxLimit}.`);
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000_000) {
    throw new HttpError(400, "offset must be a non-negative integer.");
  }

  return { limit, offset };
}
