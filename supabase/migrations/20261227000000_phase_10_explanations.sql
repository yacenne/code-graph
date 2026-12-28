-- Phase 10 — Explain, cached and traced
-- Extends public.explanations to cache both file and folded-folder explanations
-- keyed by (analysis_id, target_type, target_key, content_hash, model), and
-- extends public.file_roles to record AI-assigned roles for adapter-unidentified files.
-- Note: RLS and organization isolation policies on explanations and file_roles
-- are already enabled in Phase 2 (20261013190000_phase_02_schema.sql).

-- 1. Explanations: support folded folders (nullable file_id), content hash, and pinned model
ALTER TABLE public.explanations
  ALTER COLUMN file_id DROP NOT NULL;

ALTER TABLE public.explanations
  ADD COLUMN IF NOT EXISTS target_type text NOT NULL DEFAULT 'file',
  ADD COLUMN IF NOT EXISTS target_key text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS content_hash text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS model text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'explanations_target_type_check'
      AND conrelid = 'public.explanations'::regclass
  ) THEN
    ALTER TABLE public.explanations
      ADD CONSTRAINT explanations_target_type_check
      CHECK (target_type IN ('file', 'folder'));
  END IF;
END $$;

UPDATE public.explanations e
SET target_key = f.path,
    content_hash = f.hash
FROM public.files f
WHERE e.file_id = f.id
  AND e.target_key = '';

CREATE UNIQUE INDEX IF NOT EXISTS explanations_cache_key_uidx
  ON public.explanations (analysis_id, target_type, target_key, content_hash, model);

-- 2. File roles: track assignment source ('adapter' vs 'ai'), content hash, and pinned model
ALTER TABLE public.file_roles
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'adapter',
  ADD COLUMN IF NOT EXISTS content_hash text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS model text NOT NULL DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'file_roles_source_check'
      AND conrelid = 'public.file_roles'::regclass
  ) THEN
    ALTER TABLE public.file_roles
      ADD CONSTRAINT file_roles_source_check
      CHECK (source IN ('adapter', 'ai'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS file_roles_org_hash_model_idx
  ON public.file_roles (organization_id, content_hash, model)
  WHERE source = 'ai';
