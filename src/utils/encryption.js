/**
 * Encryption Utility - Data Protection Layer
 * 
 * RESPONSIBILITY: AES-256-GCM encryption/decryption for sensitive data at rest
 * OWNER: Security Team
 * DEPENDENCIES: crypto, security config, logger
 * 
 * Thin wrapper over src/utils/crypto.js (#1776): this module only maps the
 * wallet-secret storage formats onto the shared AES-256-GCM core and key
 * provider. It contains no cipher code of its own.
 */

const { securityConfig } = require("../config/securityConfig");
const log = require("./log");
const cryptoCore = require("./crypto");
const crypto = require("crypto");
const { Transform } = require("stream");

/**
 * Get the key used for unversioned wallet-secret ciphertexts.
 * Lookup lives in the shared key provider (src/utils/crypto.js).
 */
const getEncryptionKey = () => {
  try {
    return cryptoCore.keyProvider.getLegacyKey();
  } catch (error) {
    log.error("ENCRYPTION", error.message, {
      hasSecurityConfig: !!securityConfig,
      encryptionKeyPresent: !!securityConfig.ENCRYPTION_KEY,
    });
    throw new Error(error.message);
  }
};

/**
 * Encrypt text using AES-256-GCM
 * @param {string} text - Text to encrypt
 * @returns {string} - Encrypted text in format iv:content:authTag (hex)
 */
const encrypt = (text) => {
  try {
    return cryptoCore.formatLegacy(cryptoCore.seal(getEncryptionKey(), text));
  } catch (error) {
    log.error("ENCRYPTION", "Failed to encrypt text", { error: error.message });
    throw new Error(`Encryption failed: ${error.message}`);
  }
};

/**
 * Decrypt text using AES-256-GCM
 * @param {string} encryptedData - Encrypted text in format iv:content:authTag (hex)
 * @returns {string} - Decrypted text
 */
const decrypt = (encryptedData) => {
  try {
    const sealed = cryptoCore.parseLegacy(encryptedData);
    return cryptoCore.open(getEncryptionKey(), sealed).toString("utf8");
  } catch (error) {
    log.error("ENCRYPTION", "Failed to decrypt text", {
      error: error.message,
      inputLength: encryptedData?.length,
    });
    throw new Error(`Decryption failed: ${error.message}`);
  }
};

/**
 * Check if encryption is properly configured
 * @returns {boolean} - True if encryption key is available
 */
const isEncryptionConfigured = () => {
  return !!securityConfig.ENCRYPTION_KEY;
};

// ─── Envelope Encryption (DEK per wallet) ────────────────────────────────────

const kms = require('./kms');

/**
 * Encrypt a wallet secret using envelope encryption.
 *
 * Generates a fresh DEK, encrypts the plaintext with it (AES-256-GCM),
 * then encrypts the DEK with the KEK via the configured KMS provider.
 *
 * Stored format (JSON string):
 *   { v: 2, encryptedDEK: "<kms-blob>", iv: "<hex>", ct: "<hex>", tag: "<hex>" }
 *
 * @param {string} plaintext - Wallet secret to protect
 * @returns {Promise<string>} JSON envelope string
 */
const encryptWithDEK = async (plaintext) => {
  const dek = kms.generateDEK();
  const { iv, ciphertext, tag } = cryptoCore.seal(dek, plaintext);
  const encryptedDEK = await kms.encryptDEK(dek);

  return JSON.stringify({
    v: 2,
    encryptedDEK,
    iv: iv.toString('hex'),
    ct: ciphertext.toString('hex'),
    tag: tag.toString('hex'),
  });
};

/**
 * Decrypt an envelope-encrypted wallet secret.
 *
 * Accepts both v2 (envelope) and legacy v1 (single-key) formats so existing
 * records continue to work until migrated.
 *
 * @param {string} envelope - JSON envelope string (v2) or legacy "iv:ct:tag" (v1)
 * @returns {Promise<string>} Plaintext wallet secret
 */
const decryptWithDEK = async (envelope) => {
  // Legacy format: "iv:ct:tag" (no JSON, no version field)
  if (!envelope.startsWith('{')) {
    return decrypt(envelope);
  }

  const { v, encryptedDEK, iv, ct, tag } = JSON.parse(envelope);
  if (v !== 2) throw new Error(`Unsupported envelope version: ${v}`);

  const dek = await kms.decryptDEK(encryptedDEK);
  return cryptoCore.open(dek, {
    iv: Buffer.from(iv, 'hex'),
    ciphertext: Buffer.from(ct, 'hex'),
    tag: Buffer.from(tag, 'hex'),
  }).toString('utf8');
};

/**
 * Rotate the DEK for an already-encrypted envelope without changing the plaintext.
 *
 * Decrypts the current envelope, then re-encrypts with a brand-new DEK.
 * The KEK (master key) is unchanged; only the per-wallet DEK is rotated.
 *
 * @param {string} currentEnvelope - Existing JSON envelope string
 * @returns {Promise<string>} New JSON envelope string with fresh DEK
 */
const rotateDEK = async (currentEnvelope) => {
  const plaintext = await decryptWithDEK(currentEnvelope);
  return encryptWithDEK(plaintext);
};

// ─── Streaming Encryption (backups) ──────────────────────────────────────────
//
// Versioned stream format (v1):
//
//   magic      : 4 bytes  "SBE1" (Stream Backup Encryption v1)
//   version    : 1 byte   0x01
//   keyId      : 1 byte   0x00 (reserved; identifies the key provider slot)
//   iv         : 12 bytes (AES-256-GCM nonce, unique per stream)
//   chunkSize  : 4 bytes  uint32 BE (plaintext bytes per chunk)
//   chunks...  : each chunk is [ciphertext (<= chunkSize bytes)][tag (16 bytes)]
//   final      : [tag (16 bytes)] for the empty final chunk (end-of-stream marker)
//
// Each chunk is encrypted with AES-256-GCM using the stream IV and a 4-byte
// big-endian chunk counter as the nonce suffix (IV || counter), so chunk order
// and truncation are authenticated. Memory use is bounded by chunkSize.

const STREAM_MAGIC = Buffer.from("SBE1", "ascii");
const STREAM_VERSION = 1;
const STREAM_KEY_ID = 0;
const STREAM_IV_LENGTH = 12;
const STREAM_TAG_LENGTH = 16;
const STREAM_HEADER_LENGTH =
  STREAM_MAGIC.length + 1 + 1 + STREAM_IV_LENGTH + 4;
const DEFAULT_STREAM_CHUNK_SIZE = 64 * 1024; // 64 KiB

/**
 * Build the 12-byte GCM nonce for a chunk: 8-byte stream IV prefix + 4-byte counter.
 * @param {Buffer} streamIv - 12-byte stream IV
 * @param {number} counter - chunk index
 * @returns {Buffer}
 */
const buildChunkNonce = (streamIv, counter) => {
  const nonce = Buffer.alloc(STREAM_IV_LENGTH);
  streamIv.copy(nonce, 0, 0, 8);
  nonce.writeUInt32BE(counter >>> 0, 8);
  return nonce;
};

/**
 * Build the stream header buffer.
 * @param {Buffer} streamIv
 * @param {number} chunkSize
 * @returns {Buffer}
 */
const buildStreamHeader = (streamIv, chunkSize) => {
  const header = Buffer.alloc(STREAM_HEADER_LENGTH);
  let offset = 0;
  STREAM_MAGIC.copy(header, offset);
  offset += STREAM_MAGIC.length;
  header.writeUInt8(STREAM_VERSION, offset);
  offset += 1;
  header.writeUInt8(STREAM_KEY_ID, offset);
  offset += 1;
  streamIv.copy(header, offset);
  offset += STREAM_IV_LENGTH;
  header.writeUInt32BE(chunkSize >>> 0, offset);
  return header;
};

/**
 * Detect whether a buffer starts with the streaming backup format header.
 * @param {Buffer} buffer
 * @returns {boolean}
 */
const isStreamEncryptedFormat = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < STREAM_HEADER_LENGTH) {
    return false;
  }
  return (
    buffer.subarray(0, STREAM_MAGIC.length).equals(STREAM_MAGIC) &&
    buffer.readUInt8(STREAM_MAGIC.length) === STREAM_VERSION
  );
};

/**
 * Parse a streaming backup header.
 * @param {Buffer} buffer
 * @returns {{ version: number, keyId: number, iv: Buffer, chunkSize: number, headerLength: number }}
 */
const parseStreamHeader = (buffer) => {
  if (!isStreamEncryptedFormat(buffer)) {
    throw new Error("Not a stream-encrypted backup (invalid header)");
  }
  let offset = STREAM_MAGIC.length;
  const version = buffer.readUInt8(offset);
  offset += 1;
  const keyId = buffer.readUInt8(offset);
  offset += 1;
  const iv = Buffer.from(buffer.subarray(offset, offset + STREAM_IV_LENGTH));
  offset += STREAM_IV_LENGTH;
  const chunkSize = buffer.readUInt32BE(offset);
  if (chunkSize <= 0) {
    throw new Error("Invalid stream backup chunk size");
  }
  return { version, keyId, iv, chunkSize, headerLength: STREAM_HEADER_LENGTH };
};

/**
 * Create a Transform stream that encrypts plaintext into the versioned
 * streaming backup format using chunked AES-256-GCM.
 *
 * The header is emitted first, followed by one [ciphertext][tag] record per
 * chunk, and a final empty authenticated chunk as an end-of-stream marker.
 *
 * @param {object} [options]
 * @param {Buffer} [options.key] - 32-byte key (defaults to the configured key)
 * @param {number} [options.chunkSize] - plaintext bytes per chunk
 * @returns {Transform}
 */
const createEncryptStream = (options = {}) => {
  const key = options.key || getEncryptionKey();
  const chunkSize = options.chunkSize || DEFAULT_STREAM_CHUNK_SIZE;
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("Stream encryption requires a 32-byte key");
  }
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new Error("Invalid stream chunk size");
  }

  const streamIv = crypto.randomBytes(STREAM_IV_LENGTH);
  let counter = 0;
  let pending = Buffer.alloc(0);
  let headerSent = false;

  const encryptChunk = (plaintext) => {
    const nonce = buildChunkNonce(streamIv, counter++);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([ciphertext, tag]);
  };

  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        if (!headerSent) {
          this.push(buildStreamHeader(streamIv, chunkSize));
          headerSent = true;
        }
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        while (pending.length >= chunkSize) {
          const piece = pending.subarray(0, chunkSize);
          pending = pending.subarray(chunkSize);
          this.push(encryptChunk(piece));
        }
        callback();
      } catch (error) {
        callback(error);
      }
    },
    flush(callback) {
      try {
        if (!headerSent) {
          this.push(buildStreamHeader(streamIv, chunkSize));
          headerSent = true;
        }
        if (pending.length > 0) {
          this.push(encryptChunk(pending));
          pending = Buffer.alloc(0);
        }
        // Final empty authenticated chunk marks end-of-stream.
        this.push(encryptChunk(Buffer.alloc(0)));
        callback();
      } catch (error) {
        callback(error);
      }
    },
  });
};

/**
 * Create a Transform stream that decrypts the versioned streaming backup
 * format back to plaintext. Input must start with the stream header.
 *
 * @param {object} [options]
 * @param {Buffer} [options.key] - 32-byte key (defaults to the configured key)
 * @returns {Transform}
 */
const createDecryptStream = (options = {}) => {
  const key = options.key || getEncryptionKey();
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("Stream decryption requires a 32-byte key");
  }

  let header = null;
  let pending = Buffer.alloc(0);
  let counter = 0;
  let sawFinalChunk = false;

  const decryptChunk = (record) => {
    const ciphertext = record.subarray(0, record.length - STREAM_TAG_LENGTH);
    const tag = record.subarray(record.length - STREAM_TAG_LENGTH);
    const nonce = buildChunkNonce(header.iv, counter++);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  };

  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;

        if (!header) {
          if (pending.length < STREAM_HEADER_LENGTH) {
            return callback();
          }
          header = parseStreamHeader(pending);
          pending = pending.subarray(header.headerLength);
        }

        const recordSize = header.chunkSize + STREAM_TAG_LENGTH;
        while (pending.length >= recordSize) {
          const record = pending.subarray(0, recordSize);
          pending = pending.subarray(recordSize);
          const plaintext = decryptChunk(record);
          if (plaintext.length === 0) {
            sawFinalChunk = true;
          } else if (sawFinalChunk) {
            throw new Error("Unexpected data after end-of-stream marker");
          }
          if (plaintext.length > 0) {
            this.push(plaintext);
          }
        }
        callback();
      } catch (error) {
        callback(error);
      }
    },
    flush(callback) {
      try {
        if (!header) {
          return callback(new Error("Truncated stream-encrypted backup"));
        }
        if (pending.length > 0) {
          // Remaining bytes must form a single final (possibly empty) chunk.
          if (pending.length < STREAM_TAG_LENGTH) {
            return callback(new Error("Truncated stream-encrypted backup"));
          }
          const plaintext = decryptChunk(pending);
          pending = Buffer.alloc(0);
          if (plaintext.length === 0) {
            sawFinalChunk = true;
          } else if (sawFinalChunk) {
            return callback(new Error("Unexpected data after end-of-stream marker"));
          } else if (plaintext.length > 0) {
            this.push(plaintext);
          }
        }
        if (!sawFinalChunk) {
          return callback(new Error("Missing end-of-stream marker (truncated backup)"));
        }
        callback();
      } catch (error) {
        callback(error);
      }
    },
  });
};

/**
 * Decrypt a legacy whole-file encrypted backup (single AES-256-GCM blob in
 * "iv:content:authTag" hex format, as produced by encrypt()).
 *
 * @param {string|Buffer} data - legacy ciphertext
 * @returns {Buffer} plaintext
 */
const decryptLegacyBackup = (data) => {
  const text = Buffer.isBuffer(data) ? data.toString("utf8") : data;
  const sealed = cryptoCore.parseLegacy(text);
  return cryptoCore.open(getEncryptionKey(), sealed);
};

module.exports = {
  encrypt,
  decrypt,
  isEncryptionConfigured,
  getEncryptionKey,
  encryptWithDEK,
  decryptWithDEK,
  rotateDEK,
  // Streaming backup helpers
  STREAM_MAGIC,
  STREAM_VERSION,
  STREAM_HEADER_LENGTH,
  DEFAULT_STREAM_CHUNK_SIZE,
  isStreamEncryptedFormat,
  parseStreamHeader,
  createEncryptStream,
  createDecryptStream,
  decryptLegacyBackup,
};
