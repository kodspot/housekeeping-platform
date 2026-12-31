'use strict';

// Code checker for the server code. Warnings only for now (IMPROVEMENTS.md 0.3): it
// points at the problems the code review found without failing any build. Turn a rule
// into an error once the code it flags has been cleaned up. Pages (public/) come later.
//   npm run lint

const js = require('@eslint/js');
const globals = require('globals');

const warnAll = (rules) => Object.fromEntries(Object.keys(rules).map((name) => [name, 'warn']));

const SWALLOWED = {
  selector: "CallExpression[callee.property.name='catch'] > :function[body.type='BlockStatement'][body.body.length=0]",
  message: 'Swallowed error: log it, or say in a comment why ignoring it is safe.'
};
const LOG_LOSES_ERROR = {
  selector: "CallExpression[callee.object.name!='console'][callee.property.name=/^(fatal|error|warn|info)$/][arguments.length>1][arguments.0.type=/^(Literal|TemplateLiteral)$/]",
  message: 'pino drops extra arguments: use logger.error({ reason: safeErrorMessage(err) }, "message").'
};
const INDIA_TIME_MATH = {
  selector: 'Literal[value=5.5], Literal[value=/\\+05:30/], TemplateElement[value.raw=/\\+05:30/]',
  message: 'India-time arithmetic outside a shared date helper (IMPROVEMENTS.md B4).'
};
const AUDIT_OUTSIDE_HELPER = {
  selector: "MemberExpression[object.property.name='auditLog'][property.name=/^(create|createMany)$/]",
  message: 'Write audit logs through src/lib/audit.js (IMPROVEMENTS.md B2).'
};

module.exports = [
  { ignores: ['node_modules/**', 'public/**', 'prisma/**'] },
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: { ...globals.node } },
    rules: {
      ...warnAll(js.configs.recommended.rules),
      'max-lines-per-function': ['warn', { max: 150, skipBlankLines: true, skipComments: true }],
      'no-restricted-syntax': ['warn', SWALLOWED, LOG_LOSES_ERROR, INDIA_TIME_MATH, AUDIT_OUTSIDE_HELPER]
    }
  },
  {
    files: ['src/lib/audit.js'],
    rules: { 'no-restricted-syntax': ['warn', SWALLOWED, LOG_LOSES_ERROR, INDIA_TIME_MATH] }
  },
  {
    files: ['test/**/*.js', 'scripts/**/*.js'],
    rules: { 'max-lines-per-function': 'off', 'no-restricted-syntax': ['warn', SWALLOWED, LOG_LOSES_ERROR] }
  }
];
