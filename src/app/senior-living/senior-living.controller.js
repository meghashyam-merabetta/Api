import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { HttpError } from '../../shared/errors.js';

const HOME_COLUMNS = `
  id, home_name, year_established, organization_type, address, city, state,
  pin_code, website, total_capacity, current_residents, medical_facilities,
  services_offered, facility_pricing, facility_photographs, facility_video,
  latitude, longitude
`;

function serializeFullHome(row) {
  return {
    id: row.id,
    locked: false,
    homeName: row.home_name,
    yearEstablished: row.year_established,
    organizationType: row.organization_type,
    address: row.address,
    city: row.city,
    state: row.state,
    pinCode: row.pin_code,
    website: row.website,
    totalCapacity: row.total_capacity,
    currentResidents: row.current_residents,
    medicalFacilities: row.medical_facilities,
    servicesOffered: row.services_offered,
    facilityPricing: row.facility_pricing,
    facilityPhotographs: row.facility_photographs,
    facilityVideo: row.facility_video,
    latitude: row.latitude,
    longitude: row.longitude,
  };
}

function serializeLockedHome(row) {
  return {
    id: row.id,
    locked: true,
    organizationType: row.organization_type,
    city: row.city,
    state: row.state,
  };
}

function encodeCursor(row) {
  return Buffer.from(
    JSON.stringify({ homeName: row.home_name, id: row.id }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(cursor) {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!parsed?.homeName || !parsed?.id) throw new Error('Invalid');
    return parsed;
  } catch {
    throw new HttpError(400, 'Invalid cursor');
  }
}

async function getUnlockedHomeIds(customerId) {
  if (customerId) {
    const subs = await sequelize.query(
      `SELECT unlocked_home_ids
       FROM oldagehome.senior_living_subscriptions
       WHERE customer_id = :customerId
         AND status = 'active'
         AND expires_at > NOW()
       ORDER BY expires_at DESC
       LIMIT 1`,
      { replacements: { customerId }, type: QueryTypes.SELECT },
    );

    if (subs[0]) {
      const ids = Array.isArray(subs[0].unlocked_home_ids)
        ? subs[0].unlocked_home_ids
        : [];
      return new Set(ids);
    }
  }

  // Free / unauthenticated / unsubscribed: first 3 ACTIVE Trust/NGO homes
  const freeRows = await sequelize.query(
    `SELECT id
     FROM oldagehome.poc_client
     WHERE status = 'ACTIVE'
       AND organization_type = 'Trust/NGO'
     ORDER BY home_name, id
     LIMIT 3`,
    { type: QueryTypes.SELECT },
  );
  return new Set(freeRows.map((r) => r.id));
}

// GET /api/app/old-age-homes
export async function listOldAgeHomes(req, res) {
  const { limit, cursor } = req.validatedQuery;
  const conditions = [`status = 'ACTIVE'`];
  const replacements = { limit: limit + 1 };

  if (cursor) {
    const decoded = decodeCursor(cursor);
    conditions.push('(home_name, id) > (:cursorHomeName, CAST(:cursorId AS uuid))');
    replacements.cursorHomeName = decoded.homeName;
    replacements.cursorId = decoded.id;
  }

  const [rows, unlockedIds] = await Promise.all([
    sequelize.query(
      `SELECT ${HOME_COLUMNS}
       FROM oldagehome.poc_client
       WHERE ${conditions.join(' AND ')}
       ORDER BY home_name, id
       LIMIT :limit`,
      { replacements, type: QueryTypes.SELECT },
    ),
    getUnlockedHomeIds(req.auth?.userId ?? null),
  ]);

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? encodeCursor(items[items.length - 1]) : null;

  res.json({
    data: items.map((row) =>
      unlockedIds.has(row.id) ? serializeFullHome(row) : serializeLockedHome(row),
    ),
    nextCursor,
  });
}

// GET /api/app/old-age-homes/:id
export async function getOldAgeHome(req, res) {
  const { id } = req.validatedParams;

  const [rows, unlockedIds] = await Promise.all([
    sequelize.query(
      `SELECT ${HOME_COLUMNS}
       FROM oldagehome.poc_client
       WHERE id = :id AND status = 'ACTIVE'`,
      { replacements: { id }, type: QueryTypes.SELECT },
    ),
    getUnlockedHomeIds(req.auth?.userId ?? null),
  ]);

  if (!rows[0]) throw new HttpError(404, 'Old age home not found');

  if (!unlockedIds.has(id)) {
    return res.status(403).json({
      error: 'Subscription required to view this home',
      code: 'SUBSCRIPTION_REQUIRED',
    });
  }

  res.json({ data: serializeFullHome(rows[0]) });
}

function serializeSubscription(row) {
  return {
    id: row.id,
    planId: row.plan_code,
    status: row.status,
    priceInr: Math.round((row.amount_paise || 0) / 100),
    durationMonths: row.duration_months,
    unlockLimit: row.unlock_limit,
    searchRadiusKm: row.search_radius_km,
    area: row.area,
    city: row.city,
    state: row.state,
    pinCode: row.pin_code,
    unlockedHomeIds: Array.isArray(row.unlocked_home_ids) ? row.unlocked_home_ids : [],
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
    admissionHomeId: row.admission_home_id,
    admissionStatus: row.admission_status,
    admissionReportedAt: row.admission_reported_at,
    refundStatus: row.refund_status,
    refundReference: row.refund_reference,
  };
}

// GET /api/app/senior-living/subscription
export async function getSubscription(req, res) {
  const customerId = req.auth.userId;
  const rows = await sequelize.query(
    `SELECT id, plan_code, amount_paise, duration_months, unlock_limit,
            search_radius_km, area, city, state, pin_code, unlocked_home_ids,
            status, starts_at, expires_at, admission_home_id,
            admission_status, admission_reported_at, refund_status, refund_reference
     FROM oldagehome.senior_living_subscriptions
     WHERE customer_id = :customerId
       AND status = 'active'
       AND expires_at > NOW()
     ORDER BY expires_at DESC
     LIMIT 1`,
    { replacements: { customerId }, type: QueryTypes.SELECT },
  );

  res.json({ data: rows[0] ? serializeSubscription(rows[0]) : null });
}

// POST /api/app/senior-living/subscription/admission-confirm
export async function confirmAdmission(req, res) {
  const customerId = req.auth.userId;
  const { homeId } = req.validated;

  const updated = await sequelize.transaction(async (transaction) => {
    const [sub] = await sequelize.query(
      `SELECT id, unlocked_home_ids, admission_status
       FROM oldagehome.senior_living_subscriptions
       WHERE customer_id = :customerId
         AND status = 'active'
         AND expires_at > NOW()
       ORDER BY expires_at DESC
       LIMIT 1
       FOR UPDATE`,
      { replacements: { customerId }, type: QueryTypes.SELECT, transaction },
    );

    if (!sub) {
      throw new HttpError(404, 'No active senior living subscription found');
    }

    const unlocked = Array.isArray(sub.unlocked_home_ids) ? sub.unlocked_home_ids : [];
    if (!unlocked.includes(homeId)) {
      throw new HttpError(
        400,
        'Selected home is not part of your unlocked subscription homes',
      );
    }

    const [row] = await sequelize.query(
      `UPDATE oldagehome.senior_living_subscriptions
       SET admission_home_id = :homeId,
           admission_status = 'reported',
           admission_reported_at = NOW(),
           refund_status = 'pending',
           updated_at = NOW()
       WHERE id = :id
       RETURNING id, plan_code, amount_paise, duration_months, unlock_limit,
                 search_radius_km, area, city, state, pin_code, unlocked_home_ids,
                 status, starts_at, expires_at, admission_home_id,
                 admission_status, admission_reported_at, refund_status, refund_reference`,
      { replacements: { id: sub.id, homeId }, type: QueryTypes.SELECT, transaction },
    );

    return row;
  });

  res.json({ data: serializeSubscription(updated) });
}

// POST /api/app/senior-living/enquiries (optional auth)
export async function createEnquiry(req, res) {
  const {
    homeId,
    name,
    phone,
    email,
    residentRelation,
    serviceInterested,
    preferredVisitDate,
    message,
  } = req.validated;
  const customerId = req.auth?.userId ?? null;

  const [home] = await sequelize.query(
    `SELECT id FROM oldagehome.poc_client WHERE id = :homeId AND status = 'ACTIVE'`,
    { replacements: { homeId }, type: QueryTypes.SELECT },
  );
  if (!home) throw new HttpError(404, 'Old age home not found');

  const [created] = await sequelize.query(
    `INSERT INTO oldagehome.senior_living_enquiries (
       customer_id, home_id, contact_name, contact_phone, contact_email,
       resident_relation, service_interested, preferred_visit_date, message
     ) VALUES (
       :customerId, :homeId, :name, :phone, :email,
       :residentRelation, :serviceInterested, :preferredVisitDate, :message
     )
     RETURNING id, status, created_at`,
    {
      replacements: {
        customerId,
        homeId,
        name,
        phone,
        email,
        residentRelation,
        serviceInterested,
        preferredVisitDate: preferredVisitDate ?? null,
        message: message ?? null,
      },
      type: QueryTypes.SELECT,
    },
  );

  res.status(201).json({
    data: {
      id: created.id,
      status: created.status,
      createdAt: created.created_at,
    },
  });
}

// GET /api/app/senior-living/enquiries (customer auth required)
export async function listEnquiries(req, res) {
  const customerId = req.auth.userId;
  const rows = await sequelize.query(
    `SELECT e.id, e.home_id, h.home_name, h.city, h.state,
            e.contact_name, e.contact_phone, e.contact_email,
            e.resident_relation, e.service_interested,
            e.preferred_visit_date, e.message, e.status,
            e.created_at, e.updated_at
     FROM oldagehome.senior_living_enquiries e
     LEFT JOIN oldagehome.poc_client h ON h.id = e.home_id
     WHERE e.customer_id = :customerId
     ORDER BY e.created_at DESC`,
    { replacements: { customerId }, type: QueryTypes.SELECT },
  );

  res.json({
    data: rows.map((r) => ({
      id: r.id,
      homeId: r.home_id,
      homeName: r.home_name ?? null,
      city: r.city ?? null,
      state: r.state ?? null,
      name: r.contact_name,
      phone: r.contact_phone,
      email: r.contact_email,
      residentRelation: r.resident_relation,
      serviceInterested: r.service_interested,
      preferredVisitDate: r.preferred_visit_date,
      message: r.message,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
  });
}
