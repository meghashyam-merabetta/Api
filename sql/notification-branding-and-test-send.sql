BEGIN;
ALTER TABLE public.notification_management
  ADD COLUMN image_url text,
  ADD COLUMN click_url text;

CREATE TABLE public.notification_branding (
  id smallint PRIMARY KEY CHECK (id = 1),
  icon_url text NOT NULL
);

CREATE TABLE public.notification_test_sends (
  request_id uuid PRIMARY KEY,
  admin_id uuid NOT NULL,
  notification_id bigint NOT NULL,
  installation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  result jsonb
);
CREATE INDEX notification_test_sends_admin_created_idx
  ON public.notification_test_sends (admin_id, created_at);
COMMIT;
