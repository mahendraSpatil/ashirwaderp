import { Medicine, Batch } from '../models/Medicine.js';
import { StockMovement } from '../models/StockMovement.js';
import { Patient } from '../models/Patient.js';

/**
 * AI demand forecasting for the pharmacy.
 *
 *  - Learns weekly consumption of each medicine from its dispensing history (StockMovement rows).
 *  - Forecasts the next weeks with Holt's damped-trend exponential smoothing. The smoothing
 *    parameters (alpha, beta) are fitted per medicine by grid search on one-step-ahead error.
 *  - Simulates FIFO consumption of the actual batches to find stock that will expire unused.
 *  - Turns the forecast into a reorder quantity with a safety stock for a 95% service level.
 */

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const PHI = 0.9; // trend damping: keeps long-range forecasts from running away
const Z_95 = 1.65; // service-level factor for safety stock
const ALPHAS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
const BETAS = [0.05, 0.1, 0.2, 0.3, 0.5];

/** Damped Holt on a series (oldest → newest). Returns forecasts and the one-step-ahead SSE. */
export function holtDamped(series, alpha, beta, horizon, phi = PHI) {
  let level = series[0];
  let trend = series.length > 1 ? series[1] - series[0] : 0;
  let sse = 0;
  for (let t = 1; t < series.length; t++) {
    const predicted = level + phi * trend;
    const err = series[t] - predicted;
    sse += err * err;
    const newLevel = alpha * series[t] + (1 - alpha) * (level + phi * trend);
    trend = beta * (newLevel - level) + (1 - beta) * phi * trend;
    level = newLevel;
  }
  const forecast = [];
  let damp = 0;
  for (let h = 1; h <= horizon; h++) {
    damp += phi ** h;
    forecast.push(Math.max(0, level + damp * trend));
  }
  return { forecast, sse, level, trend };
}

/** Choose alpha/beta with the lowest one-step-ahead error; fall back to an average for short series. */
export function fitForecast(series, horizon) {
  const n = series.length;
  const total = series.reduce((a, b) => a + b, 0);
  if (n === 0 || total === 0) {
    return { method: 'none', forecast: Array(horizon).fill(0), rmse: 0 };
  }
  if (n < 4) {
    const mean = total / n;
    const variance = series.reduce((s, x) => s + (x - mean) ** 2, 0) / n;
    return { method: 'average', forecast: Array(horizon).fill(mean), rmse: Math.sqrt(variance) };
  }
  let best = null;
  for (const alpha of ALPHAS) {
    for (const beta of BETAS) {
      const r = holtDamped(series, alpha, beta, horizon);
      if (!best || r.sse < best.sse) best = { ...r, alpha, beta };
    }
  }
  return {
    method: 'holt-damped',
    forecast: best.forecast,
    alpha: best.alpha,
    beta: best.beta,
    rmse: Math.sqrt(best.sse / (n - 1)),
  };
}

/**
 * Walk the batches in FIFO order at the forecast daily rate and report how much of each batch
 * would still be on the shelf when it expires.
 */
export function simulateExpiry(batches, dailyRate, now = new Date()) {
  const sorted = [...batches].sort((a, b) => new Date(a.expiryDate) - new Date(b.expiryDate));
  let t = 0; // days from now at which the current batch starts being used
  const atRisk = [];
  for (const b of sorted) {
    const expiresInDays = (new Date(b.expiryDate) - now) / DAY;
    if (dailyRate <= 0) {
      if (expiresInDays <= 90) atRisk.push({ batchId: b.batchId, expiryDate: b.expiryDate, quantity: b.quantity });
      continue;
    }
    const usableBeforeExpiry = Math.max(0, expiresInDays - t) * dailyRate;
    if (usableBeforeExpiry >= b.quantity) {
      t += b.quantity / dailyRate;
    } else {
      const wasted = Math.round(b.quantity - usableBeforeExpiry);
      if (wasted > 0) atRisk.push({ batchId: b.batchId, expiryDate: b.expiryDate, quantity: wasted });
      t = Math.max(t, expiresInDays);
    }
  }
  return { quantity: atRisk.reduce((s, r) => s + r.quantity, 0), batches: atRisk };
}

function weekStart(now, weeksAgo) {
  return new Date(now.getTime() - weeksAgo * WEEK);
}

const label = (d) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

// The forecast only changes when stock moves or a patient is added, so it is cached for a short
// time and dropped immediately whenever stock changes (see services/stock.js).
const CACHE_MS = 60_000;
let cache = null;
export function invalidateForecastCache() {
  cache = null;
}

export async function forecastInventory(options = {}) {
  if (!options.now && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const value = await computeForecast(options);
  if (!options.now) cache = { at: Date.now(), value };
  return value;
}

async function computeForecast({ now = new Date(), historyWeeks = 12, horizon = 6, demandWeeks = 4 } = {}) {
  const leadTimeDays = Number(process.env.FORECAST_LEAD_TIME_DAYS || 7);
  const historyStart = weekStart(now, historyWeeks);

  // Every query this forecast needs, sent together (one round trip)
  const in4 = new Date(now.getTime() + 4 * WEEK);
  const in8 = new Date(now.getTime() + 8 * WEEK);
  const [medicines, batches, movements, firstMoves, allMoves, next4Weeks, next8Weeks] = await Promise.all([
    Medicine.find().lean(),
    Batch.find().lean(),
    StockMovement.find({ type: 'dispense', at: { $gte: historyStart, $lte: now } }).lean(),
    StockMovement.aggregate([{ $group: { _id: '$medicine', first: { $min: '$at' } } }]),
    StockMovement.find({ at: { $gte: weekStart(now, 4) } }).lean(),
    Patient.countDocuments({ edd: { $gte: now, $lte: in4 } }),
    Patient.countDocuments({ edd: { $gte: now, $lte: in8 } }),
  ]);
  const firstMoveBy = new Map(firstMoves.map((f) => [String(f._id), f.first]));

  const items = medicines.map((med) => {
    const id = String(med._id);
    const medBatches = batches.filter((b) => String(b.medicine) === id && b.quantity > 0);
    const live = medBatches.filter((b) => new Date(b.expiryDate) > now);
    const expiredQty = medBatches.filter((b) => new Date(b.expiryDate) <= now).reduce((s, b) => s + b.quantity, 0);
    const currentStock = live.reduce((s, b) => s + b.quantity, 0);

    // Weekly dispensed quantity, oldest → newest, starting from the medicine's first activity.
    const startCandidates = [firstMoveBy.get(id), med.createdAt].filter(Boolean).map((d) => new Date(d).getTime());
    const activeSince = startCandidates.length ? Math.min(...startCandidates) : now.getTime();
    const weeks = Math.max(1, Math.min(historyWeeks, Math.ceil((now.getTime() - activeSince) / WEEK)));
    const history = Array(weeks).fill(0);
    for (const m of movements) {
      if (String(m.medicine) !== id) continue;
      const age = now.getTime() - new Date(m.at).getTime();
      const idx = weeks - 1 - Math.floor(age / WEEK);
      if (idx >= 0 && idx < weeks) history[idx] += -m.quantity;
    }

    const fit = fitForecast(history, horizon);
    const weeklyForecast = fit.forecast.map((x) => Math.round(x * 10) / 10);
    const predictedDemand = Math.round(fit.forecast.slice(0, demandWeeks).reduce((a, b) => a + b, 0));
    const dailyRate = fit.forecast.slice(0, demandWeeks).reduce((a, b) => a + b, 0) / (demandWeeks * 7);
    const expiryRisk = simulateExpiry(live, dailyRate, now);

    const usableStock = currentStock - expiryRisk.quantity;
    const safetyStock = Math.ceil(Z_95 * fit.rmse * Math.sqrt(leadTimeDays / 7));
    const reorderLevel = med.reorderLevel ?? 50;
    let reorderQty = Math.max(0, Math.ceil(predictedDemand + safetyStock - usableStock));
    if (currentStock <= reorderLevel) reorderQty = Math.max(reorderQty, reorderLevel - currentStock + safetyStock);

    return {
      medicineId: id,
      medicine: med.medicineName,
      supplement: med.medicineName, // field name used by the pharmacy chart
      category: med.category,
      unit: med.unit,
      currentStock,
      expiredStock: expiredQty,
      history,
      weeklyForecast,
      predictedDemand,
      dailyRate: Math.round(dailyRate * 100) / 100,
      daysOfCover: dailyRate > 0 ? Math.floor(usableStock / dailyRate) : null,
      stockoutDate: dailyRate > 0 ? new Date(now.getTime() + Math.max(0, usableStock / dailyRate) * DAY) : null,
      safetyStock,
      reorderLevel,
      reorderQty,
      needsReorder: reorderQty > 0,
      expiryRisk,
      method: fit.method,
      params: fit.alpha !== undefined ? { alpha: fit.alpha, beta: fit.beta, phi: PHI } : undefined,
      rmse: Math.round(fit.rmse * 10) / 10,
    };
  });

  // Clinic-wide weekly view for the admin chart: last 4 weeks actual + forecast weeks.
  const totalStock = items.reduce((s, i) => s + i.currentStock, 0);
  const summary = [];
  for (let w = 4; w >= 1; w--) {
    const start = weekStart(now, w);
    const end = weekStart(now, w - 1);
    const dispensed = movements
      .filter((m) => new Date(m.at) >= start && new Date(m.at) < end)
      .reduce((s, m) => s - m.quantity, 0);
    // Stock at the start of that week = today's stock minus every movement since then.
    const netSince = allMoves.filter((m) => new Date(m.at) >= start).reduce((s, m) => s + m.quantity, 0);
    summary.push({ week: label(start), actualDemand: dispensed, currentStock: Math.max(0, totalStock - netSince) });
  }
  let projected = totalStock;
  for (let h = 0; h < horizon; h++) {
    const demand = Math.round(items.reduce((s, i) => s + (i.weeklyForecast[h] || 0), 0));
    summary.push({
      week: label(new Date(now.getTime() + h * WEEK)),
      forecastedDemand: demand,
      currentStock: Math.max(0, Math.round(projected)),
      projected: true,
    });
    projected -= demand;
  }


  items.sort((a, b) => Number(b.needsReorder) - Number(a.needsReorder) || b.predictedDemand - a.predictedDemand);
  return {
    generatedAt: now.toISOString(),
    model: "Holt's damped-trend exponential smoothing (parameters fitted per medicine)",
    historyWeeks,
    horizonWeeks: horizon,
    demandWeeks,
    leadTimeDays,
    items,
    summary,
    upcomingDeliveries: { next4Weeks, next8Weeks },
  };
}
