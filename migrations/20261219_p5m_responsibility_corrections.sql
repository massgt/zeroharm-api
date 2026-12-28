-- Next Release: Admin/HSE-controlled correction of P5M FTW approver responsibility.
-- Apply to LOCAL/TEST only. Never apply to Production without explicit approval.
BEGIN;

CREATE TABLE IF NOT EXISTS public.p5m_responsibility_correction_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  p5m_submission_id uuid NOT NULL REFERENCES public.p5m_submissions(id) ON DELETE RESTRICT,
  requested_by_user_id uuid NOT NULL REFERENCES public.user_accounts(id) ON DELETE RESTRICT,
  current_supervisor_user_id uuid NOT NULL REFERENCES public.user_accounts(id) ON DELETE RESTRICT,
  current_shift text NOT NULL CHECK (current_shift IN ('DAY','NIGHT','MOBILE')),
  reason text NOT NULL CHECK (length(trim(reason)) > 0),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  new_supervisor_user_id uuid REFERENCES public.user_accounts(id) ON DELETE RESTRICT,
  new_shift text CHECK (new_shift IS NULL OR new_shift IN ('DAY','NIGHT','MOBILE')),
  reviewed_by_user_id uuid REFERENCES public.user_accounts(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  review_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS p5m_responsibility_corrections_status_idx
  ON public.p5m_responsibility_correction_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS p5m_responsibility_corrections_submission_idx
  ON public.p5m_responsibility_correction_requests(p5m_submission_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS p5m_responsibility_corrections_pending_unique_idx
  ON public.p5m_responsibility_correction_requests(p5m_submission_id, current_shift)
  WHERE status = 'PENDING';

COMMIT;
