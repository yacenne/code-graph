#!/usr/bin/env node
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_ADAPTERS } from '../lib/adapters';
import { deriveRailCategories } from '../lib/adapters/taxonomy';
import { parseRepository } from '../lib/parser';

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
  console.log('Cartograph Phase 8 Verification Script');
  console.log('========================================================\n');

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cartograph-phase08-'));

  try {
    // 1. Verify current Next.js repository
    console.log('1. Checking current Next.js repository (code-graph)...');
    const selfResult = await parseRepository('.', { adapters: DEFAULT_ADAPTERS });
    assert(selfResult.framework === 'nextjs', `Expected framework nextjs, got ${selfResult.framework}`);
    const selfRail = deriveRailCategories(selfResult.files, selfResult.framework);
    assert(selfRail[0]?.name === 'Page routes', `First rail category must be Page routes, got ${selfRail[0]?.name}`);
    assert(selfRail[1]?.name === 'API endpoints', `Second rail category must be API endpoints, got ${selfRail[1]?.name}`);
    assert(selfRail[2]?.name === 'Server actions', `Third rail category must be Server actions, got ${selfRail[2]?.name}`);
    const selfRoutes = selfResult.routes ?? [];
    assert(
      selfRoutes.some((r) => r.method === 'GET' && r.path === '/' && r.filePath === 'app/page.tsx'),
      'Expected GET / route from app/page.tsx'
    );
    assert(
      selfRoutes.some((r) => r.method === 'POST' && r.path === '/api/analyses' && r.filePath === 'app/api/analyses/route.ts'),
      'Expected POST /api/analyses route from app/api/analyses/route.ts'
    );
    console.log(`   PASS: framework=${selfResult.framework}, routes=${selfRoutes.length}, rail=[${selfRail.map((c) => `${c.name}:${c.count}`).join(', ')}]`);

    // 2. Verify Next.js synthetic fixture with Server Actions, route groups, and dynamic/unrecoverable slots
    console.log('\n2. Checking Next.js fixture (route groups, server actions, slot exclusion)...');
    const nextDir = path.join(tmpBase, 'next-app');
    writeFixtureFiles(nextDir, {
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0', react: '19.0.0', 'react-dom': '19.0.0' } }),
      'src/app/layout.tsx': 'export default function RootLayout({ children }: { children: unknown }) { return children; }',
      'src/app/(marketing)/pricing/page.tsx': 'export default function PricingPage() { return null; }',
      'src/app/@modal/login/page.tsx': 'export default function LoginModal() { return null; }',
      'src/app/api/health/route.ts': 'export async function GET() { return new Response("ok"); }\nexport const HEAD = async () => new Response(null);',
      'src/lib/actions.ts': '"use server";\nexport async function saveItem() { return true; }',
      'src/components/Card.tsx': 'export function Card() { return null; }',
    });
    const nextRes = await parseRepository(nextDir, { adapters: DEFAULT_ADAPTERS });
    assert(nextRes.framework === 'nextjs', 'Next fixture should match nextjs (before react)');
    const nextRail = deriveRailCategories(nextRes.files, nextRes.framework);
    const nextRailMap = new Map(nextRail.map((c) => [c.name, c.count]));
    assert(nextRailMap.get('Page routes') === 2, `Expected 2 Page routes, got ${nextRailMap.get('Page routes')}`);
    assert(nextRailMap.get('API endpoints') === 1, `Expected 1 API endpoint, got ${nextRailMap.get('API endpoints')}`);
    assert(nextRailMap.get('Server actions') === 1, `Expected 1 Server action, got ${nextRailMap.get('Server actions')}`);
    const nextRoutes = nextRes.routes ?? [];
    assert(
      nextRoutes.some((r) => r.method === 'GET' && r.path === '/pricing'),
      'Expected route group (marketing) stripped to /pricing'
    );
    assert(
      nextRoutes.some((r) => r.method === 'GET' && r.path === '/api/health') &&
        nextRoutes.some((r) => r.method === 'HEAD' && r.path === '/api/health'),
      'Expected GET and HEAD /api/health'
    );
    assert(
      !nextRoutes.some((r) => r.filePath.includes('@modal')),
      'Parallel route @modal must not emit an inferred route'
    );
    console.log(`   PASS: nextjs fixture routes=${nextRoutes.length}`);

    // 3. Verify NestJS fixture (suffix roles, decorator route assembly, dynamic omission)
    console.log('\n3. Checking NestJS fixture (suffix roles & exact decorator routes)...');
    const nestDir = path.join(tmpBase, 'nest-app');
    writeFixtureFiles(nestDir, {
      'package.json': JSON.stringify({ dependencies: { '@nestjs/common': '^10.0.0', '@nestjs/core': '^10.0.0' } }),
      'src/app.module.ts': 'export class AppModule {}',
      'src/users/users.module.ts': 'export class UsersModule {}',
      'src/users/users.service.ts': 'export class UsersService {}',
      'src/users/user.entity.ts': 'export class User {}',
      'src/users/users.controller.ts': `
        import { Controller, Get, Post, Patch, Delete } from '@nestjs/common';
        const DYNAMIC_PATH = '/secret';
        @Controller('users')
        export class UsersController {
          @Get()
          findAll() {}
          @Get(':id')
          findOne() {}
          @Post('register')
          create() {}
          @Patch(':id/profile')
          updateProfile() {}
          @Get(DYNAMIC_PATH)
          dynamicShouldBeAbsent() {}
        }
      `,
      'src/dynamic/dyn.controller.ts': `
        import { Controller, Get } from '@nestjs/common';
        const PREFIX = 'dyn';
        @Controller(PREFIX)
        export class DynamicController {
          @Get('ping')
          ping() {}
        }
      `,
    });
    const nestRes = await parseRepository(nestDir, { adapters: DEFAULT_ADAPTERS });
    assert(nestRes.framework === 'nestjs', `Expected nestjs, got ${nestRes.framework}`);
    const nestRail = deriveRailCategories(nestRes.files, nestRes.framework);
    assert(
      nestRail[0]?.name === 'Controllers' &&
        nestRail[1]?.name === 'Services' &&
        nestRail[2]?.name === 'Modules' &&
        nestRail[3]?.name === 'Entities',
      `Unexpected NestJS rail order: ${nestRail.map((c) => c.name).join(', ')}`
    );
    const nestRoutes = nestRes.routes ?? [];
    const expectedNestRoutes = [
      'GET /users',
      'GET /users/:id',
      'POST /users/register',
      'PATCH /users/:id/profile',
    ];
    for (const sig of expectedNestRoutes) {
      assert(
        nestRoutes.some((r) => `${r.method} ${r.path}` === sig),
        `Missing expected NestJS route: ${sig}`
      );
    }
    assert(nestRoutes.length === 4, `Expected exactly 4 NestJS routes (dynamic omitted), got ${nestRoutes.length}`);
    console.log(`   PASS: nestjs rail=[${nestRail.slice(0, 4).map((c) => `${c.name}:${c.count}`).join(', ')}], routes=${nestRoutes.length}`);

    // 4. Verify React fixture
    console.log('\n4. Checking React fixture...');
    const reactDir = path.join(tmpBase, 'react-app');
    writeFixtureFiles(reactDir, {
      'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'src/main.tsx': 'export const main = true;',
      'src/components/Button.tsx': 'export function Button() { return null; }',
      'src/hooks/useAuth.ts': 'export function useAuth() { return null; }',
    });
    const reactRes = await parseRepository(reactDir, { adapters: DEFAULT_ADAPTERS });
    assert(reactRes.framework === 'react', `Expected react, got ${reactRes.framework}`);
    assert((reactRes.routes ?? []).length === 0, 'React adapter should emit empty routes');
    console.log('   PASS: react matched with 0 routes');

    // 5. Verify Generic fallback (library with react in peerDependencies only)
    console.log('\n5. Checking Generic fallback fixture...');
    const genericDir = path.join(tmpBase, 'ts-lib');
    writeFixtureFiles(genericDir, {
      'package.json': JSON.stringify({ name: 'plain-lib', peerDependencies: { react: '>=18' } }),
      'src/index.ts': 'export const x = 1;',
      'src/utils.ts': 'export function helper() { return 2; }',
      'src/utils.test.ts': 'export const test = true;',
    });
    const genericRes = await parseRepository(genericDir, { adapters: DEFAULT_ADAPTERS });
    assert(genericRes.framework === 'generic', `Expected generic, got ${genericRes.framework}`);
    assert((genericRes.routes ?? []).length === 0, 'Generic fallback must emit empty route table');
    console.log('   PASS: generic fallback matched with 0 routes');

    // 6. Verify parser core contains zero mentions of nextjs/nestjs/react
    console.log('\n6. Checking parser core isolation (lib/parser/*)...');
    const parserDir = path.resolve(process.cwd(), 'lib/parser');
    for (const file of fs.readdirSync(parserDir)) {
      if (!file.endsWith('.ts')) continue;
      const content = fs.readFileSync(path.join(parserDir, file), 'utf-8').toLowerCase();
      assert(!content.includes('nextjs'), `Found "nextjs" in lib/parser/${file}`);
      assert(!content.includes('nestjs'), `Found "nestjs" in lib/parser/${file}`);
      assert(!content.includes('react'), `Found "react" in lib/parser/${file}`);
    }
    console.log('   PASS: lib/parser/* has zero framework references');

    // 7. Verify taxonomy file is pure (no fs/path/ts-morph)
    console.log('\n7. Checking rail taxonomy browser isolation (lib/adapters/taxonomy.ts)...');
    const taxonomyContent = fs.readFileSync(
      path.resolve(process.cwd(), 'lib/adapters/taxonomy.ts'),
      'utf-8'
    );
    assert(!taxonomyContent.includes('node:fs'), 'taxonomy.ts must not import node:fs');
    assert(!taxonomyContent.includes('node:path'), 'taxonomy.ts must not import node:path');
    assert(!taxonomyContent.includes('ts-morph'), 'taxonomy.ts must not import ts-morph');
    console.log('   PASS: taxonomy.ts is browser-safe');

    console.log('\n========================================================');
    console.log('Phase 8 Verification: ALL CHECKS PASSED');
    console.log('========================================================\n');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Phase 8 Verification FAILED:', err);
  process.exit(1);
});
