// Money is handled in whole Rwandan francs: mobile money in RWF has no smaller unit.

export function toFrancs(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(`Invalid money amount: ${value}`);
  }

  return Math.round(number);
}

/**
 * Splits `total` francs across `weights` so the parts are whole francs that add up
 * exactly to `total` (largest-remainder method). Zero total weight splits evenly.
 */
export function splitProportionally(total, weights) {
  const amount = toFrancs(total);
  if (weights.length === 0) {
    return [];
  }

  const numericWeights = weights.map(Number);
  const weightSum = numericWeights.reduce((sum, weight) => sum + weight, 0);
  const shares = numericWeights.map((weight) => (
    weightSum > 0 ? (amount * weight) / weightSum : amount / weights.length
  ));
  const parts = shares.map(Math.floor);
  let remainder = amount - parts.reduce((sum, part) => sum + part, 0);
  const order = shares
    .map((share, index) => ({ index, fraction: share - Math.floor(share) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);

  for (const { index } of order) {
    if (remainder <= 0) {
      break;
    }
    parts[index] += 1;
    remainder -= 1;
  }

  return parts;
}

function percentFromEnv(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return 0;
  }

  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 50) {
    throw new Error(`${name} must be a number between 0 and 50.`);
  }

  return value;
}

/** Platform commission on goods sold, taken from the farmer's proceeds. Default 0 (farmers stay free). */
export function marketplaceCommissionPercent() {
  return percentFromEnv("MARKETPLACE_COMMISSION_PERCENT");
}

/** Platform service fee on each transport job, taken from the driver's fee. Default 0. */
export function transportFeePercent() {
  return percentFromEnv("TRANSPORT_FEE_PERCENT");
}

export function applyPercentDeduction(amount, percent) {
  const francs = toFrancs(amount);
  const fee = Math.round((francs * percent) / 100);
  return { net: francs - fee, fee };
}
