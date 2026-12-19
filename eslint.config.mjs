import parser from '@typescript-eslint/parser';
import sonarjs from 'eslint-plugin-sonarjs';

export default [
  { ignores: ['**/node_modules/**', '**/dist/**', '**/out/**', '**/release/**'] },
  {
    files: ['**/*.{js,mjs,cjs,ts,cts,tsx}'],
    languageOptions: { parser },
    plugins: { sonarjs },
    rules: { 'sonarjs/cognitive-complexity': ['error', 15] },
  },
];
