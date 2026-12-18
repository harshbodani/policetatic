const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DIR, { recursive: true });

// The encryption key comes from ENCRYPTION_KEY (base64 or hex, 32 bytes) when set,
// otherwise from data/secret.key (created on first run). Back this key up: without it
// every encrypted report, location and attachment is unreadable.
function loadKey() {
  const env = process.env.ENCRYPTION_KEY;
  if (env) {
    const key = /^[0-9a-f]{64}$/i.test(env) ? Buffer.from(env, 'hex') : Buffer.from(env, 'base64');
    if (key.length !== 32) throw new Error('ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)');
    return key;
  }
  const file = path.join(DIR, 'secret.key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32), { mode: 0o600 });
  return fs.readFileSync(file);
}
const KEY = loadKey();

// AES-256-GCM. Layout: 12-byte IV | 16-byte tag | ciphertext
function encBytes(buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
function decBytes(b) {
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}
const enc = text => (text ? encBytes(Buffer.from(text, 'utf8')).toString('base64') : null);
const dec = data => (data ? decBytes(Buffer.from(data, 'base64')).toString('utf8') : '');

async function hash(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + (await scrypt(pw, salt, 64)).toString('hex');
}
const DUMMY = hash('not-a-real-password'); // used so unknown badges cost the same time as real ones
async function verify(pw, stored) {
  const salt = (stored || await DUMMY).split(':')[0];
  const a = Buffer.from(await hash(pw, salt));
  const b = Buffer.from(stored || await DUMMY);
  return a.length === b.length && crypto.timingSafeEqual(a, b) && !!stored;
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');

module.exports = { DIR, enc, dec, encBytes, decBytes, hash, verify, sha, token };
