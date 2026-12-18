-- Next Release: H+2 late permissions, FTW approval routing, and Mobile FTW.
-- Apply to LOCAL/TEST only. Never apply to Production without explicit approval.
BEGIN;

ALTER TABLE public.ftw_submissions
  DROP CONSTRAINT IF EXISTS ftw_submissions_shift_check;
ALTER TABLE public.ftw_submissions
  ADD CONSTRAINT ftw_submissions_shift_check
  CHECK (shift IN ('DAY','NIGHT','MOBILE'));

CREATE TABLE IF NOT EXISTS public.report_late_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_type text NOT NULL CHECK (report_type IN ('FTW','P5M')),
  user_id uuid NOT NULL REFERENCES public.user_accounts(id) ON DELETE RESTRICT,
  nik text REFERENCES public.team_members(nik) ON UPDATE CASCADE ON DELETE RESTRICT,
  event_date date NOT NULL,
  shift text NOT NULL CHECK (shift IN ('DAY','NIGHT','MOBILE')),
  reason text NOT NULL CHECK (length(trim(reason)) > 0),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  reviewed_by uuid REFERENCES public.user_accounts(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  review_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS report_late_requests_user_idx
  ON public.report_late_requests(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS report_late_requests_status_idx
  ON public.report_late_requests(status, report_type, event_date, shift);

CREATE TABLE IF NOT EXISTS public.ftw_approval_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_date date NOT NULL,
  shift text NOT NULL CHECK (shift IN ('DAY','NIGHT','MOBILE')),
  supervisor_user_id uuid NOT NULL REFERENCES public.user_accounts(id) ON DELETE RESTRICT,
  p5m_submission_id uuid NOT NULL REFERENCES public.p5m_submissions(id) ON DELETE RESTRICT,
  assigned_by uuid NOT NULL REFERENCES public.user_accounts(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ftw_approval_assignments_date_shift_key UNIQUE(event_date, shift)
);
CREATE INDEX IF NOT EXISTS ftw_approval_assignments_supervisor_idx
  ON public.ftw_approval_assignments(supervisor_user_id, event_date, shift);

ALTER TABLE public.ftw_submissions
  ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'PENDING'
    CHECK (approval_status IN ('QUEUED','PENDING','APPROVED','REJECTED','LEGACY')),
  ADD COLUMN IF NOT EXISTS assigned_supervisor_user_id uuid
    REFERENCES public.user_accounts(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS approved_by_user_id uuid
    REFERENCES public.user_accounts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS approval_note text,
  ADD COLUMN IF NOT EXISTS late_request_id uuid
    REFERENCES public.report_late_requests(id) ON DELETE RESTRICT;

-- Historical FTW records predate the approval workflow. Keep them out of the
-- new approval queue without fabricating an approver or approval timestamp.
UPDATE public.ftw_submissions
SET approval_status = 'LEGACY'
WHERE approval_status = 'PENDING'
  AND assigned_supervisor_user_id IS NULL
  AND approved_by_user_id IS NULL
  AND approved_at IS NULL;

ALTER TABLE public.p5m_submissions
  ADD COLUMN IF NOT EXISTS late_request_id uuid
    REFERENCES public.report_late_requests(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS ftw_submissions_approval_queue_idx
  ON public.ftw_submissions(approval_status, event_date, shift);
CREATE INDEX IF NOT EXISTS ftw_submissions_assigned_supervisor_idx
  ON public.ftw_submissions(assigned_supervisor_user_id, approval_status, submitted_at DESC);

COMMIT;
