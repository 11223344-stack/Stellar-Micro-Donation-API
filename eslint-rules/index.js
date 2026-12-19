'use strict';

module.exports = {
  rules: {
    'require-async-handler': require('./require-async-handler'),
    'no-bare-timers': require('./no-bare-timers'),
    'no-floating-promises': require('./no-floating-promises'),
    'consistent-exports': require('./consistent-exports'),
    'no-select-star': require('./no-select-star'),
  },
};