'use strict';

/** Return 404 for missing and cross-owner resources to avoid leaking existence. */
function requireOwnership(loadResource, { idParam = 'id', ownerField = 'ownerId' } = {}) {
  return async function ownershipGuard(req, res, next) {
    try {
      const user = req.user || req.apiKey || {};
      if (user.role === 'admin') return next();
      const resource = await loadResource(req.params[idParam], req);
      if (!resource) return res.status(404).json({ error: 'Not found' });
      const owner = resource[ownerField];
      if (owner !== (user.id || user.keyId || user.apiKeyId)) {
        return res.status(404).json({ error: 'Not found' });
      }
      req.ownedResource = resource;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = { requireOwnership };
