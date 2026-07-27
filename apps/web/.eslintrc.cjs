/**
 * Boundary enforcement.
 *
 * This is the rule that stops apps/web turning back into a 17,402-line file.
 * A feature may import from @shared and from its own folder. It may NOT reach
 * into another feature's internals. If two features genuinely need to share
 * something, it moves to @shared — deliberately, in a reviewed commit.
 */
module.exports = {
  root: true,
  env: { browser: true, es2022: true },
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
  ],
  parser: '@typescript-eslint/parser',
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  plugins: ['@typescript-eslint'],
  ignorePatterns: ['dist', 'node_modules', '*.cjs'],
  rules: {
    'no-restricted-imports': ['error', {
      patterns: [
        {
          // Deep imports into another feature are banned. Import from the
          // feature's index.ts (its public surface) or not at all.
          group: ['@features/*/*'],
          message:
            'Do not deep-import another feature. Use its index.ts public surface, ' +
            'or move the shared code into @shared.',
        },
        {
          group: ['../../features/*', '../../../features/*'],
          message: 'Use the @features alias and import only the feature root.',
        },
      ],
    }],

    // Nothing outside shared/api may call fetch directly. All traffic goes
    // through the ported api() client so auth refresh stays in exactly one place.
    'no-restricted-globals': ['error', {
      name: 'fetch',
      message: 'Use apiClient from @shared/api instead of calling fetch directly.',
    }],

    '@typescript-eslint/no-explicit-any': 'warn',
    '@typescript-eslint/consistent-type-imports': 'error',
  },
  overrides: [
    {
      // The api client is the one place fetch is allowed.
      files: ['src/shared/api/**'],
      rules: { 'no-restricted-globals': 'off' },
    },
  ],
};
