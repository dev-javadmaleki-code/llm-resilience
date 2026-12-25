import js from '@eslint/js'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'node_modules/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['benchmarks/**/*.mjs', 'examples/**/*.mjs'],
    languageOptions: {
      globals: { console: 'readonly', process: 'readonly', Response: 'readonly' },
    },
  },
  {
    files: ['benchmarks/**/*.mjs', 'examples/**/*.mjs'],
    languageOptions: {
      globals: { console: 'readonly', process: 'readonly', Response: 'readonly' },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  }
)
