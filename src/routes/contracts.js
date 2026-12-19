const { bestEffort } = require('../utils/bestEffort');
/**
 * Contracts Route
 * Exposes endpoints for Soroban smart contract invocation, simulation, state, and event monitoring.
 *
 * These endpoints are a thin proxy over the configured Stellar service. They do
 * not hold or escrow funds, and they do not use the in-memory EscrowContract
 * simulation (src/contracts/EscrowContract.js, issue #1939). Campaign escrow is
 * documented on /campaigns/:id/pledge and /campaigns/:id/escrow.
 */

const express = require('express');
const { clientErrorMessage } = require('../utils/clientErrorMessage');
const { getStellarService } = require('../config/stellar');
const requireApiKey = require('../middleware/apiKey');
const { requireAdmin } = require('../middleware/rbac');
const AuditLogService = require('../services/AuditLogService');
const asyncHandler = require('../utils/asyncHandler');
const { payloadSizeLimiter, ENDPOINT_LIMITS } = require('../middleware/payloadSizeLimiter');
const { validateLimit } = require('../utils/pagination');

const router = express.Router();

/**
 * Feature flag for Soroban contract routes (issue #2254).
 * Defaults to off until the Soroban ADR is accepted.
 */
function isContractsEnabled() {
  return String(process.env.CONTRACTS_ROUTES_ENABLED || 'false').toLowerCase() === 'true';
}

/**
 * Allowlist of contract ids and function names permitted for invocation (issue #2254).
 * Configured via CONTRACTS_INVOKE_ALLOWLIST as JSON:
 *   { "<contractId>": ["methodA", "methodB"], ... }
 * When unset or empty, no invocation is permitted.
 */
function getInvokeAllowlist() {
  const raw = process.env.CONTRACTS_INVOKE_ALLOWLIST;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const allowlist = {};
    for (const [contractId, methods] of Object.entries(parsed)) {
      if (Array.isArray(methods)) {
        allowlist[contractId] = methods.filter((m) => typeof m === 'string');
      }
    }
    return allowlist;
  } catch {
    return {};
  }
}

function isInvokeAllowed(contractId, method) {
  const allowlist = getInvokeAllowlist();
  const methods = allowlist[contractId];
  return Array.isArray(methods) && methods.includes(method);
}

// Gate all contract routes behind the feature flag.
router.use((req, res, next) => {
  if (!isContractsEnabled()) {
    return res.status(404).json({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Contract routes are disabled' },
    });
  }
  return next();
});

/**
 * POST /contracts/:contractId/invoke
 * Invoke a Soroban smart contract method on-chain.
 * Requires admin role. Logs the invocation for auditability.
 *
 * Body: { method: string, args: Array, sourceSecret?: string }
 * Responses:
 *   200 { success: true, data: { status, returnValue, transactionHash, ledger, events } }
 *   400 { success: false, error: { code: "VALIDATION_ERROR", message: string } }
 *   500 { success: false, error: { code: "INVOKE_FAILED", message: string } }
 */
router.post('/:contractId/invoke', requireApiKey, requireAdmin(), payloadSizeLimiter(ENDPOINT_LIMITS.admin), asyncHandler(async (req, res) => {
  const { contractId } = req.params;
  const { method, args = [], sourceSecret } = req.body;

  if (!method) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'method is required' },
    });
  }
  if (!Array.isArray(args)) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'args must be an array' },
    });
  }

  if (!isInvokeAllowed(contractId, method)) {
    return res.status(403).json({
      success: false,
      error: { code: 'FORBIDDEN', message: 'Contract or method is not permitted for invocation' },
    });
  }

  try {
    const stellarService = getStellarService();
    const result = await stellarService.invokeContract(contractId, method, args, sourceSecret);

    await AuditLogService.log({
      category: 'FINANCIAL_OPERATION',
      action: 'CONTRACT_INVOKED',
      severity: 'MEDIUM',
      result: result.status === 'success' ? 'SUCCESS' : 'FAILURE',
      userId: req.user?.id || null,
      requestId: req.id || null,
      ipAddress: req.ip || null,
      resource: `contract:${contractId}`,
      details: { contractId, method, argCount: args.length },
    }).catch(bestEffort('src/routes/contracts.js:60'));

    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'INVOKE_FAILED', message: clientErrorMessage('CONTRACTS', err, 500) },
    });
  }
}));

/**
 * POST /contracts/:contractId/simulate
 * Dry-run a Soroban contract invocation without submitting to the network.
 * Requires admin role.
 *
 * Body: { method: string, args: Array }
 * Responses:
 *   200 { success: true, data: { status, returnValue, cost, footprint } }
 *   400 { success: false, error: { code: "VALIDATION_ERROR", message: string } }
 *   500 { success: false, error: { code: "SIMULATE_FAILED", message: string } }
 */
router.post('/:contractId/simulate', requireApiKey, requireAdmin(), payloadSizeLimiter(ENDPOINT_LIMITS.admin), asyncHandler(async (req, res) => {
  const { contractId } = req.params;
  const { method, args = [] } = req.body;

  if (!method) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'method is required' },
    });
  }
  if (!Array.isArray(args)) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'args must be an array' },
    });
  }

  try {
    const stellarService = getStellarService();
    const result = await stellarService.simulateContractInvocation(contractId, method, args);
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'SIMULATE_FAILED', message: clientErrorMessage('CONTRACTS', err, 500) },
    });
  }
}));

/**
 * GET /contracts/:contractId/state
 * Read contract data entries for a given contract ID.
 * Requires admin role.
 *
 * Responses:
 *   200 { success: true, data: Array<{ key, value }>, count: number }
 *   500 { success: false, error: { code: "FETCH_STATE_FAILED", message: string } }
 */
router.get('/:contractId/state', requireApiKey, requireAdmin(), asyncHandler(async (req, res) => {
  try {
    const stellarService = getStellarService();
    const data = await stellarService.getContractState(req.params.contractId);
    return res.status(200).json({ success: true, data, count: data.length });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'FETCH_STATE_FAILED', message: clientErrorMessage('CONTRACTS', err, 500) },
    });
  }
}));

/**
 * GET /contracts/:id/events
 * Retrieve stored contract events for a given contract ID.
 * Requires admin role (issue #2253).
 *
 * Query params:
 *   limit (optional) — positive integer, maximum number of events to return (max 100)
 *
 * Responses:
 *   200 { success: true, data: ContractEvent[], count: number }
 *   400 { success: false, error: { code: "INVALID_REQUEST", message: string } }
 *   500 { success: false, error: { code: "FETCH_EVENTS_FAILED", message: string } }
 */
router.get('/:id/events', requireApiKey, requireAdmin(), asyncHandler(async (req, res) => {
  let limit;

  if (req.query.limit !== undefined) {
    const limitResult = validateLimit(req.query.limit);
    if (!limitResult.valid) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
          message: limitResult.error,
        },
      });
    }
    limit = limitResult.value;
  }

  try {
    const stellarService = getStellarService();
    const data = await stellarService.getContractEvents(req.params.id, limit);
    return res.status(200).json({ success: true, data, count: data.length });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: {
        code: 'FETCH_EVENTS_FAILED',
        message: clientErrorMessage('CONTRACTS', err, 500),
      },
    });
  }
}));

module.exports = router;
