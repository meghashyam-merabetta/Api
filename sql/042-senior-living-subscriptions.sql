BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE SCHEMA IF NOT EXISTS oldagehome;

-- 1. Add geolocation columns to oldagehome.poc_client for 20km radius matching
ALTER TABLE oldagehome.poc_client
  ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;

-- 2. Dedicated Senior Living plan table (100% independent of public.products & CMS)
CREATE TABLE IF NOT EXISTS oldagehome.senior_living_plans (
  plan_code        VARCHAR(64) PRIMARY KEY CHECK (length(btrim(plan_code)) > 0),
  plan_name        VARCHAR(160) NOT NULL CHECK (length(btrim(plan_name)) > 0),
  description      TEXT,
  amount_paise     INTEGER NOT NULL CHECK (amount_paise > 0),
  mrp_paise        INTEGER NOT NULL CHECK (mrp_paise >= amount_paise),
  currency         VARCHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  duration_months  INTEGER NOT NULL CHECK (duration_months > 0),
  unlock_limit     INTEGER NOT NULL CHECK (unlock_limit > 0),
  search_radius_km INTEGER NOT NULL CHECK (search_radius_km > 0),
  is_active        BOOLEAN NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO oldagehome.senior_living_plans (
  plan_code,
  plan_name,
  description,
  amount_paise,
  mrp_paise,
  currency,
  duration_months,
  unlock_limit,
  search_radius_km,
  is_active
) VALUES (
  'senior-living-6m',
  'Senior Living Plus - 6-Month Area Access',
  '6-month access to up to 10 verified Private and Trust/NGO senior living homes near your preferred area with 100% Peace-of-Mind admission refund eligibility.',
  99900,
  99900,
  'INR',
  6,
  10,
  20,
  true
) ON CONFLICT (plan_code) DO NOTHING;

-- 3. Senior Living subscriptions table (linked to public.customers & public.product_checkouts)
CREATE TABLE IF NOT EXISTS oldagehome.senior_living_subscriptions (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id            UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  plan_code              VARCHAR(64) NOT NULL DEFAULT 'senior-living-6m'
                           REFERENCES oldagehome.senior_living_plans(plan_code) ON DELETE RESTRICT,
  amount_paise           INTEGER NOT NULL CHECK (amount_paise > 0),
  duration_months        INTEGER NOT NULL CHECK (duration_months > 0),
  unlock_limit           INTEGER NOT NULL CHECK (unlock_limit > 0),
  search_radius_km       INTEGER NOT NULL CHECK (search_radius_km > 0),
  area                   VARCHAR(160) NOT NULL CHECK (length(btrim(area)) > 0),
  city                   VARCHAR(100) NOT NULL CHECK (length(btrim(city)) > 0),
  state                  VARCHAR(100) NOT NULL CHECK (length(btrim(state)) > 0),
  pin_code               VARCHAR(6) NOT NULL CHECK (pin_code ~ '^[1-9][0-9]{5}$'),
  target_lat             DOUBLE PRECISION,
  target_lng             DOUBLE PRECISION,
  unlocked_home_ids      JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                 VARCHAR(32) NOT NULL DEFAULT 'pending'
                           CHECK (status IN ('pending', 'active', 'expired', 'failed')),
  is_test                BOOLEAN NOT NULL DEFAULT false,
  payment_order_id       VARCHAR(20) UNIQUE REFERENCES public.product_checkouts(id) ON DELETE RESTRICT,
  request_key            VARCHAR(128) NOT NULL,
  starts_at              TIMESTAMPTZ,
  expires_at             TIMESTAMPTZ,
  -- Peace-of-Mind Admission Refund tracking
  admission_home_id      UUID REFERENCES oldagehome.poc_client(id) ON DELETE SET NULL,
  admission_status       VARCHAR(32) NOT NULL DEFAULT 'none'
                           CHECK (admission_status IN ('none', 'reported', 'verified', 'rejected')),
  admission_reported_at  TIMESTAMPTZ,
  admission_notes        TEXT,
  refund_status          VARCHAR(32) NOT NULL DEFAULT 'none'
                           CHECK (refund_status IN ('none', 'pending', 'refunded', 'discounted_at_home')),
  refund_reference       VARCHAR(128),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (customer_id, request_key)
);

CREATE INDEX IF NOT EXISTS idx_sls_customer_status_expires
  ON oldagehome.senior_living_subscriptions (customer_id, status, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_sls_payment_order
  ON oldagehome.senior_living_subscriptions (payment_order_id);

-- 4. Senior Living enquiries table
CREATE TABLE IF NOT EXISTS oldagehome.senior_living_enquiries (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id          UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  home_id              UUID NOT NULL REFERENCES oldagehome.poc_client(id) ON DELETE RESTRICT,
  contact_name         VARCHAR(120) NOT NULL CHECK (length(btrim(contact_name)) > 0),
  contact_phone        VARCHAR(15) NOT NULL CHECK (contact_phone ~ '^[0-9]{10,15}$'),
  contact_email        VARCHAR(254) NOT NULL CHECK (length(btrim(contact_email)) > 0),
  resident_relation    VARCHAR(40) NOT NULL CHECK (length(btrim(resident_relation)) > 0),
  service_interested   VARCHAR(120) NOT NULL CHECK (length(btrim(service_interested)) > 0),
  preferred_visit_date DATE,
  message              TEXT,
  status               VARCHAR(32) NOT NULL DEFAULT 'Submitted'
                         CHECK (status IN ('Submitted', 'In Review', 'Contacted', 'Admitted')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sle_customer_created
  ON oldagehome.senior_living_enquiries (customer_id, created_at DESC);

-- 5. Retire legacy SENIOR-LIVING-6M product row (PRD-0078) from CMS & storefront products
DELETE FROM public.customer_cart_items
WHERE item_id IN (
  SELECT 'product:' || id::text
  FROM public.products
  WHERE product_code = 'SENIOR-LIVING-6M' OR sku = 'SENIOR-LIVING-6M'
);

DELETE FROM public.customer_wishlist_items
WHERE item_id IN (
  SELECT 'product:' || id::text
  FROM public.products
  WHERE product_code = 'SENIOR-LIVING-6M' OR sku = 'SENIOR-LIVING-6M'
);

UPDATE public.products
SET product_status = 'archived',
    is_active = false,
    is_deleted = true,
    category_id = NULL,
    subcategory_id = NULL,
    updated_at = CURRENT_TIMESTAMP
WHERE (product_code = 'SENIOR-LIVING-6M' OR sku = 'SENIOR-LIVING-6M')
  AND COALESCE(is_deleted, false) = false;

COMMIT;
