#!/usr/bin/env node
import { parseRepository } from '../lib/parser';
import {
  transitiveWalk,
  isFrameworkReachable,
  detectImportCyclesIterative,
  computeRepositoryInsights,
  INSIGHT_SENTENCES,
} from '../lib/canvas/graph-math';
import { foldRepository } from '../lib/canvas/folding';
import { deriveCategories, classifyFileCategory } from '../lib/canvas/categories';

async function verifyPhase06() {
  console.log('========================================================');
  console.log('Cartograph Phase 6 Verification Script');
  console.log('========================================================\n');

  const repoData = await parseRepository('.');

  // 1. Transitive Walk: Blast Radius & Dependency Chain
  console.log('1. Transitive Walk (Blast Radius & Dependency Chain):');
  const testFile = 'lib/parser/types.ts';
  const blastRadius = transitiveWalk(repoData.edges, testFile, 'blastRadius', 2);
  const dependencyChain = transitiveWalk(repoData.edges, testFile, 'dependencies', 2);

  console.log(`   Target file: ${testFile}`);
  console.log(`   - Blast radius count (2 hops): ${blastRadius.length}`);
  console.log(`   - Dependency chain count (2 hops): ${dependencyChain.length}`);

  const directDependents = new Set(
    repoData.edges.filter((e) => e.target === testFile).map((e) => e.source)
  );
  const blastDepth1 = blastRadius.filter((b) => b.depth === 1);
  const allBlastDepth1Direct =
    blastDepth1.length > 0 && blastDepth1.every((b) => directDependents.has(b.path));
  console.log(
    `   - Blast radius Depth 1 accuracy: ${allBlastDepth1Direct ? 'PASS' : 'FAIL'} (${blastDepth1.length} files)`
  );

  const blastDepth1Set = new Set(blastDepth1.map((b) => b.path));
  const blastDepth2 = blastRadius.filter((b) => b.depth === 2);
  const allBlastDepth2Valid = blastDepth2.every((b) =>
    repoData.edges.some((e) => e.source === b.path && blastDepth1Set.has(e.target))
  );
  console.log(
    `   - Blast radius Depth 2 accuracy: ${allBlastDepth2Valid ? 'PASS' : 'FAIL'} (${blastDepth2.length} files)`
  );

  const directDependencies = new Set(
    repoData.edges.filter((e) => e.source === testFile).map((e) => e.target)
  );
  const depDepth1 = dependencyChain.filter((d) => d.depth === 1);
  const allDepDepth1Direct = depDepth1.every((d) => directDependencies.has(d.path));
  console.log(
    `   - Dependency chain Depth 1 accuracy: ${allDepDepth1Direct ? 'PASS' : 'FAIL'} (${depDepth1.length} files)\n`
  );

  // 2. Framework Reachable Exclusion
  console.log('2. Framework Reachable Exclusion:');
  const frameworkFiles = [
    'app/page.tsx',
    'app/layout.tsx',
    'app/api/analyses/route.ts',
    'pages/api/hello.ts',
    'proxy.ts',
    'middleware.ts',
    'next.config.ts',
  ];
  const allFrameworkExcluded = frameworkFiles.every((p) => isFrameworkReachable(p));
  const regularFiles = ['lib/parser/types.ts', 'lib/canvas/folding.ts'];
  const allRegularIncluded = regularFiles.every((p) => !isFrameworkReachable(p));
  console.log(
    `   - Framework exclusion check: ${allFrameworkExcluded && allRegularIncluded ? 'PASS' : 'FAIL'}\n`
  );

  // 3. Iterative Cycle Detection
  console.log('3. Iterative Cycle Detection:');
  const cycles = detectImportCyclesIterative(repoData.files, repoData.edges);
  let allCyclesValid = true;
  for (const cycle of cycles) {
    for (let i = 0; i < cycle.length - 1; i++) {
      const u = cycle[i];
      const v = cycle[i + 1];
      if (!repoData.edges.some((e) => e.source === u && e.target === v)) {
        allCyclesValid = false;
        break;
      }
    }
    if (!allCyclesValid) break;
  }
  console.log(`   - Cycles verified against real edges: ${allCyclesValid ? 'PASS' : 'FAIL'} (${cycles.length} found)\n`);

  // 4. Insights Computation & Ordering
  console.log('4. Insights Computation & Ordering Constraints:');
  const insights = computeRepositoryInsights(repoData);
  const sectionKinds = insights.sections.map((s) => s.kind);
  const orderMatches =
    JSON.stringify(sectionKinds) ===
    JSON.stringify(['unimported', 'high-fan-in', 'cycle', 'oversized']);
  const fixedStringsMatch =
    insights.sections[0].sentence === INSIGHT_SENTENCES.unimported &&
    insights.sections[1].sentence === INSIGHT_SENTENCES['high-fan-in'] &&
    insights.sections[2].sentence === INSIGHT_SENTENCES.cycle &&
    insights.sections[3].sentence === INSIGHT_SENTENCES.oversized;
  console.log(
    `   - Order & fixed strings: ${orderMatches && fixedStringsMatch ? 'PASS' : 'FAIL'}\n`
  );

  // 5. Left Rail Category Sum Invariant
  console.log('5. Rail Category Match Invariant:');
  const folding = foldRepository(repoData.files, repoData.edges, 24);
  const categories = deriveCategories(repoData.files);
  let allCategorySumsMatch = true;
  for (const cat of categories) {
    let panelMatchSum = 0;
    for (const node of folding.nodes) {
      panelMatchSum += node.files.filter((f) => classifyFileCategory(f.path) === cat.id).length;
    }
    if (panelMatchSum !== cat.count) {
      allCategorySumsMatch = false;
    }
  }
  console.log(`   - Category counts invariant: ${allCategorySumsMatch ? 'PASS' : 'FAIL'}\n`);

  const passed =
    allBlastDepth1Direct &&
    allBlastDepth2Valid &&
    allDepDepth1Direct &&
    allFrameworkExcluded &&
    allRegularIncluded &&
    allCyclesValid &&
    orderMatches &&
    fixedStringsMatch &&
    allCategorySumsMatch;

  console.log('========================================================');
  console.log(`Phase 6 Verification: ${passed ? 'ALL CHECKS PASSED' : 'FAILED'}`);
  console.log('========================================================\n');

  if (!passed) {
    process.exit(1);
  }
}

void verifyPhase06();
