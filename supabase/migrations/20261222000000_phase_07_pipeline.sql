-- Phase 7 — The pipeline
-- Extends projects, analyses, files, and edges for real fetched analyses,
-- enforces one analysis per repository per organization, and sets up
-- database-driven Realtime Broadcast progress notifications with RLS.

-- 1. Projects: enforce one project per normalized repo_url within an organization
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'projects_org_repo_url_unique'
      AND conrelid = 'public.projects'::regclass
  ) THEN
    ALTER TABLE public.projects
      ADD CONSTRAINT projects_org_repo_url_unique UNIQUE (organization_id, repo_url);
  END IF;
END $$;

-- 2. Analyses: stage tracking, failure attribution, and full coverage report
ALTER TABLE public.analyses
  ADD COLUMN IF NOT EXISTS stage text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS stage_message text,
  ADD COLUMN IF NOT EXISTS failed_stage text,
  ADD COLUMN IF NOT EXISTS coverage_report jsonb;

-- Backfill stage on existing rows so seeded data stays consistent
UPDATE public.analyses
SET stage = CASE
  WHEN status = 'completed' THEN 'completed'
  WHEN status = 'failed' THEN 'failed'
  WHEN status = 'analyzing' THEN 'parse'
  ELSE 'pending'
END
WHERE stage = 'pending' AND status <> 'pending';

-- Keep at most one analysis row per project before adding unique constraint
-- (Prefers completed runs, then most recently updated)
DELETE FROM public.analyses a
USING (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY project_id
           ORDER BY (status = 'completed') DESC, updated_at DESC, created_at DESC, id DESC
         ) AS rn
  FROM public.analyses
) ranked
WHERE a.id = ranked.id
  AND ranked.rn > 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'analyses_project_id_unique'
      AND conrelid = 'public.analyses'::regclass
  ) THEN
    ALTER TABLE public.analyses
      ADD CONSTRAINT analyses_project_id_unique UNIQUE (project_id);
  END IF;
END $$;

-- 3. Files: store folder, extension, line count, and content hash alongside fan metrics
ALTER TABLE public.files
  ADD COLUMN IF NOT EXISTS folder text NOT NULL DEFAULT '.',
  ADD COLUMN IF NOT EXISTS extension text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS lines integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hash text NOT NULL DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'files_analysis_path_unique'
      AND conrelid = 'public.files'::regclass
  ) THEN
    ALTER TABLE public.files
      ADD CONSTRAINT files_analysis_path_unique UNIQUE (analysis_id, path);
  END IF;
END $$;

-- 4. Edges: store raw import specifier
ALTER TABLE public.edges
  ADD COLUMN IF NOT EXISTS specifier text NOT NULL DEFAULT '';

-- 5. Realtime Broadcast: publish stage + message from a trigger on public.analyses
-- Never attaches triggers to realtime.* tables.
CREATE OR REPLACE FUNCTION public.broadcast_analysis_progress()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payload jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.stage IS NOT DISTINCT FROM OLD.stage
       AND NEW.stage_message IS NOT DISTINCT FROM OLD.stage_message
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.failed_stage IS NOT DISTINCT FROM OLD.failed_stage
       AND NEW.error_message IS NOT DISTINCT FROM OLD.error_message THEN
      RETURN NEW;
    END IF;
  END IF;

  v_payload := jsonb_build_object(
    'analysis_id', NEW.id,
    'project_id', NEW.project_id,
    'status', NEW.status,
    'stage', NEW.stage,
    'message', NEW.stage_message,
    'failed_stage', NEW.failed_stage,
    'error_message', NEW.error_message,
    'file_count', NEW.file_count,
    'edge_count', NEW.edge_count,
    'coverage_percent', NEW.coverage_percent,
    'updated_at', NEW.updated_at
  );

  -- Per-analysis progress channel
  PERFORM realtime.send(
    payload => v_payload,
    event   => 'progress',
    topic   => 'analysis:' || NEW.id::text,
    private => true
  );

  -- Per-organization dashboard channel
  PERFORM realtime.send(
    payload => v_payload,
    event   => 'progress',
    topic   => 'org:' || NEW.organization_id || ':analyses',
    private => true
  );

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.broadcast_analysis_progress() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS analyses_progress_broadcast_trigger ON public.analyses;

CREATE TRIGGER analyses_progress_broadcast_trigger
  AFTER INSERT OR UPDATE OF status, stage, stage_message, failed_stage, error_message
  ON public.analyses
  FOR EACH ROW
  EXECUTE FUNCTION public.broadcast_analysis_progress();

-- 6. Realtime channel authorization policies on realtime.messages
-- (RLS is already enabled on realtime.messages by Supabase; do not ALTER TABLE realtime.messages)
DROP POLICY IF EXISTS "analysis_progress_channel_select" ON realtime.messages;
CREATE POLICY "analysis_progress_channel_select"
  ON realtime.messages
  FOR SELECT
  TO authenticated
  USING (
    realtime.messages.extension = 'broadcast'
    AND EXISTS (
      SELECT 1
      FROM public.analyses a
      WHERE ('analysis:' || a.id::text) = (SELECT realtime.topic())
        AND a.organization_id = (SELECT public.current_org_id())
    )
  );

DROP POLICY IF EXISTS "org_analyses_channel_select" ON realtime.messages;
CREATE POLICY "org_analyses_channel_select"
  ON realtime.messages
  FOR SELECT
  TO authenticated
  USING (
    realtime.messages.extension = 'broadcast'
    AND (SELECT realtime.topic()) = ('org:' || (SELECT public.current_org_id()) || ':analyses')
  );
