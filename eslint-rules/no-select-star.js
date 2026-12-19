'use strict';

/**
 * ESLint rule: no-select-star
 *
 * Flags `SELECT *` and `SELECT table.*` in string and template literals so that
 * queries always request explicit column lists. This prevents newly added
 * sensitive columns from being loaded (and potentially serialised) by accident.
 *
 * Options:
 *   { "allowLegacy": true }  // allow occurrences annotated with
 *                            // `// eslint-disable-next-line no-select-star -- legacy`
 *                            // or a `/* legacy-select-star *\/` marker in the SQL.
 */

const SELECT_STAR_PATTERN = /\bSELECT\b[\s\S]*?(?:\b[A-Za-z_][\w$]*\s*\.\s*)?\*/i;
const LEGACY_MARKER = /legacy-select-star/i;

/**
 * Collect the raw text of a string or template literal node.
 * For template literals, quasis are concatenated with a placeholder so that
 * `SELECT * FROM ${table}` is still detected.
 */
function getLiteralText(node) {
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }

  if (node.type === 'TemplateLiteral') {
    return node.quasis.map((quasi) => quasi.value.cooked || quasi.value.raw).join(' ');
  }

  return null;
}

/** @type {import('eslint').Rule.RuleModule} */
module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow `SELECT *` in SQL queries; use explicit column lists.',
      recommended: false,
      url: 'https://github.com/example/repo/blob/main/eslint-rules/no-select-star.js',
    },
    schema: [
      {
        type: 'object',
        properties: {
          allowLegacy: {
            type: 'boolean',
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      noSelectStar:
        'Avoid `SELECT *` in SQL queries; list columns explicitly to prevent leaking sensitive fields.',
    },
  },

  create(context) {
    const options = context.options[0] || {};
    const allowLegacy = options.allowLegacy === true;

    function check(node) {
      const text = getLiteralText(node);
      if (text === null) {
        return;
      }

      if (!SELECT_STAR_PATTERN.test(text)) {
        return;
      }

      if (allowLegacy && LEGACY_MARKER.test(text)) {
        return;
      }

      context.report({
        node,
        messageId: 'noSelectStar',
      });
    }

    return {
      Literal: check,
      TemplateLiteral: check,
    };
  },
};