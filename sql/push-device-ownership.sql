BEGIN;

ALTER TABLE public.push_devices
  ADD COLUMN installation_token_hash CHAR(64) NOT NULL,
  ADD CONSTRAINT push_devices_installation_token_hash_check
    CHECK (installation_token_hash::text ~ '^[0-9a-f]{64}$');

CREATE INDEX push_devices_customer_id_idx
  ON public.push_devices (customer_id);

COMMIT;
