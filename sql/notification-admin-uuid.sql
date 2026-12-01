BEGIN;
LOCK TABLE public.notification_management IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.notification_management) THEN
    RAISE EXCEPTION 'Notification audit IDs require an explicit UUID mapping';
  END IF;
END;
$$;
ALTER TABLE public.notification_management
  DROP CONSTRAINT chk_notification_created_by,
  DROP CONSTRAINT chk_notification_updated_by,
  ALTER COLUMN created_by TYPE uuid USING NULL::uuid,
  ALTER COLUMN updated_by TYPE uuid USING NULL::uuid,
  ADD CONSTRAINT notification_created_by_fkey FOREIGN KEY (created_by)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT notification_updated_by_fkey FOREIGN KEY (updated_by)
    REFERENCES public.users(id) ON DELETE SET NULL;
COMMIT;
