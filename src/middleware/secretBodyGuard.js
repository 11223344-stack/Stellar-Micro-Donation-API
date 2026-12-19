'use strict';

const SECRET_FIELD_NAMES = ['secret', 'sourceSecret', 'senderSecret', 'privateKey', 'secretKey'];
const SECRET_FIELD = /(?:secret|private.?key|seed|mnemonic)/i;

function containsSecretField(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => SECRET_FIELD.test(key) || containsSecretField(child));
}

function rejectSecretBodies(req, res, next) {
  if (!containsSecretField(req.body)) return next();
  if (process.env.NODE_ENV === 'production') {
    return res.status(400).json({ success: false, error: { code: 'SECRET_IN_REQUEST_BODY', message: 'Secret values must not be sent in request bodies.' } });
  }
  res.set('Deprecation', 'true');
  res.set('Sunset', new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toUTCString());
  return next();
}

function assertNoSecretsInLogs(value) {
  if (Array.isArray(value)) return value.map(assertNoSecretsInLogs);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    SECRET_FIELD.test(key) ? '[REDACTED]' : assertNoSecretsInLogs(child),
  ]));
}

module.exports = { SECRET_FIELD_NAMES, rejectSecretBodies, assertNoSecretsInLogs };
