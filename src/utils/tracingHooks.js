'use strict';

// Keep database instrumentation independent from the database facade. The
// tracing module has no database dependency, so this does not create a cycle.
const tracing = require('./tracing');

module.exports = {
  traceDbQuery: tracing.traceDbQuery,
  getTracer: tracing.getTracer,
};
