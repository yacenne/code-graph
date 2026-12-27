#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';

function loadEnvLocal(): void {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

async function main(): Promise<void> {
  loadEnvLocal();

  const args = process.argv.slice(2);
  let repoUrl = 'https://github.com/pmndrs/zustand';
  let orgId = 'org_3KdmmumqScslfMmWuoQkc9mKsHG';
  let forceRerun = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--repo' && args[i + 1]) {
      repoUrl = args[++i];
    } else if (args[i] === '--org' && args[i + 1]) {
      orgId = args[++i];
    } else if (args[i] === '--rerun') {
      forceRerun = true;
    }
  }

  const { createAdminClient } = await import('@/lib/supabase/admin');
  const { runRepositoryPipeline } = await import('@/lib/pipeline/run');
  const { getAnalysisGraphData } = await import('@/lib/supabase/analyses');

  const supabase = createAdminClient();

  console.log('========================================================');
  console.log('Cartograph Pipeline Verification (fetch -> parse -> store)');
  console.log(`Repo: ${repoUrl}`);
  console.log(`Org:  ${orgId}`);
  console.log('========================================================\n');

  const stages: string[] = [];
  const res = await runRepositoryPipeline({
    supabase,
    organizationId: orgId,
    repoUrl,
    forceRerun,
    explicitOrgFilter: true,
    onLog: (stage, message) => {
      stages.push(stage);
      console.log(`  [${stage}] ${message}`);
    },
  });

  if (res.status !== 'completed') {
    console.error('\nPipeline did not complete:', res);
    process.exit(1);
  }

  console.log('\n1. Reading back stored graph from Supabase...');
  const stored = await getAnalysisGraphData(res.analysisId, supabase);
  if (!stored) {
    console.error('Failed to read back stored analysis:', res.analysisId);
    process.exit(1);
  }

  console.log(`   - Analysis ID: ${stored.analysis.id}`);
  console.log(`   - Branch/SHA:  ${stored.analysis.branch} @ ${stored.analysis.commit_hash?.slice(0, 7)}`);
  console.log(`   - Files:       ${stored.data.files.length} (row count: ${stored.analysis.file_count})`);
  console.log(`   - Edges:       ${stored.data.edges.length} (row count: ${stored.analysis.edge_count})`);
  console.log(`   - Folders:     ${stored.data.folders.length}`);
  console.log(`   - Coverage:    ${stored.analysis.coverage_percent}%`);

  if (
    stored.data.files.length !== stored.analysis.file_count ||
    stored.data.edges.length !== stored.analysis.edge_count
  ) {
    console.error('Stored file/edge count mismatch!');
    process.exit(1);
  }

  console.log('\n2. Verifying one-analysis-per-repo rule...');
  const duplicateRes = await runRepositoryPipeline({
    supabase,
    organizationId: orgId,
    repoUrl,
    explicitOrgFilter: true,
  });

  if (!duplicateRes.alreadyExists || duplicateRes.analysisId !== res.analysisId) {
    console.error('Duplicate submission check failed:', duplicateRes);
    process.exit(1);
  }
  console.log(`   - Duplicate submit returned existing analysis ${duplicateRes.analysisId} (PASS)`);

  console.log('\n3. Verifying nonexistent repository fails cleanly in DB...');
  const badUrl = 'https://github.com/cartograph-does-not-exist-404/repo-missing-404';
  const failRes = await runRepositoryPipeline({
    supabase,
    organizationId: orgId,
    repoUrl: badUrl,
    forceRerun: true,
    explicitOrgFilter: true,
    onLog: (stage, message) => {
      console.log(`  [${stage}] ${message}`);
    },
  });

  if (failRes.status !== 'failed' || failRes.failedStage !== 'fetch' || !failRes.errorMessage) {
    console.error('Expected failed status with failedStage=fetch:', failRes);
    process.exit(1);
  }
  console.log(`   - Failed cleanly: stage=${failRes.failedStage}, error="${failRes.errorMessage}" (PASS)`);

  // Clean up synthetic 404 test project row so DB stays clean
  await supabase.from('projects').delete().eq('id', failRes.projectId);

  console.log('\n========================================================');
  console.log('Pipeline verification PASSED');
  console.log('========================================================');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
