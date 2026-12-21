-- P5M: allow three reporting teams and prevent duplicate reports
-- for the same schedule date + shift, regardless of supervisor.
-- Run against the LOCAL/TEST database first. Do not run on Production
-- until the migration is explicitly approved.
BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.p5m_submissions
    GROUP BY schedule_id, shift
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'P5M duplicate rows already exist for the same schedule and shift. Review them before applying this migration.';
  END IF;
END $$;

ALTER TABLE public.p5m_submissions
  DROP CONSTRAINT IF EXISTS p5m_submissions_schedule_supervisor_shift_key;

ALTER TABLE public.p5m_submissions
  DROP CONSTRAINT IF EXISTS p5m_submissions_schedule_shift_key;

ALTER TABLE public.p5m_submissions
  ADD CONSTRAINT p5m_submissions_schedule_shift_key
  UNIQUE (schedule_id, shift);

ALTER TABLE public.p5m_submissions
  DROP CONSTRAINT IF EXISTS p5m_submissions_shift_check;

ALTER TABLE public.p5m_submissions
  ADD CONSTRAINT p5m_submissions_shift_check
  CHECK (shift IN ('DAY', 'NIGHT', 'MOBILE'));

CREATE INDEX IF NOT EXISTS p5m_submissions_schedule_shift_idx
  ON public.p5m_submissions (schedule_id, shift);

COMMIT;
