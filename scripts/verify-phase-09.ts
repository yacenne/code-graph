#!/usr/bin/env node
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_ADAPTERS } from '../lib/adapters';
import { deriveRailCategories } from '../lib/adapters/taxonomy';
import { computeCoveragePercent, parseRepository } from '../lib/parser';
import type { ParserResult } from '../lib/parser/types';

function writeFixtureFiles(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf-8');
  }
}

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function main(): Promise<void> {
  console.log('========================================================');
  console.log('Cartograph Phase 9 Verification Script');
  console.log('========================================================\n');

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cartograph-phase09-'));

  try {
    // 1. Express CommonJS repo with singular + plural folders, require(), CommonJS exports, and empty routes
    console.log('1. Checking Express CommonJS fixture (singular/plural folders, require(), CJS exports)...');
    const expressDir = path.join(tmpBase, 'express-app');
    writeFixtureFiles(expressDir, {
      'package.json': JSON.stringify({
        name: 'express-fixture',
        dependencies: { express: '^4.19.0' },
      }),
      'app.js': [
        "const express = require('express');",
        "const path = require('node:path');",
        "const usersRouter = require('./routes/users');",
        "const healthRouter = require('./route/health');",
        "const authMiddleware = require('./middleware/auth');",
        "const errorMiddleware = require('./middlewares/error');",
        "const dbConfig = require('./config/db');",
        'const dynamicName = "./ignored";',
        'require(dynamicName);',
        'const app = express();',
        'module.exports = app;',
      ].join('\n'),
      'routes/users.js': [
        "const express = require('express');",
        "const userController = require('../controllers/user');",
        "const audit = require('../middlewares/error');",
        'const router = express.Router();',
        'module.exports = router;',
      ].join('\n'),
      'route/health.js': [
        "const express = require('express');",
        "const healthController = require('../controller/health');",
        'module.exports = { ping: healthController.ping };',
      ].join('\n'),
      'controllers/user.js': [
        "const userService = require('../services/user');",
        'exports.list = function list(req, res) { return userService.findAll(); };',
        'exports.create = function create(req, res) { return userService.create(); };',
      ].join('\n'),
      'controller/health.js': [
        "const healthService = require('../service/health');",
        'const handlers = { ping: () => healthService.check() };',
        'module.exports = handlers;',
      ].join('\n'),
      'middleware/auth.js': [
        "const cfg = require('../configs/env');",
        'module.exports = function auth(req, res, next) { next(); };',
      ].join('\n'),
      'middlewares/error.js': [
        'module.exports.notFound = function notFound() {};',
        'Object.assign(module.exports, { errorHandler() {} });',
        "Object.defineProperty(exports, 'extraFlag', { value: true });",
      ].join('\n'),
      'services/user.js': [
        "const User = require('../models/user');",
        'exports.findAll = () => User.all();',
        'exports.create = () => User.insert();',
      ].join('\n'),
      'service/health.js': [
        "const Status = require('../model/status');",
        'exports.check = () => Status.ok();',
      ].join('\n'),
      'models/user.js': [
        'module.exports = { all: () => [], insert: () => ({}) };',
      ].join('\n'),
      'model/status.js': [
        'exports.ok = () => true;',
      ].join('\n'),
      'config/db.js': [
        "const env = require('../configs/env');",
        'module.exports = { url: env.DB_URL };',
      ].join('\n'),
      'configs/env.js': [
        'module.exports = { DB_URL: "postgres://localhost/test" };',
      ].join('\n'),
      'index.js': [
        "const app = require('.');",
        'module.exports = app;',
      ].join('\n'),
      'tests/app.test.js': [
        "const app = require('..');",
        'module.exports = app;',
      ].join('\n'),
    });

    const expressRes = await parseRepository(expressDir, { adapters: DEFAULT_ADAPTERS });
    assert(expressRes.framework === 'express', `Expected express, got ${expressRes.framework}`);
    assert((expressRes.routes ?? []).length === 0, 'Express adapter must emit an empty route table');
    assert(expressRes.edges.length > 0, 'Express repo must produce real dependency edges');
    assert(expressRes.coverage.imports.total > 0, 'Coverage denominator must be non-zero');
    assert(expressRes.coverage.imports.internal > 0, 'Internal require() edges must be counted');
    assert(expressRes.coverage.externalPackages.includes('express'), 'Expected express in externalPackages');
    assert(expressRes.coverage.externalPackages.includes('node:path'), 'Expected node:path in externalPackages');

    const roleByPath = new Map(expressRes.files.map((f) => [f.path, f.role]));
    assert(roleByPath.get('routes/users.js') === 'routes', 'routes/ should map to routes');
    assert(roleByPath.get('route/health.js') === 'routes', 'route/ should map to routes');
    assert(roleByPath.get('controllers/user.js') === 'controllers', 'controllers/ should map to controllers');
    assert(roleByPath.get('controller/health.js') === 'controllers', 'controller/ should map to controllers');
    assert(roleByPath.get('middleware/auth.js') === 'middleware', 'middleware/ should map to middleware');
    assert(roleByPath.get('middlewares/error.js') === 'middleware', 'middlewares/ should map to middleware');
    assert(roleByPath.get('services/user.js') === 'services', 'services/ should map to services');
    assert(roleByPath.get('service/health.js') === 'services', 'service/ should map to services');
    assert(roleByPath.get('models/user.js') === 'models', 'models/ should map to models');
    assert(roleByPath.get('model/status.js') === 'models', 'model/ should map to models');
    assert(roleByPath.get('config/db.js') === 'config', 'config/ should map to config');
    assert(roleByPath.get('configs/env.js') === 'config', 'configs/ should map to config');
    assert(roleByPath.get('app.js') === 'entry', 'app.js should map to entry');
    assert(roleByPath.get('tests/app.test.js') === 'tests', 'tests/ should map to tests');

    const exportsByPath = new Map(expressRes.files.map((f) => [f.path, f.exports ?? []]));
    assert(
      exportsByPath.get('controllers/user.js')?.includes('list') &&
        exportsByPath.get('controllers/user.js')?.includes('create'),
      'Expected exports.list and exports.create on controllers/user.js'
    );
    assert(
      exportsByPath.get('controller/health.js')?.includes('ping'),
      'Expected identifier-backed module.exports object key ping on controller/health.js'
    );
    assert(
      exportsByPath.get('middlewares/error.js')?.includes('notFound') &&
        exportsByPath.get('middlewares/error.js')?.includes('errorHandler') &&
        exportsByPath.get('middlewares/error.js')?.includes('extraFlag'),
      'Expected module.exports.notFound, Object.assign errorHandler, and Object.defineProperty extraFlag'
    );
    assert(
      exportsByPath.get('app.js')?.includes('default'),
      'Expected default export on module.exports = app'
    );

    const expressRail = deriveRailCategories(expressRes.files, expressRes.framework);
    assert(
      expressRail[0]?.name === 'Routes' &&
        expressRail[1]?.name === 'Controllers' &&
        expressRail[2]?.name === 'Middleware' &&
        expressRail[3]?.name === 'Services' &&
        expressRail[4]?.name === 'Models',
      `Unexpected Express rail order: ${expressRail.map((c) => c.name).join(', ')}`
    );
    console.log(
      `   PASS: framework=express, edges=${expressRes.edges.length}, denominator=${expressRes.coverage.imports.total}, coverage=${computeCoveragePercent(expressRes.coverage)}%, rail=[${expressRail.slice(0, 5).map((c) => `${c.name}:${c.count}`).join(', ')}]`
    );

    // 2. Mixed import + require() in a single file reports both without duplicates
    console.log('\n2. Checking mixed import + require() deduplication & unresolved require() denominator...');
    const mixedDir = path.join(tmpBase, 'mixed-app');
    writeFixtureFiles(mixedDir, {
      'package.json': JSON.stringify({ dependencies: { express: '^4.19.0' } }),
      'src/a.js': 'export const a = 1;\nmodule.exports = { a };',
      'src/b.js': 'exports.b = 2;',
      'src/c.js': 'export const c = 3;',
      'src/mixed.js': [
        "import { a } from './a';",
        "const aAgain = require('./a');",
        "const b = require('./b');",
        "import { c } from './c';",
        "const missing = require('./does-not-exist');",
        'export { a, aAgain, b, c, missing };',
      ].join('\n'),
    });
    const mixedRes = await parseRepository(mixedDir, { adapters: DEFAULT_ADAPTERS });
    const edgesFromMixed = mixedRes.edges.filter((e) => e.source === 'src/mixed.js');
    const targets = edgesFromMixed.map((e) => e.target).sort();
    assert(
      JSON.stringify(targets) === JSON.stringify(['src/a.js', 'src/b.js', 'src/c.js']),
      `Expected deduplicated targets [src/a.js, src/b.js, src/c.js], got ${JSON.stringify(targets)}`
    );
    assert(
      mixedRes.coverage.imports.total === 5 && mixedRes.coverage.imports.unresolved === 1,
      `Expected total=5, unresolved=1; got total=${mixedRes.coverage.imports.total}, unresolved=${mixedRes.coverage.imports.unresolved}`
    );
    assert(
      computeCoveragePercent(mixedRes.coverage) === 80,
      `Expected 80% coverage, got ${computeCoveragePercent(mixedRes.coverage)}%`
    );
    console.log('   PASS: mixed import + require() reported both without duplicates, coverage=80%');

    // 3. Compare current repo edges against baseline if provided via BASELINE_JSON env
    // (Excluding files added in Phase 9 itself)
    const baselinePath = process.env.BASELINE_JSON;
    if (baselinePath) {
      if (!fs.existsSync(baselinePath)) {
        throw new Error(`BASELINE_JSON path does not exist: ${baselinePath}`);
      }
      console.log('\n3. Comparing pre-existing repo edge list against pre-change baseline...');
      const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf-8')) as ParserResult;
      const current = await parseRepository('.', { adapters: DEFAULT_ADAPTERS });
      const phase9NewFiles = new Set([
        'lib/adapters/express.ts',
        'scripts/verify-phase-09.ts',
      ]);
      const filteredCurrentEdges = current.edges.filter(
        (e) => !phase9NewFiles.has(e.source) && !phase9NewFiles.has(e.target)
      );
      assert(
        JSON.stringify(filteredCurrentEdges) === JSON.stringify(baseline.edges),
        'Edge list on pre-existing repository files changed!'
      );
      console.log(
        `   PASS: pre-existing edge list byte-identical (${filteredCurrentEdges.length} edges)`
      );
    } else {
      console.log('\n3. Skipping baseline comparison (BASELINE_JSON not set).');
    }

    // 4. Parser core isolation check (no framework names in lib/parser/*)
    console.log('\n4. Checking parser core isolation (lib/parser/*)...');
    const parserDir = path.resolve(process.cwd(), 'lib/parser');
    for (const file of fs.readdirSync(parserDir)) {
      if (!file.endsWith('.ts')) continue;
      const content = fs.readFileSync(path.join(parserDir, file), 'utf-8').toLowerCase();
      assert(!/\bnextjs\b/.test(content), `Found "nextjs" in lib/parser/${file}`);
      assert(!/\bnestjs\b/.test(content), `Found "nestjs" in lib/parser/${file}`);
      assert(!/\bexpress\b/.test(content), `Found "express" in lib/parser/${file}`);
      assert(!/\breact\b/.test(content), `Found "react" in lib/parser/${file}`);
    }
    console.log('   PASS: lib/parser/* has zero framework references');

    console.log('\n========================================================');
    console.log('Phase 9 Verification: ALL CHECKS PASSED');
    console.log('========================================================\n');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Phase 9 Verification FAILED:', err);
  process.exit(1);
});
