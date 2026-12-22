// Rules that find bugs, not style. Problems that existed when lint was added are
// counted per file in eslint-suppressions.json, so only new ones fail.
// After fixing old ones: npm run lint -- --prune-suppressions
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig({
  files: ['src/**/*.ts'],
  extends: [js.configs.recommended, tseslint.configs.base],
  languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
  rules: {
    'no-undef': 'off', // TypeScript checks this
    'no-unused-vars': 'off',
    'no-redeclare': 'off',
    'no-empty': ['error', { allowEmptyCatch: true }],
    '@typescript-eslint/no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true, varsIgnorePattern: '^_' }],
    '@typescript-eslint/no-explicit-any': 'error',
    // A rejected promise that nobody handles ends the process
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/await-thenable': 'error',
    eqeqeq: ['error', 'always', { null: 'ignore' }],
  },
}, {
  files: ['src/**/*.ts'],
  ignores: ['src/utils/safeHttp.ts', 'src/tests/**'],
  rules: {
    'no-restricted-syntax': ['error', {
      selector: "CallExpression[callee.name='fetch']",
      message: 'For a URL from a customer use sendToCustomerUrl (src/utils/safeHttp.ts). For a fixed URL, disable this rule on the line.',
    }],
  },
}, {
  // test() and describe() return promises that the runner handles
  files: ['src/tests/**/*.ts'],
  rules: { '@typescript-eslint/no-floating-promises': 'off', '@typescript-eslint/no-explicit-any': 'off' },
});
