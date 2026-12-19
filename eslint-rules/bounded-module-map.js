'use strict';

module.exports = {
  meta: {
    type: 'suggestion',
    schema: [],
    messages: {
      bound: 'Use a bounded cache or document the fixed key source and lifetime with a cache-bound comment.',
    },
  },
  create(context) {
    return {
      'Program > VariableDeclaration > VariableDeclarator > NewExpression[callee.name="Map"]'(node) {
        const declaration = node.parent.parent;
        if (!context.sourceCode.getCommentsBefore(declaration).some((comment) => /cache-bound:/.test(comment.value))) {
          context.report({ node, messageId: 'bound' });
        }
      },
    };
  },
};
