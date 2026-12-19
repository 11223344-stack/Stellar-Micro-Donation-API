/**
 * Block Check Middleware
 * 
 * Early check for auto-blocked IPs before processing request
 */

const abuseDetectionService = require('../services/AbuseDetectionService');
const log = require('../utils/log');

function blockCheck(req, res, next) {
  // Skip IP blocking in test environment — tests generate expected 4xx responses
  if (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'testing') {
    return next();
  }

  // Use only req.ip (set by Express based on trust proxy) — never fall back to
  // the X-Forwarded-For header, which is client-controlled and can be spoofed.
  // If req.ip is not available, fall through to 'unknown' and allow the request
  // to proceed; a missing IP is not grounds for a hard block.
  const ip = req.ip || 'unknown';

  // isBlockedFresh() reloads the shared blocked_ips table when the per-instance
  // cache is older than ABUSE_BLOCKLIST_CACHE_TTL_MS, so blocks created on
  // other instances apply here within the TTL (#2211). Lookup failures fail
  // open: the service already logs them and serves its cached entries.
  Promise.resolve(abuseDetectionService.isBlockedFresh(ip))
    .catch(() => abuseDetectionService.isBlocked(ip))
    .then((blocked) => {
      if (blocked) {
        log.warn('BLOCK_CHECK', 'Request blocked', { ip, path: req.path, method: req.method });

        return res.status(403).json({
          success: false,
          error: {
            code: 'BLOCKED_IP',
            message: 'IP temporarily blocked for abuse prevention',
            blockedUntil: 'Admin contact required',
            requestId: req.id
          }
        });
      }

      // Add IP to request for logging
      req.clientIp = ip;
      return next();
    })
    .catch(next);
}

module.exports = blockCheck;

