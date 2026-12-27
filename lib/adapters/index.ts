import type { FrameworkAdapter } from '@/lib/parser/adapter';
import { nextjsAdapter } from './nextjs';
import { nestjsAdapter } from './nestjs';
import { expressAdapter } from './express';
import { reactAdapter } from './react';
import { genericAdapter } from './generic';

/**
 * Ordered list of framework adapters.
 * Detection runs in this exact order and the first match wins.
 */
export const DEFAULT_ADAPTERS: readonly FrameworkAdapter[] = [
  nextjsAdapter,
  nestjsAdapter,
  expressAdapter,
  reactAdapter,
  genericAdapter,
];

export { nextjsAdapter, nestjsAdapter, expressAdapter, reactAdapter, genericAdapter };
