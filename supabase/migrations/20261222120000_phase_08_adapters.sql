-- Phase 8 — Framework adapters
-- Records the detected framework on each analysis and enforces uniqueness
-- on stored file_roles and extracted routes.
-- Note: RLS and organization isolation policies on analyses, file_roles, and routes
-- are already enabled in Phase 2 (20261013190000_phase_02_schema.sql).

-- 1. Analyses: store detected framework slug ('nextjs', 'nestjs', 'react', 'generic')
ALTER TABLE public.analyses
  ADD COLUMN IF NOT EXISTS framework text NOT NULL DEFAULT 'generic';

-- 2. Routes: optional 1-indexed source line number where the route is declared
ALTER TABLE public.routes
  ADD COLUMN IF NOT EXISTS line integer;

-- 3. Enforce one role assignment per file per analysis
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'file_roles_analysis_file_unique'
      AND conrelid = 'public.file_roles'::regclass
  ) THEN
    ALTER TABLE public.file_roles
      ADD CONSTRAINT file_roles_analysis_file_unique UNIQUE (analysis_id, file_id);
  END IF;
END $$;

-- 4. Enforce deduplicated routes per file, method, and pattern within an analysis
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'routes_analysis_file_method_path_unique'
      AND conrelid = 'public.routes'::regclass
  ) THEN
    ALTER TABLE public.routes
      ADD CONSTRAINT routes_analysis_file_method_path_unique UNIQUE (analysis_id, file_id, method, path);
  END IF;
END $$;
