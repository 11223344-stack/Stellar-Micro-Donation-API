'use strict';

/**
 * File-system locations (#2209)
 *
 * RESPONSIBILITY: Single source of truth for every path the application writes
 *   to or reads data from (database, backups, exports, abuse data, GeoIP db).
 * OWNER: Platform Team
 *
 * Every location derives from DATA_DIR unless its own variable overrides it:
 *
 *   DATA_DIR          ./data  (set to /data in the container)
 *   DB_PATH           <DATA_DIR>/stellar_donations.db
 *   BACKUP_DIR        <DATA_DIR>/backups
 *   EXPORT_DIR        <DATA_DIR>/exports
 *   ABUSE_DB_PATH     <DATA_DIR>/blockedIps.json
 *   MAXMIND_DB_PATH   <DATA_DIR>/GeoLite2-Country.mmdb
 *
 * Relative values resolve against the project root; absolute values are kept
 * as-is. DB_PATH=':memory:' is passed through unchanged.
 *
 * The getters read the environment on every call so tests that change
 * process.env see the new value; modules that cache a path at load time keep
 * their previous behaviour.
 */

const path = require('path');
const { readEnv } = require('./env');

/** Repository / image root (the directory that holds package.json and src/). */
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

const DB_FILENAME = 'stellar_donations.db';

/**
 * Resolve `value` against the project root unless it is already absolute.
 * @param {string} value
 * @returns {string}
 */
function resolveFromRoot(value) {
  return path.isAbsolute(value) ? value : path.resolve(PROJECT_ROOT, value);
}

/**
 * Return the configured override for `name`, resolved, or the fallback inside DATA_DIR.
 * @param {string} name - Environment variable name declared in envSchema.js
 * @param {string} fallback - Path relative to DATA_DIR
 * @returns {string}
 */
function fromEnvOrDataDir(name, fallback) {
  const value = readEnv(name);
  return value ? resolveFromRoot(value) : path.join(getDataDir(), fallback);
}

/** @returns {string} Absolute path of the writable data directory. */
function getDataDir() {
  return resolveFromRoot(readEnv('DATA_DIR') || 'data');
}

/** @returns {string} SQLite database file path, or ':memory:'. */
function getDbPath() {
  const value = readEnv('DB_PATH');
  if (value === ':memory:') return value;
  return value ? resolveFromRoot(value) : path.join(getDataDir(), DB_FILENAME);
}

/** @returns {string} Directory for encrypted backup files. */
function getBackupDir() {
  return fromEnvOrDataDir('BACKUP_DIR', 'backups');
}

/** @returns {string} Directory for generated export files. */
function getExportDir() {
  return fromEnvOrDataDir('EXPORT_DIR', 'exports');
}

/** @returns {string} JSON file where blocked IPs are persisted. */
function getAbuseDbPath() {
  return fromEnvOrDataDir('ABUSE_DB_PATH', 'blockedIps.json');
}

/** @returns {string} MaxMind GeoLite2-Country database file. */
function getMaxmindDbPath() {
  return fromEnvOrDataDir('MAXMIND_DB_PATH', 'GeoLite2-Country.mmdb');
}

module.exports = {
  PROJECT_ROOT,
  DB_FILENAME,
  resolveFromRoot,
  getDataDir,
  getDbPath,
  getBackupDir,
  getExportDir,
  getAbuseDbPath,
  getMaxmindDbPath,
};
