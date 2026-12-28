-- Persist the previously agreed FTW lifecycle notifications.
-- Apply to Testing only after backup and explicit approval; never to Production automatically.
BEGIN;

CREATE TABLE IF NOT EXISTS public.user_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.user_accounts(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN (
    'FTW_SUBMITTED','FTW_WAITING_P5M','FTW_WAITING_APPROVAL',
    'FTW_APPROVED','FTW_REJECTED','FTW_NEW_QUEUE'
  )),
  title text NOT NULL,
  message text NOT NULL,
  entity_type text,
  entity_id text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_notifications_user_created_idx
  ON public.user_notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS user_notifications_user_unread_idx
  ON public.user_notifications(user_id, read_at, created_at DESC);

COMMIT;
