import js from '@eslint/js';
import jsdoc from 'eslint-plugin-jsdoc';
import globals from 'globals';

export default [
  { ignores: ['.tgcloud/'] },
  js.configs.recommended,
  jsdoc.configs['flat/recommended'],
  {
    files: ['tgcloud/**/*.js'],
    languageOptions: { globals: { console: 'readonly', setTimeout: 'readonly' } },
  },
  {
    files: ['eslint.config.js', 'vitest.config.js', 'test/**/*.js'],
    languageOptions: { globals: globals.node },
  },
  {
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'jsdoc/require-param-description': 'off',
      'jsdoc/require-property-description': 'off',
      'jsdoc/require-returns-description': 'off',
    },
  },
];
