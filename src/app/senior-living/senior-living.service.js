import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';

export function allowTestSubscriptions() {
  return (
    env.NODE_ENV !== 'production' ||
    env.RAZORPAY_ENVIRONMENT === 'sandbox' ||
    env.HDFC_ENVIRONMENT === 'sandbox'
  );
}

async function fetchLocationIqCoords(query) {
  if (!env.LOCATIONIQ_API_KEY || !query) return null;
  try {
    const url = new URL('https://us1.locationiq.com/v1/search');
    url.search = new URLSearchParams({
      key: env.LOCATIONIQ_API_KEY,
      q: query,
      format: 'json',
      limit: '1',
      countrycodes: 'in',
    }).toString();
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const data = await res.json();
    const first = Array.isArray(data) ? data[0] : null;
    const lat = Number(first?.lat);
    const lng = Number(first?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return { lat, lng };
  } catch (error) {
    logger.warn({ err: error }, 'Senior living geocoding failed; using fallback');
    return null;
  }
}

export async function geocodeLocation({ area, city, state, pinCode }) {
  const full = await fetchLocationIqCoords(
    [area, city, state, pinCode, 'India'].filter(Boolean).join(', '),
  );
  if (full) return full;

  const pinOnly = await fetchLocationIqCoords(
    [pinCode, city, state, 'India'].filter(Boolean).join(', '),
  );
  return pinOnly ?? { lat: null, lng: null };
}

export async function getSeniorLivingPlan(transaction, { lock = false } = {}) {
  const [plan] = await sequelize.query(
    `SELECT plan_code, plan_name, description, amount_paise, mrp_paise,
            currency, duration_months, unlock_limit, search_radius_km, is_active
     FROM oldagehome.senior_living_plans
     WHERE plan_code = :planCode
     ${lock ? 'FOR SHARE' : ''}`,
    {
      replacements: { planCode: env.SENIOR_LIVING_PLAN_CODE },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  return plan ?? null;
}

export function serializePlan(plan) {
  if (!plan) return null;
  const amountPaise = Number(plan.amount_paise);
  const mrpPaise = Number(plan.mrp_paise);
  return {
    planId: plan.plan_code,
    planName: plan.plan_name,
    description: plan.description ?? '',
    priceInr: Math.round(amountPaise / 100),
    mrpInr: Math.round(mrpPaise / 100),
    amountPaise,
    currency: plan.currency || 'INR',
    durationMonths: Number(plan.duration_months),
    unlockLimit: Number(plan.unlock_limit),
    searchRadiusKm: Number(plan.search_radius_km),
    active: Boolean(plan.is_active),
  };
}

export async function findUnlockedHomeIds(
  { targetLat, targetLng, city, state, searchRadiusKm, unlockLimit },
  transaction,
) {
  const allowFallback = env.SENIOR_LIVING_FALLBACK_NEARBY;

  if (Number.isFinite(targetLat) && Number.isFinite(targetLng)) {
    const rows = await sequelize.query(
      `WITH ranked AS (
         SELECT
           c.id,
           c.city,
           c.state,
           (
             6371 * ACOS(
               LEAST(1.0, GREATEST(-1.0,
                 COS(RADIANS(:targetLat)) * COS(RADIANS(c.latitude)) *
                 COS(RADIANS(c.longitude) - RADIANS(:targetLng)) +
                 SIN(RADIANS(:targetLat)) * SIN(RADIANS(c.latitude))
               ))
             )
           ) AS distance_km
         FROM oldagehome.poc_client c
         JOIN oldagehome.poc_admin a ON a.id = c.id
         WHERE c.status = 'ACTIVE'
           AND a.status = 'ACTIVE'
           AND a.deleted_at IS NULL
           AND c.latitude IS NOT NULL
           AND c.longitude IS NOT NULL
       )
       SELECT id
       FROM ranked
       ${allowFallback ? '' : 'WHERE distance_km <= :searchRadiusKm'}
       ORDER BY
         CASE
           WHEN distance_km <= :searchRadiusKm THEN 0
           WHEN LOWER(city) = LOWER(:city) THEN 1
           WHEN LOWER(state) = LOWER(:state) THEN 2
           ELSE 3
         END ASC,
         distance_km ASC
       LIMIT :unlockLimit`,
      {
        replacements: {
          targetLat,
          targetLng,
          city,
          state,
          searchRadiusKm,
          unlockLimit,
        },
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    if (rows.length > 0 || !allowFallback) return rows.map((r) => r.id);
  }

  // Fallback when coordinates are not yet populated on poc_client
  const fallbackRows = await sequelize.query(
    `SELECT c.id
     FROM oldagehome.poc_client c
     JOIN oldagehome.poc_admin a ON a.id = c.id
     WHERE c.status = 'ACTIVE'
       AND a.status = 'ACTIVE'
       AND a.deleted_at IS NULL
     ORDER BY
       CASE
         WHEN LOWER(c.city) = LOWER(:city) THEN 0
         WHEN LOWER(c.state) = LOWER(:state) THEN 1
         ELSE 2
       END ASC,
       c.home_name ASC,
       c.id ASC
     LIMIT :unlockLimit`,
    {
      replacements: { city, state, unlockLimit },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  return fallbackRows.map((r) => r.id);
}

export async function activateSubscriptionForOrder(
  orderId,
  transaction,
  { isTest = false } = {},
) {
  const [sub] = await sequelize.query(
    `SELECT id, area, city, state, pin_code, target_lat, target_lng,
            search_radius_km, unlock_limit, duration_months, status
     FROM oldagehome.senior_living_subscriptions
     WHERE payment_order_id = :orderId
     FOR UPDATE`,
    { replacements: { orderId }, type: QueryTypes.SELECT, transaction },
  );

  if (!sub || sub.status === 'active') return null;

  let targetLat = sub.target_lat !== null ? Number(sub.target_lat) : null;
  let targetLng = sub.target_lng !== null ? Number(sub.target_lng) : null;
  if (!Number.isFinite(targetLat) || !Number.isFinite(targetLng)) {
    const geocoded = await geocodeLocation({
      area: sub.area,
      city: sub.city,
      state: sub.state,
      pinCode: sub.pin_code,
    });
    targetLat = geocoded.lat;
    targetLng = geocoded.lng;
  }

  const unlockedIds = await findUnlockedHomeIds(
    {
      targetLat,
      targetLng,
      city: sub.city,
      state: sub.state,
      searchRadiusKm: Number(sub.search_radius_km),
      unlockLimit: Number(sub.unlock_limit),
    },
    transaction,
  );

  await sequelize.query(
    `UPDATE oldagehome.senior_living_subscriptions
     SET status = 'active',
         is_test = :isTest,
         target_lat = COALESCE(:targetLat, target_lat),
         target_lng = COALESCE(:targetLng, target_lng),
         unlocked_home_ids = CAST(:unlockedIds AS jsonb),
         starts_at = NOW(),
         expires_at = NOW() + make_interval(months => :durationMonths),
         updated_at = NOW()
     WHERE id = :id`,
    {
      replacements: {
        id: sub.id,
        isTest: Boolean(isTest),
        targetLat,
        targetLng,
        unlockedIds: JSON.stringify(unlockedIds),
        durationMonths: Number(sub.duration_months),
      },
      transaction,
    },
  );

  return unlockedIds;
}

export async function failSubscriptionForOrder(orderId, transaction) {
  await sequelize.query(
    `UPDATE oldagehome.senior_living_subscriptions
     SET status = 'failed',
         updated_at = NOW()
     WHERE payment_order_id = :orderId
       AND status = 'pending'`,
    { replacements: { orderId }, transaction },
  );
}
