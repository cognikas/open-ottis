// ESLint flat config for the whole repo (docs/phase-1-g.md): core (ESM, Node globals), mongosh
// scripts (mongosh globals), the panel (typescript-eslint strict + Next) and the tools service
// (typescript-eslint strict). Every file gets the security rules below.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import nextVitals from 'eslint-config-next/core-web-vitals';
import { defineConfig, globalIgnores } from 'eslint/config';

// Node's globals, written out so no extra package is needed.
const NODE_GLOBALS = Object.fromEntries(
  [
    'AbortController', 'AbortSignal', 'Buffer', 'TextDecoder', 'TextEncoder', 'URL', 'URLSearchParams',
    'clearImmediate', 'clearInterval', 'clearTimeout', 'console', 'crypto', 'fetch', 'FormData', 'Headers',
    'performance', 'process', 'queueMicrotask', 'Request', 'Response', 'setImmediate', 'setInterval',
    'setTimeout', 'structuredClone',
  ].map((name) => [name, 'readonly']),
);

const MONGOSH_GLOBALS = Object.fromEntries(
  ['Mongo', 'print', 'printjson', 'quit', 'sleep', 'require', 'db', 'rs'].map((name) => [name, 'readonly']),
);

const SECURITY_RULES = {
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-script-url': 'error',
  // `x != null` stays allowed.
  eqeqeq: ['error', 'always', { null: 'ignore' }],
};

const PANEL_TS = ['panel/**/*.{ts,tsx,mts,cts}'];
const PANEL_ALL = ['panel/**/*.{js,jsx,mjs,ts,tsx,mts,cts}'];
const TOOLS_TS = ['tools/**/*.ts'];
const only = (configs, files) => configs.map((c) => ({ ...c, files }));

export default defineConfig([
  globalIgnores(['**/node_modules/**', 'panel/.next/**', 'panel/next-env.d.ts', 'data/**', '.husky/_/**']),

  {
    name: 'ottis/core',
    files: ['**/*.{js,mjs,cjs}'],
    ...js.configs.recommended,
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: NODE_GLOBALS },
    rules: {
      ...js.configs.recommended.rules,
      ...SECURITY_RULES,
      // Omitting keys by destructuring is the idiom here.
      'no-unused-vars': ['error', { ignoreRestSiblings: true }],
    },
  },
  {
    name: 'ottis/mongosh',
    files: ['infra/mongo/init.js', 'tests/infra/smoke.js'],
    languageOptions: { sourceType: 'script', globals: { ...NODE_GLOBALS, ...MONGOSH_GLOBALS } },
  },

  ...only(tseslint.configs.strict, PANEL_TS),
  ...only(nextVitals, PANEL_ALL),
  {
    name: 'ottis/panel',
    files: PANEL_ALL,
    settings: { next: { rootDir: 'panel/' }, react: { version: '19.3' } },
    languageOptions: { globals: NODE_GLOBALS },
    rules: {
      ...SECURITY_RULES,
      // Content from the database is always rendered as text.
      'react/no-danger': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },

  ...only(tseslint.configs.strict, TOOLS_TS),
  {
    name: 'ottis/tools',
    files: TOOLS_TS,
    languageOptions: { globals: NODE_GLOBALS },
    rules: {
      ...SECURITY_RULES,
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
]);
