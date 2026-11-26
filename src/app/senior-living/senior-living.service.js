import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';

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

export async function findUnlockedHomeIds(
  { targetLat, targetLng, city, state, searchRadiusKm, unlockLimit },
  transaction,
) {
  if (Number.isFinite(targetLat) && Number.isFinite(targetLng)) {
    const rows = await sequelize.query(
      `WITH ranked AS (
         SELECT
           h.id,
           h.city,
           h.state,
           (
             6371 * ACOS(
               LEAST(1.0, GREATEST(-1.0,
                 COS(RADIANS(:targetLat)) * COS(RADIANS(h.latitude)) *
                 COS(RADIANS(h.longitude) - RADIANS(:targetLng)) +
                 SIN(RADIANS(:targetLat)) * SIN(RADIANS(h.latitude))
               ))
             )
           ) AS distance_km
         FROM oldagehome.poc_client h
         WHERE h.status = 'ACTIVE'
           AND h.latitude IS NOT NULL
           AND h.longitude IS NOT NULL
       )
       SELECT id
       FROM ranked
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
    if (rows.length > 0) return rows.map((r) => r.id);
  }

  // Fallback when coordinates are not yet populated
  const fallbackRows = await sequelize.query(
    `SELECT id
     FROM oldagehome.poc_client
     WHERE status = 'ACTIVE'
     ORDER BY
       CASE
         WHEN LOWER(city) = LOWER(:city) THEN 0
         WHEN LOWER(state) = LOWER(:state) THEN 1
         ELSE 2
       END ASC,
       home_name ASC,
       id ASC
     LIMIT :unlockLimit`,
    {
      replacements: { city, state, unlockLimit },
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  return fallbackRows.map((r) => r.id);
}

export async function activateSubscriptionForOrder(orderId, transaction) {
  const [sub] = await sequelize.query(
    `SELECT id, area, city, state, pin_code, target_lat, target_lng,
            search_radius_km, unlock_limit, duration_months, status
     FROM oldagehome.senior_living_subscriptions
     WHERE payment_order_id = :orderId
     FOR UPDATE`,
    { replacements: { orderId }, type: QueryTypes.SELECT, transaction },
  );

  if (!sub || sub.status === 'active') return null;

  const unlockedIds = await findUnlockedHomeIds(
    {
      targetLat: sub.target_lat,
      targetLng: sub.target_lng,
      city: sub.city,
      state: sub.state,
      searchRadiusKm: sub.search_radius_km,
      unlockLimit: sub.unlock_limit,
    },
    transaction,
  );

  await sequelize.query(
    `UPDATE oldagehome.senior_living_subscriptions
     SET status = 'active',
         unlocked_home_ids = CAST(:unlockedIds AS jsonb),
         starts_at = NOW(),
         expires_at = NOW() + make_interval(months => :durationMonths),
         updated_at = NOW()
     WHERE id = :id`,
    {
      replacements: {
        id: sub.id,
        unlockedIds: JSON.stringify(unlockedIds),
        durationMonths: sub.duration_months,
      },
      transaction,
    },
  );

  return unlockedIds;
}
