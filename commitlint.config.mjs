// Commit messages decide the next version (see release.config.mjs), so they have to follow
// Conventional Commits: `type(scope): subject`.
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // "feat: Add a button" and "feat: add a button" are both fine.
    'subject-case': [0],
    'body-max-line-length': [0],
    'footer-max-line-length': [0],
  },
};
