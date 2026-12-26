import { splitProportionally, toFrancs } from "../lib/money.js";

// Placeholder transport rates in RWF. Replace them with the per-kilometre costs learned
// from driver interviews (research phase 3) through the environment variables below.
function rate(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number.`);
  }

  return value;
}

export function transportRates() {
  return {
    baseFeeRwf: rate("TRANSPORT_BASE_FEE_RWF", 5000),
    perKmRwf: rate("TRANSPORT_RATE_PER_KM_RWF", 400),
    perTonneKmRwf: rate("TRANSPORT_RATE_PER_TONNE_KM_RWF", 150),
  };
}

/** Transport cost for one trip: base fee + distance charge + weight-distance charge. */
export function quoteTransport({ distanceKm, weightKg }, rates = transportRates()) {
  const tonnes = Number(weightKg) / 1000;
  return toFrancs(
    rates.baseFeeRwf
    + rates.perKmRwf * Number(distanceKm)
    + rates.perTonneKmRwf * tonnes * Number(distanceKm),
  );
}

/** Each buyer pays a share of the transport cost proportional to the weight they ordered. */
export function shareTransport(totalRwf, participantWeightsKg) {
  return splitProportionally(totalRwf, participantWeightsKg);
}

export function goodsAmount(quantity, pricePerUnitRwf) {
  return toFrancs(Number(quantity) * Number(pricePerUnitRwf));
}
