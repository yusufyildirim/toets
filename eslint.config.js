import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/.vitepress/cache/**',
      'examples/**/android/**',
      'examples/**/ios/**',
      '**/.expo/**',
      'examples/**/build/**',
      // Run output: Playwright's HTML report bundles the trace viewer.
      '**/playwright-report/**',
      '**/test-results/**',
      '**/toets-report/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
);
