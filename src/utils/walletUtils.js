'use strict';

function normalizeWallets(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.wallets)) return value.wallets;
  return [];
}

module.exports = { normalizeWallets };
