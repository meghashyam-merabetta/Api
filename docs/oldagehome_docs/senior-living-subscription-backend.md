# Senior Living Subscription — Backend Handoff Specification

This specification covers the PostgreSQL schema (linked to `public.customers`), subscription checkout/status & admission-refund endpoints, configurable geo-radius matching (`lat`/`lng` + fallback), enquiries table, and server-side access enforcement required to back `/senior-living`.

## Business Rules

- **Free / Unauthenticated / Unsubscribed Access:**
  - Users can view full details for up to **3 `Trust/NGO` homes** (`organizationType` matching Trust/NGO).
  - All other homes (all `Private` homes and any `Trust/NGO` homes beyond the 3 free listings) must be masked/locked in list responses and blocked on detail requests.
- **Paid Plan (`senior-living-6m`):**
  - **Price:** **₹999** (`99900` paise) — one-time payment, no auto-renewal.
  - **Duration:** **6 months** from payment confirmation.
  - **Location Inputs:** Customer provides **Area**, **City**, **State**, and **6-digit PIN code**.
  - **Entitlement & Radius Matching:** Automatically unlocks up to **10 closest active homes** (both `Private` and `Trust/NGO`) using **`latitude` / `longitude`** within a configurable **`search_radius_km` (default `20 km`)**. If fewer than `10` active homes exist within `20 km`, fill the remaining slots with the nearest active homes in the **same city / state**.
- **Our Peace-of-Mind Guarantee (Refund / Admission Discount):**
  - If the customer selects a home from their Merabetta preference list and **completes admission within 6 months**, they receive their entire **₹999** back (either as a refund or an upfront ₹999 discount at the selected home after reporting admission via the portal and backend verification).
  - Non-refundable if no home is selected and admission is not completed within 6 months.

---

## 0. Configurable Backend Settings (Easy to Change Without Code Edits)

Do **not** hardcode `20 km` or `10 homes` inside SQL queries or business logic. Store them as environment variables (or in a `pricing_settings` / config table) so they can be changed anytime:

```env
SENIOR_LIVING_SEARCH_RADIUS_KM=20
SENIOR_LIVING_UNLOCK_LIMIT=10
SENIOR_LIVING_FALLBACK_NEARBY=true
```

Also ensure `poc_client` stores geocoded coordinates for every home (populated when an enrollment is created/approved):

```sql
ALTER TABLE poc_client
  ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;
```

---

## 1. Database Schema (`old_age_home` schema, joined to `public.customers`)

> Keep `public.customers` unchanged. Reference `public.customers(id)` (`UUID`) via foreign keys inside your `old_age_home` schema (replace `old_age_home` with your exact schema name if different).

### 1A. `old_age_home.senior_living_subscriptions`

```sql
CREATE TABLE old_age_home.senior_living_subscriptions (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id            UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  plan_code              VARCHAR(64) NOT NULL DEFAULT 'senior-living-6m',
  amount_paise           INTEGER NOT NULL DEFAULT 99900,
  duration_months        INTEGER NOT NULL DEFAULT 6,
  unlock_limit           INTEGER NOT NULL DEFAULT 10,
  search_radius_km       INTEGER NOT NULL DEFAULT 20,
  area                   VARCHAR(160) NOT NULL,
  city                   VARCHAR(100) NOT NULL,
  state                  VARCHAR(100) NOT NULL,
  pin_code               VARCHAR(6) NOT NULL,
  target_lat             DOUBLE PRECISION,
  target_lng             DOUBLE PRECISION,
  unlocked_home_ids      JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                 VARCHAR(32) NOT NULL DEFAULT 'pending', -- pending | active | expired | failed
  payment_order_id       VARCHAR(128),
  request_key            VARCHAR(128) NOT NULL UNIQUE,
  starts_at              TIMESTAMPTZ,
  expires_at             TIMESTAMPTZ,
  -- Peace-of-Mind Admission Refund tracking
  admission_home_id      UUID,
  admission_status       VARCHAR(32) NOT NULL DEFAULT 'none',    -- none | reported | verified | rejected
  admission_reported_at  TIMESTAMPTZ,
  refund_status          VARCHAR(32) NOT NULL DEFAULT 'none',    -- none | pending | refunded | discounted_at_home
  refund_reference       VARCHAR(128),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_sls_customer_status_expires
  ON old_age_home.senior_living_subscriptions (customer_id, status, expires_at DESC);
```

### 1B. `old_age_home.senior_living_enquiries`

```sql
CREATE TABLE old_age_home.senior_living_enquiries (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id          UUID REFERENCES public.customers(id) ON DELETE SET NULL, -- nullable for guest enquiries
  home_id              UUID NOT NULL,
  contact_name         VARCHAR(120) NOT NULL,
  contact_phone        VARCHAR(15) NOT NULL,
  contact_email        VARCHAR(254) NOT NULL,
  resident_relation    VARCHAR(40) NOT NULL,
  service_interested   VARCHAR(120) NOT NULL,
  preferred_visit_date DATE,
  message              TEXT,
  status               VARCHAR(32) NOT NULL DEFAULT 'Submitted', -- Submitted | In Review | Contacted | Admitted
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_sle_customer_created
  ON old_age_home.senior_living_enquiries (customer_id, created_at DESC);
```

### 1C. Haversine 20 km Radius + Nearby City/State Fallback Query

When activating a subscription, geocode `(area, city, state, pin_code)` → `(target_lat, target_lng)` (falling back to PIN centroid) and run this parameterized query (`$1 = target_lat`, `$2 = target_lng`, `$3 = city`, `$4 = state`, `$5 = search_radius_km` default `20`, `$6 = unlock_limit` default `10`):

```sql
WITH ranked AS (
  SELECT
    h.id,
    h.city,
    h.state,
    (
      6371 * ACOS(
        LEAST(1.0, GREATEST(-1.0,
          COS(RADIANS($1)) * COS(RADIANS(h.latitude)) *
          COS(RADIANS(h.longitude) - RADIANS($2)) +
          SIN(RADIANS($1)) * SIN(RADIANS(h.latitude))
        ))
      )
    ) AS distance_km
  FROM poc_client h
  WHERE h.status = 'ACTIVE'
    AND h.latitude IS NOT NULL
    AND h.longitude IS NOT NULL
)
SELECT id, distance_km
FROM ranked
ORDER BY
  -- Tier 0: within configured radius (e.g. 20 km)
  -- Tier 1: fallback to same city if fewer than unlock_limit inside radius
  -- Tier 2: fallback to same state
  -- Tier 3: nearest remaining active homes
  CASE
    WHEN distance_km <= $5 THEN 0
    WHEN LOWER(city) = LOWER($3) THEN 1
    WHEN LOWER(state) = LOWER($4) THEN 2
    ELSE 3
  END ASC,
  distance_km ASC
LIMIT $6;
```

### 1D. Cross-Schema `JOIN` Example (Customer + Active Subscription)

```sql
SELECT
  c.id AS customer_id,
  c.first_name,
  c.last_name,
  c.phone,
  c.email,
  s.status AS subscription_status,
  s.area,
  s.city,
  s.state,
  s.pin_code,
  s.search_radius_km,
  s.unlocked_home_ids,
  s.expires_at,
  s.admission_status,
  s.refund_status
FROM public.customers c
LEFT JOIN old_age_home.senior_living_subscriptions s
  ON s.customer_id = c.id
  AND s.status = 'active'
  AND s.expires_at > NOW()
WHERE c.id = $1;
```

---

## 2. Subscription Endpoints (Customer Auth Required)

### Get active subscription
`GET /api/app/senior-living/subscription`

- **Auth:** Required (`401` if unauthenticated).
- **Response (`200`):**
  - When active (`status = 'active'` and `expires_at > NOW()`):
    ```json
    {
      "data": {
        "id": "sub_uuid",
        "planId": "senior-living-6m",
        "status": "active",
        "priceInr": 999,
        "durationMonths": 6,
        "unlockLimit": 10,
        "searchRadiusKm": 20,
        "area": "Wakad",
        "city": "Pune",
        "state": "Maharashtra",
        "pinCode": "411046",
        "unlockedHomeIds": ["uuid-1", "uuid-2"],
        "startsAt": "2026-11-24T11:00:00.000Z",
        "expiresAt": "2027-05-24T11:00:00.000Z",
        "admissionStatus": "none",
        "refundStatus": "none"
      }
    }
    ```
  - When none/expired: `{ "data": null }`.

### Create subscription checkout session (Direct OR Cart-as-Product)
- **Option A — Dedicated endpoint:** `POST /api/app/senior-living/subscription/checkout` with:
  ```json
  {
    "area": "Wakad",
    "city": "Pune",
    "state": "Maharashtra",
    "pinCode": "411046",
    "requestKey": "uuid-idempotency-key"
  }
  ```
- **Option B — Cart-as-Product (via existing `/api/app/orders`):** Create 1 digital catalog product (`Senior Living Plus — 6-Month Area Access`, `₹999`, zero delivery/handling charges) and accept `{ area, city, state, pinCode }` metadata in `POST /api/app/orders`. Store `payment_order_id` on `senior_living_subscriptions` so the HDFC payment webhook activates the subscription automatically.

### Payment Webhook / Return Handler
On verified payment capture/success:
1. Mark the subscription `status = 'active'`, `starts_at = NOW()`, `expires_at = NOW() + INTERVAL '6 months'`, and snapshot `search_radius_km` from `SENIOR_LIVING_SEARCH_RADIUS_KM` (`20`) and `unlock_limit` from `SENIOR_LIVING_UNLOCK_LIMIT` (`10`).
2. Geocode `(area, city, state, pin_code)` → `(target_lat, target_lng)` and run the Section 1C Haversine + nearby fallback query to persist up to `unlock_limit` UUIDs into `unlocked_home_ids`.

### Report admission confirmation (Peace-of-Mind Refund)
`POST /api/app/senior-living/subscription/admission-confirm`

- **Auth:** Required (`401` if unauthenticated).
- **Request body:** `{ "homeId": "uuid", "notes": "Admitted on 10 Dec" }`
- **Behavior:** Verifies `homeId` is in the active subscription's `unlocked_home_ids` and `expires_at > NOW()`, updates `admission_home_id`, `admission_status = 'reported'`, `admission_reported_at = NOW()`, and `refund_status = 'pending'`.

---

## 3. Server-Side Enforcement on Old Age Home Endpoints

> **Important:** Relying solely on frontend blur allows anyone to inspect locked records via browser DevTools / Network responses. The backend must enforce access control on the existing public endpoints.

### `GET /api/app/old-age-homes`
Check optional session cookie/token:
- **Determine `unlockedIds`:**
  - If customer has an active subscription (`expires_at > NOW()`): `unlockedIds = Set(subscription.unlocked_home_ids)`.
  - Otherwise (unauthenticated or unsubscribed): `unlockedIds = Set(first 3 ACTIVE Trust/NGO homes)`.
- **Response shaping:**
  - For homes **in** `unlockedIds`: return full home object + `"locked": false`.
  - For homes **not in** `unlockedIds`: return a redacted stub so the UI can render the blurred/locked card without leaking sensitive fields:
    ```json
    {
      "id": "b450a6fd-0ffe-4f16-abe7-3e782d196d04",
      "locked": true,
      "organizationType": "Private",
      "city": "Pune",
      "state": "Maharashtra"
    }
    ```
    *(Omit `name`, `homeName`, `address`, `pinCode`, `website`, `facilityPricing`, `servicesOffered`, `medicalFacilities`, `image`, `images`, `video`.)*

### `GET /api/app/old-age-homes/:id`
- If `:id` does not exist / is inactive / deleted → return `404`.
- If `:id` is not in the caller's `unlockedIds` → return `403`:
  ```json
  {
    "error": "Subscription required to view this home",
    "code": "SUBSCRIPTION_REQUIRED"
  }
  ```
- Otherwise return `{ "data": { ...full home object..., "locked": false } }`.

---

## 4. Senior Living Enquiries & Wishlist (Cross-Device Sync)

Currently, the frontend `/senior-living/[id]/enquire` page posts enquiries to the live `POST /api/app/contact-enquiries` endpoint and saves the returned confirmation locally per user so it appears under `/profile?tab=enquiries` (**My Enquiries**). Saved Senior Living homes are likewise stored locally and shown under `/profile?tab=wishlist` (**Senior Living** tab).

To sync enquiries and saved homes across devices using `old_age_home.senior_living_enquiries`:
1. **Enquiries**
   - `POST /api/app/senior-living/enquiries` — accepts `{ homeId, name, phone, email, residentRelation, serviceInterested, preferredVisitDate?, message? }`, links `customer_id` if signed in, returns `{ data: { id, status, createdAt } }`.
   - `GET /api/app/senior-living/enquiries` (customer auth required) — returns `{ data: SeniorLivingEnquiry[] }` where `customer_id = req.user.id`.
2. **Wishlist**
   - Allow `home:<uuid>` item IDs on the existing `PUT /api/app/wishlist/items/:id` and `DELETE /api/app/wishlist/items/:id` endpoints.
