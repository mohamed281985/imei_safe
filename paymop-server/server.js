import { google } from 'googleapis';
import fs from 'fs';
import vm from 'vm';
import { fileURLToPath } from 'url';
import path from 'path';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import Redis from 'ioredis';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { createClient } from '@supabase/supabase-js';
import { Resend } from 'resend';
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import { csrfProtection, csrfErrorHandler, getCsrfToken } from './middleware/csrf.js';
import { logAudit as rawLogAudit } from './utils/auditLogger.js';
import { getMessaging } from './firebaseAdmin.js';
import { pointsForDiscountPercent } from '../shared/rewardPoints.js';
import { buildCountryAliases, filterNearbyRewardOffers } from '../shared/rewardOfferLocation.js';
import { SECURITY_CONFIG } from './config/security.js';
import { registerAdRoutes } from './routes/adRoutes.js';
import { registerNotificationRoutes } from './routes/notificationRoutes.js';
import { registerOwnershipRoutes } from './routes/ownershipRoutes.js';
import { registerProfileRoutes } from './routes/profileRoutes.js';
import { registerReportRoutes } from './routes/reportRoutes.js';
import { registerBuyerInfoRoutes } from './routes/buyerInfoRoutes.js';
import { registerAdminRoutes } from './routes/adminRoutes.js';
import { registerQrRoutes } from './routes/qrRoutes.js';
import { registerReferralRoutes } from './routes/referralRoutes.js';
import { createOrRefreshRecoveryCard } from './utils/qrCardUtils.js';
import { isImeiAllowed } from './utils/imeiValidator.js';
import { getPromoQuotaCycle } from './utils/promoQuotaCycle.js';
// =================================================================
// 1. الإعدادات الأولية وتحميل متغيرات البيئة (يجب أن تكون في البداية)
// =================================================================
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// تحميل متغيرات البيئة
const envPath = path.resolve(__dirname, '.env');
dotenv.config({ path: envPath });

// Allow configuring trust proxy via environment for safer local vs prod behavior.
// Default is 1 hop (matches a single reverse proxy in front of the app, e.g. Render),
// which correctly resolves the real client IP while still rejecting any additional
// spoofed X-Forwarded-For hops an attacker might prepend.
const TRUST_PROXY = Number(process.env.TRUST_PROXY || 1);

// Development bypass token (only used when explicitly set in .env)
const DEV_BYPASS_TOKEN = process.env.DEV_BYPASS_TOKEN || null;
const IS_DEVELOPMENT = process.env.NODE_ENV === 'development';
if (!IS_DEVELOPMENT && DEV_BYPASS_TOKEN) {
  throw new Error('DEV_BYPASS_TOKEN must not be set outside development');
}

// =================================================================
// دوال التشفير ثنائي الاتجاه (AES Encryption)
// =================================================================

// مفتاح التشفير (يجب أن يكون 32 بايت في شكل hex => 64 حرف)
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;

if (!ENCRYPTION_KEY) {
  console.error("⛔️ خطأ: يجب تعيين ENCRYPTION_KEY في متغيرات البيئة. ضع مفتاح AES-256 (32 bytes) في صيغة hex.");
  process.exit(1);
}

// تحقق من الطول (64 hex chars -> 32 bytes)
if (typeof ENCRYPTION_KEY !== 'string' || ENCRYPTION_KEY.length !== 64 || !/^[0-9a-fA-F]+$/.test(ENCRYPTION_KEY)) {
  console.error('⛔️ ENCRYPTION_KEY غير صحيحة. يجب أن تكون سلسلة hex بطول 64 (32 bytes).');
  process.exit(1);
}

console.log('✅ تم تحميل ENCRYPTION_KEY من متغيرات البيئة.');

// متجه التشفير (IV) - يجب أن يكون عشوائياً لكل عملية تشفير
const generateIV = () => crypto.randomBytes(12); // 96-bit nonce recommended for GCM

const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);

const hashPasswordForStorage = async (plainPassword) => bcrypt.hash(String(plainPassword), BCRYPT_ROUNDS);

/**
 * تشفير النص باستخدام AES-256-GCM (يوفر مصادقة البيانات)
 * @param {string} text - النص المراد تشفيره
 * @returns {Object|null} - { encryptedData, iv, authTag } أو null
 */
const encryptAES = (text) => {
  if (text === null || text === undefined) return null;
  const iv = generateIV();
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(ENCRYPTION_KEY, 'hex'), iv);
  const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    encryptedData: encrypted.toString('hex'),
    iv: iv.toString('hex'),
    authTag: authTag.toString('hex')
  };
};

/**
 * فك تشفير النص باستخدام AES-256-GCM
 * @param {string} encryptedData - النص المشفر (hex)
 * @param {string} iv - متجه التشفير (hex)
 * @param {string} authTag - علامة المصادقة (hex)
 * @returns {string|null} - النص الأصلي
 */
const decryptAES = (encryptedData, iv, authTag) => {
  if (!encryptedData || !iv || !authTag) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(ENCRYPTION_KEY, 'hex'), Buffer.from(iv, 'hex'));
    decipher.setAuthTag(Buffer.from(authTag, 'hex'));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(encryptedData, 'hex')), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (e) {
    console.error('[decryptAES] Decryption failed:', e.message);
    return null;
  }
};

/**
 * تشفير كائن JSON وحفظه كسلسلة
 * @param {Object} obj - الكائن المراد تشفيره
 * @returns {string} - السلسلة المشفرة
 */
const encryptObject = (obj) => {
  if (obj === null || obj === undefined) return null;
  const jsonString = JSON.stringify(obj);
  return encryptAES(jsonString);
};

/**
 * فك تشفير سلسلة JSON واستعادتها ككائن
 * @param {string} encryptedData - السلسلة المشفرة
 * @param {string} iv - متجه التشفير
 * @returns {Object} - الكائن الأصلي
 */
const decryptObject = (encryptedData, iv, authTag) => {
  if (!encryptedData || !iv || !authTag) return null;
  const jsonString = decryptAES(encryptedData, iv, authTag);
  try {
    return JSON.parse(jsonString);
  } catch (e) {
    return null;
  }
};

// Normalize decrypted output: if it's a JSON-quoted string like '"0123"' or
// a JSON object string, parse/unquote it so callers receive a plain value.
const normalizeDecrypted = (val) => {
  if (val === null || typeof val === 'undefined') return null;
  if (typeof val !== 'string') return val;
  const s = val.trim();

  // quoted JSON string: "..."
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === 'string' ? parsed : String(parsed);
    } catch (e) {
      return s.substring(1, s.length - 1);
    }
  }

  // JSON object/array string
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try {
      return JSON.parse(s);
    } catch (e) {
      return s;
    }
  }

  return s;
};

/**
 * دالة مساعدة لفك تشفير الحقل من قاعدة البيانات
 * @param {string} encryptedField - الحقل المشفر (قد يكون نص عادي أو JSON مشفر)
 * @returns {string|null} - القيمة الأصلية أو null إذا كان الحقل فارغ
 */
const decryptField = (encryptedField) => {
  if (!encryptedField) return null;

  // في حال كانت القيمة النصية "null" أو "undefined"
  if (typeof encryptedField === 'string' && (encryptedField.trim() === 'null' || encryptedField.trim() === 'undefined')) {
    return null;
  }

  // إذا كانت القيمة كائناً بالفعل (JSONB)، فك التشفير مباشرة
  if (typeof encryptedField === 'object') {
    if (!encryptedField) return null;
    const obj = encryptedField;
    if (obj.encryptedData && obj.iv && obj.authTag) {
      return normalizeDecrypted(decryptAES(obj.encryptedData, obj.iv, obj.authTag));
    }
    return null;
  }
  // محاولة دعم عدة أشكال للحقل المشفّر:
  // - JSON object (returned by JSONB)
  // - stringified JSON ("{...}")
  // - double-encoded / escaped JSON ("{\"encryptedData\":...}")
  if (typeof encryptedField === 'string') {
    const s = encryptedField.trim();

    // حاول التعامل مع stringified JSON أو escaped JSON
    if (s.startsWith('{') || s.startsWith('"') || s.includes('encryptedData')) {
      try {
        let candidate = s;
        // إذا كانت السلسلة مقتبسة مثل '"{...}"' فك الاقتباس أولاً
        if (candidate.startsWith('"')) {
          try {
            candidate = JSON.parse(candidate);
          } catch (e) {
            // تجاهل إذا لم تنجح عملية JSON.parse هنا
          }
        }

        // إذا تحتوي على مقاومات اقتباس داخلية، حاول إزالتها
        if (typeof candidate === 'string' && candidate.indexOf('\\"encryptedData\\"') !== -1) {
          candidate = candidate.replace(/\\"/g, '"');
        }

        // حاول تحليل JSON النهائي
        if (typeof candidate === 'string' && candidate.trim().startsWith('{')) {
          const parsed = JSON.parse(candidate);
          if (parsed && parsed.encryptedData && parsed.iv && parsed.authTag) {
            try {
              return normalizeDecrypted(decryptAES(parsed.encryptedData, parsed.iv, parsed.authTag));
            } catch (e) {
              if (process.env.NODE_ENV !== 'production') console.warn('[decryptField] decryptAES failed:', e);
              return null;
            }
          }
        }
      } catch (e) {
        if (process.env.NODE_ENV !== 'production') console.debug('[decryptField] JSON parse attempt failed:', e);
        // استمر لمحاولات أخرى
      }
    }

    // إذا كانت السلسلة عبارة عن نص عادي (مثل IMEI غير مشفّر)، أعِدها كما هي
    // إذا كانت السلسلة تحتوي أرقام فقط فاعتبرها قيمة صالحة
    if (/^\d+$/.test(s)) return normalizeDecrypted(s);

    // في الحالات الأخرى، أعِد السلسلة كما هي إذا كانت تبدو عادية
    // (ليست JSON مشفّر)
    if (!s.includes('encryptedData') && !s.includes('authTag')) return normalizeDecrypted(s);

    // في حال فشل التعرف على أي نموذج صالح، لا نُرجع النص المشفر الخام
    return null;
  }
  return null;
};

const isEncryptedPayloadObject = (value) => {
  return !!(value && typeof value === 'object' && value.encryptedData && value.iv && value.authTag);
};

const encryptFieldForStorage = (value) => {
  if (value === null || typeof value === 'undefined') return null;

  if (isEncryptedPayloadObject(value)) {
    return JSON.stringify(value);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return value;
    try {
      const parsed = JSON.parse(trimmed);
      if (isEncryptedPayloadObject(parsed)) return trimmed;
    } catch (e) {
      // not encrypted JSON string; continue and encrypt below
    }
  }

  const encrypted = encryptAES(value);
  return encrypted ? JSON.stringify(encrypted) : value;
};




// =================================================================
// 2. تهيئة العملاء والخدمات (Clients & Services)
// =================================================================

// --- تهيئة Firebase Admin SDK ---
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'imeisafe-b2dd8';
const CLIENT_EMAIL = process.env.FIREBASE_CLIENT_EMAIL;
const PRIVATE_KEY = process.env.FIREBASE_PRIVATE_KEY;

// تعريف auth في النطاق الرئيسي
let auth;

// إذا لم يتم تعريف المفتاح الخاص في متغيرات البيئة، استخدم ملف الخدمة
if (!PRIVATE_KEY) {
  console.log('استخدام ملف الخدمة للـ Firebase');
  const SERVICE_ACCOUNT_FILE = path.join(__dirname, 'firebase-service-account.json');
  auth = new google.auth.GoogleAuth({
    keyFile: SERVICE_ACCOUNT_FILE,
    scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
  });
} else {
  console.log('استخدام متغيرات البيئة للـ Firebase');
  // ⭐ إضافة تحقق للتأكد من وجود المفاتيح المطلوبة
  if (!CLIENT_EMAIL || !PRIVATE_KEY) {
    console.error("❌ خطأ: متغيرات البيئة FIREBASE_CLIENT_EMAIL أو FIREBASE_PRIVATE_KEY غير موجودة.");
    process.exit(1); // إيقاف الخادم إذا كانت المتغيرات ناقصة
  }
  auth = new google.auth.GoogleAuth({
    credentials: {
      type: "service_account",
      project_id: PROJECT_ID,
      client_email: CLIENT_EMAIL,
      private_key: PRIVATE_KEY.replace(/\\n/g, '\n'),
    },
    scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
  });
}

// --- تهيئة Resend ---
const resend = new Resend(process.env.RESEND_API_KEY);

const app = express();

// ✅ SECURITY: Parse cookies and setup session
app.use(cookieParser());
app.use(session(SECURITY_CONFIG.SESSION));

// ✅ SECURITY: Enable CORS with whitelisted origins
const CLIENT_ORIGINS = SECURITY_CONFIG.ALLOWED_ORIGINS;
app.use(cors({
  origin: (origin, callback) => {
    console.log("Origin =", origin);

    if (!origin || CLIENT_ORIGINS.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("CORS not allowed"));
    }


  },
  credentials: true,
  optionsSuccessStatus: 200
}));

// Capture raw body for debugging and protect against malformed JSON
app.use(express.json({
  limit: '50mb',
  verify: (req, res, buf, encoding) => {
    try {
      req.rawBody = buf.toString(encoding || 'utf8');
    } catch (e) {
      req.rawBody = '';
    }
  }
}));

app.use(express.urlencoded({
  limit: '50mb',
  extended: true,
  verify: (req, res, buf, encoding) => {
    try {
      req.rawBody = buf.toString(encoding || 'utf8');
    } catch (e) {
      req.rawBody = '';
    }
  }
}));

// Middleware to handle JSON parse errors and log raw body for debugging
app.use((err, req, res, next) => {
  if (!err) return next();
  const isBodyParserError = err instanceof SyntaxError || err.type === 'entity.parse.failed' || err.status === 400;
  if (isBodyParserError) {
    try {
      if (process.env.NODE_ENV !== 'production') {
        console.error('[body-parser] JSON parse error:', err && err.message);
        console.error('[body-parser] rawBody:', req && req.rawBody ? req.rawBody : '<empty>');
      }
    } catch (logErr) {
      if (process.env.NODE_ENV !== 'production') console.error('[body-parser] failed to log raw body', logErr && logErr.message);
    }
    if (!res.headersSent) return res.status(400).json({ error: 'Invalid JSON payload' });
  }
  return next(err);
});

// If behind a proxy (Render, Heroku, etc.) trust proxy headers so req.secure and x-forwarded-proto work.
// ✅ SECURITY: Previously set to `true`, which trusts an unlimited number of
// X-Forwarded-For hops and lets a client spoof its own IP (bypassing IP-based
// rate limiting and polluting audit logs). Now trusts only TRUST_PROXY hop(s).
app.set('trust proxy', TRUST_PROXY);
console.log('Configured TRUST_PROXY (env):', process.env.TRUST_PROXY, '=> numeric TRUST_PROXY:', TRUST_PROXY);
console.log("Express app.get('trust proxy') =>", app.get('trust proxy'));

// Security headers with explicit HSTS in production
if (process.env.NODE_ENV === 'production') {
  app.use(helmet({
    hsts: {
      maxAge: 31536000, // 1 year
      includeSubDomains: true,
      preload: true
    }
  }));
} else {
  app.use(helmet());
}

// Enforce HTTPS in production by redirecting HTTP requests to HTTPS
app.use((req, res, next) => {
  try {
    if (process.env.NODE_ENV === 'production') {
      const proto = req.headers['x-forwarded-proto'] || req.protocol;
      if (proto && String(proto).toLowerCase() !== 'https') {
        const host = req.headers.host || '';
        return res.redirect(301, `https://${host}${req.originalUrl}`);
      }
    }
  } catch (e) {
    // don't break requests if enforcement middleware fails
    console.warn('HTTPS enforcement middleware error', e);
  }
  return next();
});

// ✅ SECURITY: Global rate limiter (TIGHTENED)
const GLOBAL_RATE_WINDOW_MS = SECURITY_CONFIG.RATE_LIMITS.GLOBAL.windowMs;
const GLOBAL_RATE_MAX = SECURITY_CONFIG.RATE_LIMITS.GLOBAL.max; // تشديد من 200 إلى 100
const localGlobalRate = new Map();

const globalRateMiddleware = (req, res, next) => {
  if (redisClient) {
    (async () => {
      try {
        const key = `globalrl:${req.ip}`;
        const current = await redisClient.incr(key);
        if (current === 1) await redisClient.pexpire(key, GLOBAL_RATE_WINDOW_MS);
        if (current > GLOBAL_RATE_MAX) {
          res.status(429).json({ error: 'محظور: تجاوزت الحد الأقصى للمحاولات' });
          return;
        }
        next();
      } catch (e) {
        if (process.env.NODE_ENV !== 'production') console.error('Redis rate limit error:', e);
        next();
      }
    })();
  } else {
    try {
      const key = req.ip;
      const now = Date.now();
      const entry = localGlobalRate.get(key) || { count: 0, start: now };
      if (now - entry.start > GLOBAL_RATE_WINDOW_MS) {
        entry.count = 0;
        entry.start = now;
      }
      entry.count += 1;
      localGlobalRate.set(key, entry);
      if (entry.count > GLOBAL_RATE_MAX) {
        res.status(429).json({ error: 'محظور: تجاوزت الحد الأقصى للمحاولات' });
        return;
      }
      next();
    } catch (e) {
      next();
    }
  }
};
app.use(globalRateMiddleware);


// ✅ SECURITY: Rate limiter for creating app users (TIGHTENED)
const CREATE_APP_USER_WINDOW_MS = SECURITY_CONFIG.RATE_LIMITS.CREATE_APP_USER.windowMs; // 24 ساعة
const DEFAULT_CREATE_APP_USER_MAX = process.env.NODE_ENV !== 'production' ? 50 : SECURITY_CONFIG.RATE_LIMITS.CREATE_APP_USER.max; // تشديد من 20 إلى 5
const CREATE_APP_USER_MAX = Number(process.env.CREATE_APP_USER_MAX) || DEFAULT_CREATE_APP_USER_MAX;
const createAppUserLimiter = rateLimit({
  windowMs: CREATE_APP_USER_WINDOW_MS,
  max: CREATE_APP_USER_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  trustProxy: TRUST_PROXY,
  handler: (req, res) => res.status(429).json({ error: 'Too many account creation attempts, please try later.' })
});

// ✅ SECURITY: Rate limiter for IMEI search
const searchImeiLimiter = rateLimit({
  windowMs: SECURITY_CONFIG.RATE_LIMITS.SEARCH_IMEI.windowMs,
  max: SECURITY_CONFIG.RATE_LIMITS.SEARCH_IMEI.max,
  standardHeaders: true,
  legacyHeaders: false,
  trustProxy: TRUST_PROXY,
  handler: (req, res) => res.status(429).json({ error: 'Too many IMEI search attempts, please try later.' })
});

// ✅ SECURITY: Rate limiter for owner verification endpoint
const verifyOwnerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  trustProxy: TRUST_PROXY,
  handler: (req, res) => res.status(429).json({ error: 'Too many verification attempts, please try later.' })
});


// ✅ SECURITY: Login rate limiter (NEW)
const loginLimiter = rateLimit({
  windowMs: SECURITY_CONFIG.RATE_LIMITS.LOGIN.windowMs, // 15 دقيقة
  max: SECURITY_CONFIG.RATE_LIMITS.LOGIN.max, // 5 محاولات
  standardHeaders: true,
  legacyHeaders: false,
  trustProxy: TRUST_PROXY,
  handler: (req, res) => res.status(429).json({ error: 'Too many login attempts, please try later.' }),
  skip: (req) => req.user // لا تحد للمستخدمين المسجلين
});


// Middleware: if incoming body is encrypted (encryptedData + iv + authTag), try to decrypt and replace req.body
app.use((req, res, next) => {
  try {
    const body = req.body;
    if (body && body.encryptedData && body.iv && body.authTag) {
      try {
        const decrypted = decryptObject(body.encryptedData, body.iv, body.authTag);
        if (decrypted) {
          // Replace body with decrypted object
          req.body = decrypted;
          if (process.env.NODE_ENV !== 'production') console.log('[decrypt-middleware] decrypted incoming payload');
        }
      } catch (e) {
        console.warn('[decrypt-middleware] failed to decrypt incoming payload', e);
        // fall through: keep original body
      }
    }
  } catch (e) {
    // ignore
  }
  return next();
});

// Optional Redis client for shared state (usedSignatures, rate-limits, etc.)
const REDIS_URL = process.env.REDIS_URL || null;
let redisClient = null;
if (REDIS_URL) {
  try {
    redisClient = new Redis(REDIS_URL);
    redisClient.on('error', (err) => { if (process.env.NODE_ENV !== 'production') console.error('Redis error:', err); });
    console.log('Connected to Redis for shared state');
  } catch (e) {
    if (process.env.NODE_ENV !== 'production') console.error('Failed to initialize Redis client:', e);
    redisClient = null;
  }
}

// Helper to log internal errors and return a generic message to clients
function sendError(res, status = 500, userMessage = 'حدث خطأ في الخادم', err = null, extra = {}) {
  try {
    if (err && process.env.NODE_ENV !== 'production') console.error(err);
  } catch (logErr) {
    if (process.env.NODE_ENV !== 'production') console.error('Failed to log error:', logErr);
  }
  if (res.headersSent) return; // avoid double responses
  return res.status(status).json({ ...extra, error: userMessage });
}

// ✅ SECURITY: Add CSRF protection middleware (before routes)
// Expose CSRF token endpoint BEFORE applying CSRF protection so frontend
// can fetch a fresh token without being blocked by the protection middleware.
app.get('/api/csrf-token', getCsrfToken);

// Simple compatibility middleware: allow requests where the `X-CSRF-Token`
// header exactly equals the `x-csrf-token` cookie. This provides a
// lightweight fallback for clients that fetch the token and echo it back
// without requiring the full doubleCsrf internal format. Place BEFORE the
// doubleCsrf protection so we can short-circuit validation when possible.
app.use((req, res, next) => {
  try {
    const methodsNeedingCsrf = ['POST', 'PUT', 'PATCH', 'DELETE'];
    if (methodsNeedingCsrf.includes(req.method)) {
      const header = req.header('X-CSRF-Token');
      const cookie = req.cookies && req.cookies['x-csrf-token'];
      if (header && cookie && header === cookie) return next();
    }
  } catch (e) {
    // ignore and fall through to normal CSRF protection
  }

  return next();
});

// Optional unprotected admin endpoint for environments where CSRF is not used.
// This endpoint mirrors /admin/reject-phone but does NOT require a CSRF token.
// It DOES require a valid Authorization: Bearer <token> for an admin user.
app.post('/admin/reject-phone-no-csrf', async (req, res) => {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader) return res.status(401).json({ error: 'Unauthorized: missing token' });
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;

    // validate auth token with Supabase
    const { data: authData, error: authErr } = await supabase.auth.getUser(token);
    if (authErr || !authData || !authData.user) return res.status(401).json({ error: 'Unauthorized: invalid token' });

    const user = authData.user;

    // fetch app role
    const { data: appUser, error: roleErr } = await supabase.from('users').select('role').eq('id', user.id).maybeSingle();
    if (roleErr) console.warn('/admin/reject-phone-no-csrf role fetch error', roleErr);
    const role = appUser && appUser.role ? String(appUser.role).toLowerCase() : 'free_user';
    if (!role.includes('admin')) return res.status(403).json({ error: 'Forbidden: admin only' });

    const { phoneId, reason } = req.body || {};
    if (!phoneId || !reason) return res.status(400).json({ error: 'phoneId and reason required' });

    const { data: phone, error: phoneErr } = await supabase.from('phones').select('*').eq('id', phoneId).maybeSingle();
    if (phoneErr) throw phoneErr;
    if (!phone) return res.status(404).json({ error: 'phone not found' });

    const user_id = phone.user_id || phone.userId || phone.owner_id || phone.owner || null;

    const { data: updated, error: updateErr } = await supabase.from('phones').update({ status: 'rejected' }).eq('id', phoneId).select().maybeSingle();
    if (updateErr) throw updateErr;

    if (user_id) {
      const notif = { user_id: user_id, title: 'تم رفض طلب تسجيل الهاتف', message: reason, is_read: false };
      const { error: notifErr } = await supabase.from('notifications').insert(notif);
      if (notifErr) console.warn('/admin/reject-phone-no-csrf: notification insert failed', notifErr);
    }

    try {
      await logAudit({
        userId: user.id || null,
        action: 'reject_phone_no_csrf',
        resourceType: 'phone',
        resourceId: phoneId,
        details: { reason },
        ip: req.ip,
        userAgent: req.headers['user-agent']
      });
    } catch (e) {
      console.warn('/admin/reject-phone-no-csrf: audit failed', e);
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('/admin/reject-phone-no-csrf error', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Apply CSRF protection to subsequent routes, but allow explicit path skips
const CSRF_SKIP_PATHS = [
  '/admin/reject-phone'
];
app.use((req, res, next) => {
  // CSRF disabled by request of operator — bypassing doubleCsrf for all routes
  if (process.env.NODE_ENV !== 'production') console.log('[csrf] global CSRF bypass enabled');
  return next();
});

// ✅ SECURITY: CSRF error handler
app.use(csrfErrorHandler);

// ✅ SECURITY: CSRF token endpoint is registered earlier (above CSRF middleware)

// Endpoint: توليد signed URL قصير الأجل لملفات التخزين
// يقبل: { bucket, path, expiresIn (بالثواني) }
app.get('/api/signed-url', verifyJwtToken, async (req, res) => {
  try {
    const { bucket, path, expiresIn = 900 } = req.query; // 15 دقيقة افتراضياً (900 ثانية)

    if (!bucket || !path) {
      return res.status(400).json({ error: 'bucket and path are required' });
    }

    // تحقق من أن الـ bucket آمن (whitelist of allowed buckets)
    const allowedBuckets = ['registerphone', 'phone_reports', 'transfer-assets'];
    if (!allowedBuckets.includes(String(bucket))) {
      return res.status(400).json({ error: 'Invalid bucket' });
    }

    // تجنب path traversal attacks
    if (String(path).includes('..') || String(path).includes('./')) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // توليد signed URL بالمدة المطلوبة
    const expirationSeconds = Math.min(Number(expiresIn) || 900, 86400); // حد أقصى 24 ساعة
    const cleanedPath = String(path).replace(/^\/+/, '');

    // Diagnostic logging to help debug failing signed-url requests
    try {
      const requester = req.user && req.user.id ? req.user.id : 'unknown';
      const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
      console.log(`/api/signed-url called by=${requester} bucket=${String(bucket)} path=${cleanedPath} expiresIn=${expirationSeconds} ip=${clientIp}`);
    } catch (logErr) {
      console.error('Failed to log /api/signed-url request details', logErr);
    }

    try {
      // Quick heuristic: for transfer-assets we commonly store receipts under 'receipts/<filename>'.
      // Try that prefixed path first when caller passed only a filename to avoid extra download checks.
      if (String(bucket) === 'transfer-assets' && !cleanedPath.startsWith('receipts/')) {
        try {
          const prefPath = `receipts/${cleanedPath}`;
          const { data: prefData, error: prefErr } = await supabase.storage
            .from(String(bucket))
            .createSignedUrl(prefPath, expirationSeconds);
          if (!prefErr && prefData && prefData.signedUrl) {
            return res.json({ signedUrl: prefData.signedUrl, path: prefPath });
          }
        } catch (e) {
          // ignore and continue to the normal flow below
        }
      }

      const { data, error } = await supabase.storage
        .from(String(bucket))
        .createSignedUrl(cleanedPath, expirationSeconds);

      if (error) {
        console.error('Error creating signed URL (createSignedUrl):', error);
        // حاول التحقق من وجود الملف كسبب شائع للفشل
        try {
          const { data: dlData, error: dlErr } = await supabase.storage.from(String(bucket)).download(cleanedPath);
          if (dlErr) {
            console.error('Signed-url: object not found or download failed for path:', cleanedPath, dlErr && dlErr.message ? dlErr.message : dlErr);

            // حاول البحث عن الملف في مسارات محتملة شائعة (prefixes)
            const prefixes = ['receipts/', `${req.user?.id || ''}/`, 'images/', 'phone-images/', 'phones/'].filter(Boolean);
            for (const p of prefixes) {
              try {
                const tryPath = (p + cleanedPath).replace(/^\/+/, '');
                const { data: testDl, error: testErr } = await supabase.storage.from(String(bucket)).download(tryPath);
                if (!testErr) {
                  // وجدنا الملف في مسار بديل — قم بإنشاء signed URL لهذا المسار
                  const { data: altData, error: altErr } = await supabase.storage.from(String(bucket)).createSignedUrl(tryPath, expirationSeconds);
                  if (!altErr && altData && altData.signedUrl) {
                    return res.json({ signedUrl: altData.signedUrl, path: tryPath });
                  }
                }
              } catch (pe) {
                // تجاهل المحاولات الفاشلة واستمر
              }
            }

            return res.status(404).json({ error: 'Object not found in storage', details: dlErr && dlErr.message ? dlErr.message : dlErr });
          }
          // إذا نجح التنزيل ولكن createSignedUrl فشل لسبب آخر، قم بإرجاع خطأ مفصّل في بيئة التطوير
          console.error('createSignedUrl failed but object exists; returning server error');
          if (process.env.NODE_ENV !== 'production') {
            try {
              const listChecks = {};
              const prefixesToCheck = [cleanedPath, `receipts/${cleanedPath}`, `images/${cleanedPath}`, `phone_reports/${cleanedPath}`];
              for (const p of prefixesToCheck) {
                try {
                  const prefix = p.replace(/^\/+/, '').replace(/\/+$/, '');
                  const { data: listData, error: listErr } = await supabase.storage.from(String(bucket)).list(prefix, { limit: 50 });
                  listChecks[p] = { ok: !listErr, items: listData || null, error: listErr ? (listErr.message || listErr) : null };
                } catch (le) {
                  listChecks[p] = { ok: false, items: null, error: String(le) };
                }
              }
              return res.status(500).json({ error: 'Failed to create signed URL', details: error, listChecks });
            } catch (diagErr) {
              console.error('Diagnostic list check failed:', diagErr);
            }
          }
          return res.status(500).json({ error: 'Failed to create signed URL', details: error });
        } catch (inner) {
          console.error('Error while checking object existence:', inner);
          return res.status(500).json({ error: 'Failed to create signed URL' });
        }
      }

      return res.json({ signedUrl: data?.signedUrl || null });
    } catch (createErr) {
      console.error('Unexpected error creating signed URL:', createErr);
      return res.status(500).json({ error: 'Failed to create signed URL', details: createErr && createErr.message ? createErr.message : null });
    }
  } catch (err) {
    console.error('Error in /api/signed-url:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});


// ⭐ Endpoint لجلب mainimage_url من جدول ads_offar
app.get('/api/offers/mainimage', async (req, res) => {
  try {
    const adId = req.query.id;
    if (adId) {
      // جلب الصورة بناءً على الـ id المحدد
      const { data, error } = await supabase
        .from('ads_offar')
        .select('mainimage_url')
        .eq('id', adId)
        .single();
      if (error || !data || !data.mainimage_url) {
        return res.status(404).json({ mainimage_url: null, error: 'Not found' });
      }
      return res.json({ mainimage_url: data.mainimage_url });
    } else {
      // إذا لم يتم تمرير id، جلب أول صف كافتراضي
      const { data, error } = await supabase
        .from('ads_offar')
        .select('mainimage_url')
        .order('id', { ascending: true })
        .limit(1)
        .single();
      if (error || !data || !data.mainimage_url) {
        return res.status(404).json({ mainimage_url: null, error: 'Not found' });
      }
      return res.json({ mainimage_url: data.mainimage_url });
    }
  } catch (e) {
    return res.status(500).json({ mainimage_url: null, error: 'Server error' });
  }
});

// Temporary debug endpoint to list storage items matching a filename or prefix
app.get('/api/debug-storage-list', verifyJwtToken, async (req, res) => {
  try {
    if (process.env.NODE_ENV === 'production') return res.status(404).json({ error: 'Not available' });
    const bucket = String(req.query.bucket || '');
    const filename = String(req.query.filename || '').trim();
    if (!bucket || !filename) return res.status(400).json({ error: 'bucket and filename required' });

    // Try exact filename, receipts/, and a fuzzy search by listing root and filtering
    const results = {};

    // exact
    try {
      const { data, error } = await supabase.storage.from(bucket).list('', { search: filename, limit: 100 });
      results.search = { ok: !error, items: data || null, error: error ? (error.message || error) : null };
    } catch (e) {
      results.search = { ok: false, error: String(e) };
    }

    // receipts/ prefix
    try {
      const p = `receipts/${filename}`;
      const { data, error } = await supabase.storage.from(bucket).list('receipts', { limit: 100 });
      results.receipts_prefix = { ok: !error, items: data || null, error: error ? (error.message || error) : null, triedPath: p };
    } catch (e) {
      results.receipts_prefix = { ok: false, error: String(e) };
    }

    // full list root (capped)
    try {
      const { data, error } = await supabase.storage.from(bucket).list('', { limit: 200 });
      results.root = { ok: !error, items: data || null, error: error ? (error.message || error) : null };
    } catch (e) {
      results.root = { ok: false, error: String(e) };
    }

    return res.json({ ok: true, bucket, filename, results });
  } catch (err) {
    console.error('/api/debug-storage-list error', err);
    return res.status(500).json({ error: 'Server error', details: String(err) });
  }
});

// Endpoint بسيط لتشفير بيانات الدفع أو أي JSON حساس في الخلفية
app.post('/api/encrypt', async (req, res) => {
  try {
    const obj = req.body;
    if (!obj) return res.status(400).json({ error: 'No payload' });
    const encrypted = encryptObject(obj);
    if (!encrypted) return res.status(500).json({ error: 'Encryption failed' });
    return res.json(encrypted);
  } catch (e) {
    if (process.env.NODE_ENV !== 'production') console.error('/api/encrypt error', e);
    return sendError(res, 500, 'Encryption error', e);
  }
});

// Webhook: Supabase Auth -> call this when a user confirms email.
// Configure Supabase Auth webhooks to send events to this URL.
// For security, set SUPABASE_WEBHOOK_SECRET in .env and send it in header 'x-webhook-secret'.
// NOTE: Supabase auth webhook handling removed. The application now relies on
// the client/server `POST /api/create-app-user` flow which is idempotent and
// is called by the app on first successful authenticated session after
// email confirmation. Keep a disabled endpoint to provide a clear response
// if an external webhook is still configured.
app.post('/api/supabase-auth-webhook', (req, res) => {
  console.warn('/api/supabase-auth-webhook called but webhook support is disabled on this server');
  return res.status(410).json({ error: 'Webhook disabled. Use client-side create-on-first-session flow.' });
});

// ⭐ نقطة نهاية للتحقق الشامل من IMEI (البلاغات، التسجيل، والإعلانات السابقة)
// ⭐ نقطة نهاية للتحقق الشامل من IMEI (البلاغات، التسجيل، والإعلانات السابقة)
app.post('/api/imei-masked-info', verifyJwtToken, async (req, res) => {
  try {
    const { imei } = req.body;
    const userId = req.user?.id; // جلب معرف المستخدم من التوكن

    if (!imei) return res.status(400).json({ error: 'IMEI is required' });
    if (!isImeiAllowed(imei, req.user?.role)) {
      return res.status(400).json({ error: 'invalid_imei', message: 'Enter a valid 15-digit IMEI' });
    }
    const normalizedImei = String(imei).replace(/\D/g, '');

    // 1. التحقق من جدول البلاغات (active reports)
    const imeiHash = getImeiHash(imei);
    let reports = [];
    if (imeiHash) {
      const { data, error } = await supabase.from('phone_reports').select('imei, imei_hash').eq('status', 'active').eq('imei_hash', imeiHash);
      if (!error) {
        reports = data || [];
      }
    }

    if (!reports.length) {
      const { data, error } = await supabase.from('phone_reports').select('imei, imei_hash').eq('status', 'active');
      if (!error) {
        reports = data || [];
      }
    }

    const isStolen = (reports || []).some(r => {
      if (imeiHash && r.imei_hash) {
        return r.imei_hash === imeiHash;
      }
      const dec = decryptField(r.imei);
      return dec && String(dec).replace(/\D/g, '') === normalizedImei;
    });
    if (isStolen) return res.json({ found: true, hasActiveReport: true });

    // 2. ⭐ التحقق من جدول phones (وجود إعلان سابق)
    const { data: ads } = await supabase.from('phones').select('id, imei, phone_type').not('status', 'eq', 'deleted');
    const existingAd = (ads || []).find(a => {
      const dec = decryptField(a.imei);
      return dec && String(dec).replace(/\D/g, '') === normalizedImei;
    });

    if (existingAd) {
      return res.json({
        found: true,
        hasActiveAd: true,
        adId: existingAd.id,
        phone_type: existingAd.phone_type
      });
    }

    // 3. التحقق من جدول التسجيل (registered_phones)
    const { data: registered } = await supabase
      .from('registered_phones')
      .select('id, imei, phone_type, user_id, registration_date, created_at');
    const matchingRegistrations = (registered || []).filter(r => {
      const dec = decryptField(r.imei);
      return dec && String(dec).replace(/\D/g, '') === normalizedImei;
    });
    matchingRegistrations.sort((left, right) => {
      const leftDate = Date.parse(left.registration_date || left.created_at || '') || 0;
      const rightDate = Date.parse(right.registration_date || right.created_at || '') || 0;
      return rightDate - leftDate || Number(right.id || 0) - Number(left.id || 0);
    });
    const reg = matchingRegistrations[0] || null;

    if (reg) {
      return res.json({
        found: true,
        isRegistered: true,
        phone_type: reg.phone_type,
        isOwner: userId === reg.user_id
      });
    }

    // 4. ⭐ التعديل الجديد: إذا لم يتم العثور على IMEI، جلب بيانات المستخدم الحالي للملء التلقائي (مقنعة)
    if (!reg && userId) {
      try {
        // جلب بيانات المستخدم الحالي من جدول users
        const { data: userData, error: userError } = await supabase
          .from('users')
          .select('full_name, phone, id_last6, country_code')
          .eq('id', userId)
          .maybeSingle();

        if (!userError && userData) {
          // فك تشفير بيانات المستخدم
          const decryptedFullName = decryptField(userData.full_name) || '';
          const decryptedPhone = decryptField(userData.phone) || '';
          const decryptedIdLast6 = decryptField(userData.id_last6) || '';

          // ⭐ استخراج كود الدولة
          let countryCode = userData.country_code || '';

          // إذا لم يكن كود الدولة موجوداً، حاول استخراجه من رقم الهاتف
          if (!countryCode && decryptedPhone) {
            const cleanPhone = decryptedPhone.replace(/\D/g, '');
            const knownCountryCodes = ['966', '20', '971', '965', '974', '973', '968', '970'];

            for (const code of knownCountryCodes) {
              if (cleanPhone.startsWith(code)) {
                countryCode = `+${code}`;
                break;
              }
            }
          }

          // إذا لم يتم العثور على كود الدولة، استخدم كود افتراضي (مثلاً السعودية)
          if (!countryCode) {
            countryCode = '+966';
          }

          // ⭐ إخفاء البيانات (Masking)
          const maskedFullName = maskName(decryptedFullName);
          const maskedPhone = maskPhoneNumber(decryptedPhone);
          const maskedIdLast6 = maskIdLast6(decryptedIdLast6);

          // إرجاع البيانات المقنعة للملء التلقائي مع القيم الفعلية المشفرة داخل حقول _raw
          return res.json({
            found: false,
            autoFillData: {
              ownerName: maskedFullName, // الاسم مقنع
              phoneNumber: maskedPhone, // رقم الهاتف مقنع
              idLast6: maskedIdLast6, // آخر 6 أرقام مقنعة
              // حقول فعلية (غير مقنعة) متاحة للعميل الموثوق إذا احتاج إلى الإرسال
              ownerNameRaw: decryptedFullName,
              phoneNumberRaw: decryptedPhone,
              idLast6Raw: decryptedIdLast6,
              // ⭐ إضافة كود الدولة إلى الاستجابة
              country_code: countryCode,
              isReadOnly: true // البيانات للقراءة فقط
            }
          });
        }
      } catch (e) {
        console.error('[imei-masked-info] Error fetching user data for auto-fill:', e);
      }
    }


    // إذا لم يتم العثور على أي شيء
    return res.json({ found: false });
  } catch (err) {
    console.error('imei-masked-info error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// Internal endpoint: create application `users` row after auth signup
// Frontend calls this after `supabase.auth.signUp` to persist encrypted app user data.
app.post('/api/create-app-user', (req, res) => {
  // Disabled by operator request: avoid creating application rows via this endpoint.
  console.warn('/api/create-app-user called but is disabled on this server');
  return res.status(410).json({ error: 'create-app-user endpoint disabled' });
});

// Temporary test endpoint: encrypt payload and save to local file for testing
// This does NOT touch the database and is intended for local functional tests

// Temporary testing endpoint: create a Supabase Auth user (admin) and then create the
// corresponding application user via the existing `/api/create-app-user` flow.
// This endpoint is only intended for local/dev testing and requires the server
// to have a valid service role key in `SUPABASE_KEY`.

// Endpoint: register user via server (creates Supabase Auth user using service role)
// This creates the auth user but does NOT insert application rows; the
// `/api/supabase-auth-webhook` will handle creating encrypted `users`/`businesses`
// after the user confirms their email.
app.post('/api/register-user', createAppUserLimiter, async (req, res) => {
  try {
    if (!SUPABASE_URL || !SUPABASE_KEY) return res.status(500).json({ error: 'Server not configured for admin operations' });

    const { email, password, metadata } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email and password are required' });

    // Optional CAPTCHA verification: if RECAPTCHA_SECRET is set, require `captchaToken` in the request body
    const RECAPTCHA_SECRET = process.env.RECAPTCHA_SECRET || null;
    if (RECAPTCHA_SECRET) {
      const captchaToken = req.body && (req.body.captchaToken || req.headers['x-captcha-token']);
      if (!captchaToken) {
        // Do not reveal reason to client beyond a generic error
        return res.status(400).json({ error: 'captcha_required' });
      }
      try {
        const verifyRes = await fetch('https://www.google.com/recaptcha/api/siteverify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `secret=${encodeURIComponent(RECAPTCHA_SECRET)}&response=${encodeURIComponent(captchaToken)}&remoteip=${encodeURIComponent(req.ip)}`
        });
        const verifyJson = await verifyRes.json();
        if (!verifyJson || !verifyJson.success) {
          if (process.env.NODE_ENV !== 'production') console.warn('/api/register-user captcha verification failed', verifyJson);
          return res.status(400).json({ error: 'captcha_failed' });
        }
        // Optional: enforce a minimum score for v3; treat missing score as pass
        if (typeof verifyJson.score === 'number' && verifyJson.score < 0.3) {
          if (process.env.NODE_ENV !== 'production') console.warn('/api/register-user captcha score too low', verifyJson);
          return res.status(400).json({ error: 'captcha_failed' });
        }
      } catch (e) {
        if (process.env.NODE_ENV !== 'production') console.warn('/api/register-user captcha verify error', e);
        return res.status(400).json({ error: 'captcha_verification_failed' });
      }
    }

    const adminCreateUrl = `${SUPABASE_URL.replace(/\/+$/, '')}/auth/v1/admin/users`;
    // Do not auto-confirm the email: let Supabase send confirmation email
    const createResp = await fetch(adminCreateUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'apikey': SUPABASE_KEY
      },
      body: JSON.stringify({ email, password, user_metadata: metadata || {}, email_confirm: false })
    });

    const createText = await createResp.text();
    let createJson = null;
    try { createJson = JSON.parse(createText); } catch (e) { createJson = null; }

    if (!createResp.ok) {
      // Log details server-side for operators but do NOT reveal whether the email exists.
      if (process.env.NODE_ENV !== 'production') console.warn('/api/register-user admin create failed', createResp.status, createJson || createText);
      // Return a generic success-like message to avoid user enumeration.
      return res.status(200).json({ ok: true, message: 'If this email is not already registered, a confirmation email has been sent.' });
    }

    const userId = createJson && createJson.id ? createJson.id : null;
    if (!userId) {
      if (process.env.NODE_ENV !== 'production') console.warn('/api/register-user admin_create_missing_id', createJson || createText);
      return res.status(200).json({ ok: true, message: 'If this email is not already registered, a confirmation email has been sent.' });
    }

    // For security, avoid returning internal identifiers to the client which could aid enumeration.
    return res.status(200).json({ ok: true, message: 'Registration initiated. Please check your email for confirmation.' });
  } catch (e) {
    if (process.env.NODE_ENV !== 'production') console.error('/api/register-user error', e);
    return sendError(res, 500, 'Server error', e);
  }
});

// نقطة نهاية التسجيل المباشر (Simple direct register endpoint)
app.post('/api/register', async (req, res) => {
  try {
    console.log('REGISTER REQUEST');

    const {
      id,
      email,
      full_name,
      phone,           // رقم الهاتف فقط (بدون رمز الدولة)
      country_code,    // رمز الدولة (مثل +20)
      id_last6,
      role,
      store_name,
      address,
      business_type,
      language
    } = req.body;

    console.log('DATA RECEIVED:', req.body);

    if (!id || typeof id !== 'string') {
      return res.status(400).json({ error: 'invalid_user_id' });
    }
    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ error: 'invalid_email' });
    }

    const fullNameParts = typeof full_name === 'string' ? full_name.trim().split(/\s+/u).filter(Boolean) : [];
    if (fullNameParts.length < 4) {
      return res.status(400).json({ error: 'full_name_must_have_four_parts' });
    }

    // التحقق من وجود البيانات الأساسية
    if (!phone || !country_code) {
      return res.status(400).json({ error: 'رقم الهاتف ورمز الدولة مطلوبان' });
    }

    const normalizedPhone = String(phone).replace(/\D/g, '');
    if (normalizedPhone.length < 7 || normalizedPhone.length > 15) {
      return res.status(400).json({ error: 'رقم الهاتف غير صحيح' });
    }
    if (!/^\d{6}$/.test(String(id_last6 || '').trim())) {
      return res.status(400).json({ error: 'يجب إدخال آخر 6 أرقام من البطاقة' });
    }

    const normalizedRole = String(role || '').toLowerCase();
    if (!normalizedRole) {
      return res.status(400).json({ error: 'role_required' });
    }

    const normalizedCountryCode = String(country_code).trim();
    const { data: countryRow, error: countryError } = await supabase
      .from('countries')
      .select('name_en')
      .eq('phone_code', normalizedCountryCode)
      .maybeSingle();

    if (countryError) {
      console.error('COUNTRY LOOKUP ERROR:', countryError);
      return res.status(500).json({ error: 'تعذر تحديد الدولة من رمز الدولة' });
    }

    if (!countryRow?.name_en) {
      return res.status(400).json({ error: 'رمز الدولة غير موجود في جدول الدول' });
    }

    // تشفير البيانات الحساسة قبل التخزين
    const encFullName = encryptObject(full_name);
    const encPhone = encryptObject(phone); // تشفير رقم الهاتف فقط
    const encIdLast6 = encryptObject(id_last6);
    const encAddress = encryptObject(address);

    const trialExpiresAt = new Date();
    trialExpiresAt.setDate(trialExpiresAt.getDate() + 30);

    const initialRole = normalizedRole === 'free_business' || normalizedRole === 'business' ? 'gold_business' : 'gold_user';

    // إعداد البيانات لإدراجها في جدول users
    const userPayload = {
      id,
      email: email || '',
      full_name: encFullName ? JSON.stringify(encFullName) : null,
      phone: encPhone ? JSON.stringify(encPhone) : null, // حفظ الرقم المشفر
      country_code: normalizedCountryCode, // حفظ رمز الدولة كنص عادي (غير مشفر عادة)
      countries: countryRow.name_en, // اسم الدولة من جدول countries.name_en
      id_last6: encIdLast6 ? JSON.stringify(encIdLast6) : null,
      language: String(language || 'EN').trim().toUpperCase(),
      role: initialRole,
      ...(normalizedRole.includes('business') ? { status: 'active' } : {}),
      expires_at: trialExpiresAt.toISOString(),
      trial_used: true
    };

    // إدراج البيانات في جدول users
    const { data: insertedUser, error: userError } = await supabase
      .from('users')
      .upsert(userPayload, { onConflict: 'id' })
      .select('fcm_token')
      .maybeSingle();

    if (userError) {
      console.error('USER ERROR:', userError);
      return res.status(400).json(userError);
    }

    const isPersonalAccount = ['free_user', 'customer', 'user'].includes(normalizedRole);
    if (isPersonalAccount) {
      const { error: welcomePointsError } = await supabase.rpc('increment_points', {
        p_user_id: id,
        p_amount: 1250,
      });
      if (welcomePointsError) {
        console.error('WELCOME POINTS ERROR:', welcomePointsError);
        return res.status(500).json({ error: 'تعذر إضافة نقاط الترحيب للحساب' });
      }
    }

    // إذا كان المستخدم تاجراً (business)، قم بتحديث جدول businesses أيضاً
    if (normalizedRole.includes('business')) {
      const businessPayload = {
        user_id: id,
        email: email || '',
        store_name: store_name || '',
        owner_name: encFullName ? JSON.stringify(encFullName) : null,
        phone: encPhone ? JSON.stringify(encPhone) : null, // حفظ الرقم المشفر
        country_code: country_code, // حفظ رمز الدولة
        address: encAddress ? JSON.stringify(encAddress) : null,
        id_last6: encIdLast6 ? JSON.stringify(encIdLast6) : null,
        business_type: business_type || '',
        status: 'pending',
        reason: null,
      };

      const { error: businessError } = await supabase
        .from('businesses')
        .upsert(businessPayload, { onConflict: 'user_id' });

      if (businessError) {
        console.error('BUSINESS ERROR:', businessError);
        // ملاحظة: قد ترغب في حذف سجل المستخدم هنا إذا فشل إنشاء سجل الأعمال للحفاظ على الاتساق
        return res.status(400).json(businessError);
      }
    }

    if (insertedUser && insertedUser.fcm_token) {
      try {
        const messaging = getMessaging();
        await messaging.send({
          token: insertedUser.fcm_token,
          notification: {
            title: '🎉 مرحباً بك في IMEI Safe',
            body: 'لقد حصلت على باقة Gold مجاناً لمدة 30 يوماً. استمتع بجميع المميزات الآن.',
          },
          data: {
            type: 'welcome_trial',
            plan: 'gold',
          },
        });

        await logAudit({
          userId: id,
          action: 'welcome_gold_notification_sent',
          resourceType: 'users',
          resourceId: id,
          details: {
            type: 'welcome_trial',
            plan: 'gold'
          },
          ip: req.ip,
          userAgent: req.headers['user-agent'] || null
        });
      } catch (notificationError) {
        console.warn('welcome_gold_notification_failed:', notificationError);
      }
    }

    return res.json({
      success: true
    });

  } catch (err) {
    console.error('REGISTER ERROR:', err);
    return res.status(500).json({
      error: err && err.message ? err.message : String(err)
    });
  }
});


// The old `POST /api/register-business` route was removed.
// Registration now uses the auth flow + DB trigger/webhook:
// - Frontend calls the Auth signup (or the server creates the Auth user without confirming email).
// - When `auth.users.email_confirmed_at` becomes non-null, a DB Trigger or
//   the `/api/supabase-auth-webhook` endpoint will insert encrypted rows
//   into `public.users` and `public.businesses`.
// This prevents saving application data before email confirmation.

// --- تهيئة Supabase ---
const SUPABASE_URL = process.env.SUPABASE_URL;
// Prefer the explicit service-role key if provided; fall back to legacy name
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const OWNERSHIP_CONFIRMATION_MONTHS = 3;
const OWNERSHIP_EXPIRY_MONTHS = 4;

const deleteUserRowsFallback = async (userId) => {
  const { data: ownedPhones, error: phonesLookupError } = await supabase
    .from('phones')
    .select('id')
    .eq('seller_id', userId);

  if (phonesLookupError && !['42P01', '42703', 'PGRST204'].includes(phonesLookupError.code)) {
    throw new Error(`phones lookup: ${phonesLookupError.message}`);
  }

  for (const phone of ownedPhones || []) {
    const { error: imageDeleteError } = await supabase.from('phone_images').delete().eq('phone_id', phone.id);
    if (imageDeleteError && !['42P01', '42703', 'PGRST204'].includes(imageDeleteError.code)) {
      throw new Error(`phone_images.phone_id: ${imageDeleteError.message}`);
    }
  }

  const targets = [
    ['seller_reviews', 'reviewer_id'],
    ['seller_reviews', 'seller_id'],
    ['phones', 'seller_id'],
    ['businesses', 'user_id'],
    ['registered_phones', 'user_id'],
    ['phone_reports', 'finder_user_id'],
    ['phone_reports', 'user_id'],
    ['transfer_records', 'user_id'],
    ['notifications', 'user_id'],
    ['user_rewards', 'user_id'],
    ['users_plans', 'user_id'],
    ['users_plans', 'id'],
    ['ads_payment', 'user_id'],
    ['publish_ad', 'user_id'],
    ['audit_logs', 'user_id'],
    ['profiles', 'id'],
    ['users', 'id']
  ];

  for (const [table, column] of targets) {
    const { error } = await supabase.from(table).delete().eq(column, userId);
    if (error && !['42P01', '42703', 'PGRST204'].includes(error.code)) {
      throw new Error(`${table}.${column}: ${error.message}`);
    }
  }
};

// Permanently delete the authenticated user's application data, then remove the Auth user.
app.delete('/api/account', verifyJwtToken, csrfProtection, async (req, res) => {
  const userId = req.user?.id;

  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { error: cleanupError } = await supabase.rpc('delete_user_account', {
      p_user_id: userId
    });

    if (cleanupError) {
      if (cleanupError.code === 'PGRST202') {
        console.warn('[account-delete] RPC is not deployed; using server cleanup fallback');
        await deleteUserRowsFallback(userId);
      } else {
        console.error('[account-delete] application data cleanup failed:', cleanupError);
        return res.status(500).json({ error: 'فشل حذف بيانات الحساب' });
      }
    }

    const { error: authDeleteError } = await supabase.auth.admin.deleteUser(userId);

    if (authDeleteError) {
      console.error('[account-delete] auth user deletion failed:', authDeleteError);
      return res.status(500).json({ error: 'فشل حذف حساب المصادقة' });
    }

    return res.json({ ok: true });
  } catch (error) {
    console.error('[account-delete] unexpected error:', error);
    return res.status(500).json({ error: 'حدث خطأ أثناء حذف الحساب' });
  }
});

const addCalendarMonths = (value, months) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const day = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() + months);
  const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(day, lastDay));
  return date;
};

const getActivePromoQuotaCycle = async (userId, planType, now = new Date()) => {
  if (!userId || !planType) return null;

  const { data: payment, error } = await supabase
    .from('ads_payment')
    .select('type, payment_date, promo_duration_months, expires_at')
    .eq('user_id', userId)
    .eq('type', planType)
    .eq('is_paid', true)
    .not('payment_date', 'is', null)
    .or('transaction.is.null,transaction.neq.package_publish')
    .order('payment_date', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return payment?.promo_duration_months ? getPromoQuotaCycle(payment, now) : null;
};

const refreshPromoQuotaCycle = async (userId, planType, email, now = new Date()) => {
  const cycle = await getActivePromoQuotaCycle(userId, planType, now);
  if (!cycle) return null;

  const { error } = await supabase.rpc('refresh_promo_quota_cycle', {
    p_user_id: userId,
    p_role: planType,
    p_email: email || null,
    p_cycle_start: cycle.startsAt,
  });
  if (error) throw error;

  return cycle;
};

const FREE_SEARCH_QUOTA_ROLES = new Set(['free_user', 'free_business', 'user', 'customer']);

const refreshFreeSearchQuota = async (userId, planType) => {
  const normalizedRole = String(planType || '').trim().toLowerCase();
  if (!userId || !FREE_SEARCH_QUOTA_ROLES.has(normalizedRole)) return;

  const { error } = await supabase.rpc('refresh_free_search_imei_quota', {
    p_user_id: userId,
    p_role: normalizedRole
  });
  if (error) throw error;
};

const getOwnershipSchedule = (phone) => {
  const baseDate = phone.last_confirmed_at || phone.registration_date;
  const confirmationDueAt = addCalendarMonths(baseDate, OWNERSHIP_CONFIRMATION_MONTHS);
  const ownershipExpiresAt = addCalendarMonths(baseDate, OWNERSHIP_EXPIRY_MONTHS);
  const now = Date.now();

  return {
    confirmationDueAt,
    ownershipExpiresAt,
    needsConfirmation: Boolean(confirmationDueAt && now >= confirmationDueAt.getTime()),
    expired: Boolean(ownershipExpiresAt && now >= ownershipExpiresAt.getTime())
  };
};

const expireUnconfirmedPhone = async (phone) => {
  const schedule = getOwnershipSchedule(phone);
  if (!schedule.expired || ['transferred', 'sold', 'rejected'].includes(String(phone.status || '').toLowerCase())) {
    return { phone, schedule };
  }

  const { data: updated, error } = await supabase
    .from('registered_phones')
    .update({ status: 'transferred' })
    .eq('id', phone.id)
    .eq('user_id', phone.user_id)
    .not('status', 'in', '(transferred,sold,rejected)')
    .select('id, status, last_confirmed_at, registration_date, user_id')
    .maybeSingle();

  if (error) throw error;
  if (updated) {
    const normalizedImei = normalizeDigitsOnly(decryptField(phone.imei) || phone.imei || '');
    const imeiHash = phone.imei_hash || getImeiHash(normalizedImei);

    if (imeiHash) {
      const { error: listingUpdateError } = await supabase
        .from('phones')
        .update({ status: 'deleted' })
        .eq('imei_hash', imeiHash)
        .eq('status', 'active');

      if (listingUpdateError) throw listingUpdateError;
    }

    if (normalizedImei) {
      const { data: legacyListings, error: legacyError } = await supabase
        .from('phones')
        .select('id, imei')
        .is('imei_hash', null)
        .eq('status', 'active');

      if (legacyError) throw legacyError;

      const legacyIds = (legacyListings || [])
        .filter((listing) => normalizeDigitsOnly(decryptField(listing.imei) || listing.imei || '') === normalizedImei)
        .map((listing) => listing.id);

      if (legacyIds.length > 0) {
        const { error: legacyUpdateError } = await supabase
          .from('phones')
          .update({ status: 'deleted' })
          .in('id', legacyIds)
          .eq('status', 'active');

        if (legacyUpdateError) throw legacyUpdateError;
      }
    }
  }
  return { phone: updated || { ...phone, status: 'transferred' }, schedule };
};
const logAudit = (config) => rawLogAudit({ supabase, ...config });
// Debug/logging helpers for Supabase usage
try {
  console.log('[supabase] SUPABASE_URL:', SUPABASE_URL ? SUPABASE_URL : 'MISSING');
  console.log('[supabase] SUPABASE_KEY present:', !!SUPABASE_KEY);

  if (supabase && typeof supabase.from === 'function') {
    const _origFrom = supabase.from.bind(supabase);
    supabase.from = function (table) {
      if (process.env.NODE_ENV !== 'production') console.log(`[supabase] .from('${table}') called`);
      return _origFrom(table);
    };
  }

  if (supabase && supabase.auth && typeof supabase.auth.getUser === 'function') {
    const _origGetUser = supabase.auth.getUser.bind(supabase.auth);
    supabase.auth.getUser = async function (token) {
      if (process.env.NODE_ENV !== 'production') console.log('[supabase.auth] getUser called, token length:', token ? String(token).length : 0);
      return _origGetUser(token);
    };
  }
} catch (e) {
  console.warn('[supabase] debug wrapper failed', e && e.message);
}

// Endpoint: /api/lost-phones
// يعيد قائمة الهواتف المفقودة مع فك تشفير حقل imei و phone_type فقط

// =================================================================
// 3. إعدادات Express و Middleware
// =================================================================
const publicPath = path.join(__dirname, '../public');
app.use(express.static(publicPath));

app.use((req, res, next) => {
  if (req.url.includes('//')) {
    req.url = req.url.replace(/\/+/g, '/');
  }
  next();
});

const allowedOrigins = [
  'http://localhost:8080',       // Your local dev server
  'http://127.0.0.1:8080',
  'http://localhost:8081',       // السماح للمنفذ 8081
  'http://localhost:8082',       // لوحة الإدارة المحلية
  'https://imeisafe.me',
  'https://app.imeisafe.me',
  'https://admin.imeisafe.me',
  'https://imei-admin-control.onrender.com',

  'capacitor://localhost',       // Default Capacitor origin for iOS/Android
  'https://localhost'            // Capacitor Android origin (as seen in your error log)
];

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'x-api-key']
};

app.use(cors(corsOptions));

// -----------------------------
// Rate limiter (simple in-memory)
// For production use a distributed store like Redis
// -----------------------------
const rateLimitStore = new Map();
const rateLimitMiddleware = ({ windowMs = 15 * 60 * 1000, max = 5 } = {}) => (req, res, next) => {
  try {
    const key = req.ip + '::' + req.path;
    const now = Date.now();
    const entry = rateLimitStore.get(key) || { count: 0, start: now };
    if (now - entry.start > windowMs) {
      // reset window
      entry.count = 0;
      entry.start = now;
    }
    entry.count += 1;
    rateLimitStore.set(key, entry);
    if (entry.count > max) {
      res.status(429).json({ error: 'محظور: تجاوزت الحد الأقصى للمحاولات' });
      return;
    }
    next();
  } catch (e) {
    next();
  }
};

// ✅ SECURITY: Global and endpoint-specific rate limiters
// Global limiter: prevents brute-force across the whole app (TIGHTENED: 100 from 200)
const globalLimiter = rateLimit({
  windowMs: SECURITY_CONFIG.RATE_LIMITS.GLOBAL.windowMs,
  max: SECURITY_CONFIG.RATE_LIMITS.GLOBAL.max, // تشديد من 200 إلى 100
  standardHeaders: true,
  legacyHeaders: false,
  trustProxy: 1, // Trust only one proxy (Render/Heroku)
  handler: (req, res) => res.status(429).json({ error: 'Too many requests, please try again later.' })
});

// ✅ SECURITY: Payment endpoints limiter (TIGHTENED)
const paymentLimiter = rateLimit({
  windowMs: SECURITY_CONFIG.RATE_LIMITS.PAYMENT.windowMs,
  max: SECURITY_CONFIG.RATE_LIMITS.PAYMENT.max, // تشديد من 10 إلى 5
  standardHeaders: true,
  legacyHeaders: false,
  trustProxy: 1, // Trust only one proxy (Render/Heroku)
  handler: (req, res) => res.status(429).json({ error: 'Too many payment attempts, please wait and try again.' })
});

const paymentSignatureLimiter = rateLimit({
  windowMs: SECURITY_CONFIG.RATE_LIMITS.PAYMENT.windowMs,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  trustProxy: 1,
  handler: (req, res) => res.status(429).json({ error: 'Too many signature requests, please wait and try again.' })
});

// Apply global limiter to all requests
app.use(globalLimiter);

// -----------------------------
// HMAC signing / verification for payment requests
// -----------------------------
const PAYMENT_SIGNING_KEY = process.env.PAYMENT_SIGNING_KEY || null;
if (!PAYMENT_SIGNING_KEY) {
  console.warn('PAYMENT_SIGNING_KEY not set; sign/verify endpoints will fail until configured');
}

// Payment security & timeout settings
const PAYMENT_SIGNATURE_MAX_AGE_MS = Number(process.env.PAYMENT_SIGNATURE_MAX_AGE_MS) || 5 * 60 * 1000; // default 5 minutes
const PAYMENT_OP_TIMEOUT_MS = Number(process.env.PAYMENT_OP_TIMEOUT_MS) || 20 * 1000; // default 20s per payment operation

const usedSignatures = new Map(); // signature -> expiryTimestamp

const cleanUsedSignatures = () => {
  const now = Date.now();
  for (const [sig, exp] of usedSignatures.entries()) {
    if (exp <= now) usedSignatures.delete(sig);
  }
};
setInterval(cleanUsedSignatures, 60 * 1000);

const generateSignatureHmac = ({ merchantOrderId, amount, timestamp }) => {
  if (!PAYMENT_SIGNING_KEY) throw new Error('PAYMENT_SIGNING_KEY not configured');
  const h = crypto.createHmac('sha256', PAYMENT_SIGNING_KEY);
  const payload = `${merchantOrderId}|${amount}|${timestamp}`;
  h.update(payload);
  return h.digest('hex');
};

const verifySignatureHmac = async ({ merchantOrderId, amount, timestamp, signature, maxAgeMs = PAYMENT_SIGNATURE_MAX_AGE_MS }) => {
  try {
    if (!signature || !timestamp) return false;
    if (!PAYMENT_SIGNING_KEY) return false;

    const tsNum = Number(timestamp);
    if (isNaN(tsNum)) return false;

    const now = Date.now();
    const FUTURE_SKEW_MS = 60 * 1000;
    if (tsNum - now > FUTURE_SKEW_MS) return false;

    const age = Math.abs(now - tsNum);
    if (age > maxAgeMs) return false;

    if (!/^[0-9a-fA-F]{64}$/.test(String(signature))) return false;

    const expected = generateSignatureHmac({ merchantOrderId, amount, timestamp: tsNum });
    const expectedBuf = Buffer.from(expected, 'hex');
    const sigBuf = Buffer.from(String(signature), 'hex');
    if (expectedBuf.length !== sigBuf.length) return false;
    if (!crypto.timingSafeEqual(expectedBuf, sigBuf)) return false;

    // check replay using Redis if available, otherwise fallback to in-memory map
    if (redisClient) {
      const exists = await redisClient.get(`usedsig:${signature}`);
      if (exists) return false;
      // store with TTL based on maxAgeMs
      await redisClient.set(`usedsig:${signature}`, '1', 'PX', maxAgeMs);
    } else {
      if (usedSignatures.has(signature)) return false;
      usedSignatures.set(signature, tsNum + maxAgeMs);
    }

    return true;
  } catch (e) {
    console.error('verifySignatureHmac error:', e);
    return false;
  }
};

const getPublishAdPaymentAmount = async (offerData) => {
  const type = String(offerData?.type || '').trim();
  const durationDays = Number(offerData?.duration_days ?? offerData?.duration);
  if (type !== 'publish' || !Number.isSafeInteger(durationDays) || durationDays <= 0) {
    throw new Error('بيانات مدة الإعلان غير صالحة');
  }

  const { data: priceRow, error } = await supabase
    .from('ads_price')
    .select('amount')
    .eq('type', type)
    .eq('duration_days', durationDays)
    .maybeSingle();
  if (error) throw error;

  const amount = Number(priceRow?.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('سعر مدة الإعلان غير متاح');
  }
  return amount;
};

const getPromoPricing = async (promoCode, offerId) => {
  const normalizedCode = String(promoCode || '').trim().toLocaleUpperCase();
  const normalizedOfferId = Number(offerId);
  if (!normalizedCode || normalizedCode.length > 64 || !Number.isSafeInteger(normalizedOfferId) || normalizedOfferId <= 0) {
    throw new Error('البروموكود أو العرض غير صالح');
  }

  const { data: activePromos, error: promoError } = await supabase
    .from('promo_code')
    .select('*')
    .eq('is_active', true)
    .limit(500);
  if (promoError) throw new Error('تعذر التحقق من البروموكود حالياً');

  const promo = (activePromos || []).find((row) => {
    const storedCode = row.promo_code ?? row.code ?? row.name ?? row.promo_name;
    return typeof storedCode === 'string' && storedCode.trim().toLocaleUpperCase() === normalizedCode;
  });
  if (!promo) throw new Error('البروموكود غير صالح أو غير مفعّل');

  const expiresAt = promo.expires_at || promo.expiry_at || promo.expiration_date || promo.expiry_date || promo.valid_until || null;
  const expirationTime = expiresAt ? new Date(expiresAt).getTime() : NaN;
  if (!Number.isFinite(expirationTime) || expirationTime <= Date.now()) throw new Error('انتهت صلاحية البروموكود');

  const discountPercent = Number(promo.discount_percentage ?? promo.discount_percent ?? promo.discount);
  const durationMonths = Number(promo.duration_months ?? promo.duration_month);
  if (!Number.isFinite(discountPercent) || discountPercent <= 0 || discountPercent > 100 || !Number.isSafeInteger(durationMonths) || durationMonths <= 0) {
    throw new Error('بيانات البروموكود غير مكتملة');
  }

  const { data: offer, error: offerError } = await supabase
    .from('ads_offar')
    .select('*')
    .eq('id', normalizedOfferId)
    .maybeSingle();
  if (offerError) throw new Error('تعذر قراءة بيانات العرض');
  if (!offer) throw new Error('العرض المحدد غير موجود');

  let monthlyPrice = Number(offer.amount ?? offer.price);
  let originalDurationDays = Number(offer.duration_days) || null;
  if (offer.type) {
    const { data: priceRow, error: priceError } = await supabase
      .from('ads_price')
      .select('amount, duration_days')
      .eq('type', offer.type)
      .maybeSingle();
    if (priceError) throw new Error('تعذر تحديد سعر العرض');
    if (priceRow?.amount) monthlyPrice = Number(priceRow.amount);
    if (priceRow?.duration_days) originalDurationDays = Number(priceRow.duration_days);
  }

  if (!Number.isFinite(monthlyPrice) || monthlyPrice <= 0) throw new Error('سعر العرض غير متاح');

  const originalAmount = Math.round(monthlyPrice * durationMonths * 100) / 100;
  const discountedAmount = Math.round(originalAmount * (1 - discountPercent / 100) * 100) / 100;
  return {
    promo,
    code: promo.promo_code ?? promo.code ?? promo.name ?? promo.promo_name,
    discountPercent,
    durationMonths,
    expiresAt: new Date(expirationTime).toISOString(),
    monthlyPrice,
    originalDurationDays,
    originalAmount,
    discountedAmount
  };
};

// Signing endpoint - server signs the payload and returns signature
app.post('/paymob/sign', paymentSignatureLimiter, rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 10 }), async (req, res) => {
  try {
    const { merchantOrderId, offerId, timestamp, promoCode, paymentType } = req.body || {};
    if (!merchantOrderId || !offerId || !timestamp) {
      return res.status(400).json({ error: 'merchantOrderId, offerId and timestamp are required' });
    }

    // Require authenticated user to request a signature
    const authHeader = req.headers['authorization'];
    if (!authHeader) return res.status(401).json({ error: 'Unauthorized: missing token' });
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Unauthorized: invalid token' });

    if (paymentType === 'publish_ad') {
      try {
        const expectedAmount = await getPublishAdPaymentAmount(req.body?.offerData);
        const signature = generateSignatureHmac({ merchantOrderId, amount: expectedAmount, timestamp });
        return res.json({ signature, expectedAmount });
      } catch (error) {
        console.error('Error computing publish ad signature amount:', error.message || error);
        return res.status(400).json({ error: error.message || 'تعذر التحقق من سعر الإعلان' });
      }
    }

    // Compute expected amount from provided offerData first, then fallback to offerId (ads_offar -> ads_price)
    let expectedAmount = null;
    try {
      const bodyOfferData = req.body?.offerData || null;
      // If client provided type/duration, prefer that for lookup (but normalize types)
      if (bodyOfferData && bodyOfferData.type) {
        const rawDuration = bodyOfferData.duration_days || bodyOfferData.duration || null;
        // Normalize and try both string and numeric forms to match DB column type
        const durationCandidates = [];
        if (rawDuration !== null && typeof rawDuration !== 'undefined') {
          durationCandidates.push(String(rawDuration));
          const asNumber = Number(rawDuration);
          if (!Number.isNaN(asNumber)) durationCandidates.push(asNumber);
        }

        // Debug (redacted minimal): type and duration candidate types
        try {
          console.log('/paymob/sign debug: offerId=', offerId, 'offerData_type=', bodyOfferData.type, 'durationCandidates=', durationCandidates);
        } catch (e) { }

        let found = false;
        for (const d of durationCandidates) {
          try {
            const { data: priceRow, error: priceErr } = await supabase
              .from('ads_price')
              .select('amount')
              .eq('type', bodyOfferData.type)
              .eq('duration_days', d)
              .limit(1)
              .single();
            if (!priceErr && priceRow && typeof priceRow.amount !== 'undefined') {
              expectedAmount = Number(priceRow.amount);
              found = true;
              break;
            }
          } catch (e) {
            // ignore and try next candidate
          }
        }

        // fallback to any price for the type if duration-specific lookup failed
        if (!found) {
          try {
            const { data: priceRow, error: priceErr } = await supabase
              .from('ads_price')
              .select('amount')
              .eq('type', bodyOfferData.type)
              .limit(1)
              .single();
            if (!priceErr && priceRow && typeof priceRow.amount !== 'undefined') expectedAmount = Number(priceRow.amount);
          } catch (e) { }
        }
      }

      // If still not found, fall back to lookup by offerId in ads_offar
      if (expectedAmount === null) {
        const { data: offerRow, error: offerErr } = await supabase
          .from('ads_offar')
          .select('price, type')
          .eq('id', offerId)
          .single();
        if (!offerErr && offerRow) {
          if (offerRow.price) expectedAmount = Number(offerRow.price);
          else if (offerRow.type) {
            const { data: priceRow, error: priceErr } = await supabase
              .from('ads_price')
              .select('amount')
              .eq('type', offerRow.type)
              .limit(1)
              .single();
            if (!priceErr && priceRow && typeof priceRow.amount !== 'undefined') expectedAmount = Number(priceRow.amount);
          }
        }
      }

      if (promoCode) {
        try {
          const promoPricing = await getPromoPricing(promoCode, offerId);
          expectedAmount = promoPricing.discountedAmount;
        } catch (promoError) {
          return res.status(400).json({ error: promoError.message || 'تعذر تطبيق البروموكود' });
        }
      }
    } catch (e) {
      console.error('Error computing expectedAmount in /paymob/sign:', e);
    }

    if (expectedAmount === null) {
      return res.status(400).json({ error: 'Unable to determine expected amount for offer' });
    }

    const sig = generateSignatureHmac({ merchantOrderId, amount: expectedAmount, timestamp });
    return res.json({ signature: sig, expectedAmount });
  } catch (e) {
    console.error('Error in /paymob/sign:', e);
    return res.status(500).json({ error: 'Server error' });
  }
});

// =================================================================
// 4. الدوال المساعدة (Helper Functions)
// =================================================================

// --- دوال الإشعارات (FCM) ---
async function sendFCMNotificationV1({ token, title, body, data, imageUrl }) {
  const client = await auth.getClient();
  const accessToken = await client.getAccessToken();
  // تأكد أن الرسالة تحتوي على notification ليظهر الإشعار في الخارج
  const message = {
    message: {
      token,
      notification: {
        title,
        body,
        ...(imageUrl ? { image: imageUrl } : {})
      }, // هذا المفتاح ضروري لظهور الإشعار في الخارج
      android: {
        priority: 'high'
      },
      apns: {
        headers: {
          'apns-priority': '10'
        }
      },
      data: data || {},
    },
  };
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(message),
  });
  if (!res.ok) {
    const error = await res.text();
    throw new Error(`FCM V1 Error: ${error}`);
  }
  return await res.json();
}
export { sendFCMNotificationV1 };
// --- دوال إخفاء البيانات (Data Masking Helpers) ---
const maskName = (name) => {
  if (!name) return '';
  const names = name.split(' ');
  return names.map(part => {
    if (part.length <= 1) return part;
    return part[0] + '*'.repeat(part.length - 1);
  }).join(' ');
};

const maskPhoneNumber = (phone) => {
  if (!phone) return '';
  return '*'.repeat(Math.max(0, phone.length - 2)) + phone.slice(-2);
};

const maskEmail = (email) => {
  if (!email) return '';
  const [name, domain] = email.split('@');
  if (!domain) return email;
  const maskedName = name.length > 2 ? name[0] + '*'.repeat(name.length - 2) + name.slice(-1) : name;
  return maskedName + '@' + domain;
};

const maskIdLast6 = (id) => {
  if (!id) return '';
  const cleanId = String(id).replace(/\D/g, '');
  // إذا كانت قصيرة جداً، أعدها كما هي
  if (cleanId.length <= 4) return cleanId;
  // اعرض نجوماً ثم آخر 4 أرقام (مقنع أكثر للـ id الأخيرة)
  const starsCount = Math.min(Math.max(0, cleanId.length - 4), 6);
  return '*'.repeat(starsCount) + cleanId.slice(-4);
};

// إخفاء رقم واتساب/هاتف: يُظهر أول 3 أرقام وآخر رقمين فقط
const maskWhatsAppNumber = (phone) => {
  if (!phone) return null;
  const s = String(phone).trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length <= 5) return s; // قصير جداً، أرجعه كما هو
  // احتفظ بـ + أو رمز الدولة في البداية إن وُجد
  const prefix = s.startsWith('+') ? '+' : '';
  const first3 = digits.slice(0, 3);
  const last2 = digits.slice(-2);
  const masked = '*'.repeat(Math.max(0, digits.length - 5));
  return `${prefix}${first3}${masked}${last2}`;
};
// Normalize IMEI/phone-like values: keep digits only for robust comparisons
const normalizeDigitsOnly = (s) => {
  if (s === null || s === undefined) return '';
  try {
    return String(s).replace(/\D/g, '');
  } catch (e) {
    return '';
  }
};

const getImeiHash = (imei) => {
  try {
    const normalized = normalizeDigitsOnly(imei);
    if (!normalized) return null;
    return crypto.createHash('sha256').update(String(normalized)).digest('hex');
  } catch (e) {
    console.error('getImeiHash error:', e);
    return null;
  }
};

const normalizeTextForCompare = (s) => {
  if (s === null || s === undefined) return '';
  try {
    return String(s)
      .replace(/&quot;/gi, '"')
      .replace(/&apos;/gi, "'")
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/^[\u0022\u201C\u201D\u00AB\u00BB'`\s]+|[\u0022\u201C\u201D\u00AB\u00BB'`\s]+$/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  } catch (e) {
    return '';
  }
};

// دالة مساعدة للبحث عن FCM token باستخدام IMEI
async function getFCMTokenByImei(imei) {
  const imeiHash = getImeiHash(imei);
  if (imeiHash) {
    const { data, error } = await supabase
      .from('phone_reports')
      .select('fcm_token')
      .eq('imei_hash', imeiHash)
      .maybeSingle();

    if (!error && data) {
      return data.fcm_token;
    }
  }

  // fallback for legacy rows without imei_hash
  const { data: reports, error } = await supabase
    .from('phone_reports')
    .select('imei, fcm_token');

  if (error || !reports) {
    console.error('Error fetching FCM token by IMEI:', error);
    return null;
  }

  const normalizedIncoming = normalizeDigitsOnly(imei);
  for (const r of reports) {
    let decrypted = null;
    try {
      decrypted = decryptField(r.imei);
    } catch (e) {
      // ignore
    }
    if (decrypted && normalizeDigitsOnly(decrypted) === normalizedIncoming) {
      return r.fcm_token;
    }
  }

  return null;
}

// Simple rate/limit check helper used by notification routes.
// Currently permissive (allows requests). Can be extended to enforce
// per-user limits using `users_plans`, `plans`, or RPCs like
// `increment_search_imei_usage` when needed.

registerNotificationRoutes({
  app,
  supabase,
  verifyJwtToken,
  sendError,
  sendFCMNotificationV1,
  getFCMTokenByImei,
  searchImeiLimiter,
  decryptField,
  normalizeDigitsOnly,
  logAudit,
  checkUserLimit
});

// --- دوال Paymob ---
const paymobRequest = async (url, body, method = "POST", timeoutMs = PAYMENT_OP_TIMEOUT_MS) => {
  try {
    // تجنّب طباعة الحقول الحساسة بالكامل
    const redact = (obj) => {
      if (!obj || typeof obj !== 'object') return obj;
      const copy = JSON.parse(JSON.stringify(obj));
      const sensitive = ['api_key', 'payment_token', 'token', 'card_number', 'cvv', 'password', 'authorization', 'identifier', 'wallet_number', 'phone', 'redirect_url', 'payment_url', 'iframe_url', 'order_url'];
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        for (const k of Object.keys(o)) {
          try {
            if (sensitive.includes(k)) o[k] = 'REDACTED';
            else if (typeof o[k] === 'object') walk(o[k]);
          } catch (e) { }
        }
      };
      walk(copy);
      return copy;
    };
    console.log(`Making ${method} request to Paymob API:`, url);
    console.log("Request body (redacted):", JSON.stringify(redact(body), null, 2));

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal
    }).finally(() => clearTimeout(timeoutId));

    console.log(`Response status: ${res.status}`);

    if (!res.ok) {
      let errorData;
      try {
        errorData = await res.json();
        console.log("Error response (redacted):", JSON.stringify(redact(errorData), null, 2));
      } catch (jsonError) {
        errorData = { message: res.statusText };
        console.log("Error parsing JSON, using status text:", res.statusText);
      }

      throw new Error(`Paymob API Error (${url}): ${errorData.message || res.statusText}`);
    }

    const data = await res.json();
    console.log("Success response (redacted):", JSON.stringify(redact(data), null, 2));
    return data;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      console.error(`Paymob request timed out: ${url}`);
      throw new Error('Paymob request timed out');
    }
    console.error(`Failed to make request to Paymob API (${url}):`, error.message || error);
    throw error;
  }
};

const getAuthToken = async () => {
  try {
    console.log("Requesting auth token from Paymob...");
    const authData = await paymobRequest("https://accept.paymob.com/api/auth/tokens", {
      api_key: PAYMOB_API_KEY
    });

    if (!authData || !authData.token) {
      console.error("Invalid auth response from Paymob:", JSON.stringify(authData, null, 2));
      throw new Error("فشل في الحصول على توكن المصادقة من Paymob - استجابة غير صالحة");
    }

    console.log("Successfully obtained auth token");
    return authData.token;
  } catch (error) {
    console.error("Error getting auth token:", error.message);
    throw new Error(`فشل في الحصول على توكن المصادقة من Paymob: ${error.message}`);
  }
};

const registerOrder = async (token, { amount, merchantOrderId }) => {
  try {
    console.log("Registering order with Paymob...");

    const amountCents = Math.round(Number(amount) * 100);
    if (isNaN(amountCents)) {
      throw new Error("المبلغ المرسل غير صالح");
    }

    const orderId = merchantOrderId || `ORD-${Date.now()}`;

    const orderData = await paymobRequest("https://accept.paymob.com/api/ecommerce/orders", {
      auth_token: token,
      delivery_needed: "false",
      amount_cents: amountCents,
      currency: "EGP",
      merchant_order_id: orderId,
      items: []
    });

    if (!orderData || !orderData.id) {
      console.error("Invalid order response from Paymob:", JSON.stringify(orderData, null, 2));
      throw new Error("فشل في إنشاء الطلب لدى Paymob - استجابة غير صالحة");
    }

    console.log(`Successfully registered order with ID: ${orderData.id}`);
    return orderData;
  } catch (error) {
    console.error("Error registering order:", error.message);
    throw new Error(`فشل في إنشاء الطلب لدى Paymob: ${error.message}`);
  }
};


// =================================================================
// 5. نقاط النهاية (API Endpoints)
// =================================================================

// --- نقاط نهاية الإشعارات ---
registerReportRoutes({
  app,
  supabase,
  verifyJwtToken,
  decryptField,
  encryptAES,
  hashPasswordForStorage,
  sendError,
  logAudit,
  sendFCMNotificationV1,
  resend,
  crypto
}, getTranslations);

// Translation loader for server-side notifications
const TRANSLATIONS_DIR = path.resolve(__dirname, '../src/translations');
const TRANSLATIONS_CACHE = new Map();

function safeParseTsDefaultExport(content) {
  // remove `export default` and trailing semicolon
  const m = content.match(/export\s+default\s+([\s\S]*);?\s*$/m);
  if (!m || !m[1]) return null;
  const objLiteral = m[1];
  try {
    // evaluate object literal in a safe VM context
    const script = new vm.Script('(' + objLiteral + ')');
    const result = script.runInNewContext({});
    return result;
  } catch (e) {
    console.error('Failed to parse translation TS file:', e);
    return null;
  }
}

function getTranslations(lang) {
  const code = String((lang || 'ar')).toLowerCase().slice(0, 2);
  const key = code;
  if (TRANSLATIONS_CACHE.has(key)) return TRANSLATIONS_CACHE.get(key);
  try {
    const filePath = path.join(TRANSLATIONS_DIR, `${key}.ts`);
    if (!fs.existsSync(filePath)) {
      // fallback to English then Arabic
      const fallback = fs.existsSync(path.join(TRANSLATIONS_DIR, 'en.ts')) ? 'en' : 'ar';
      const fbPath = path.join(TRANSLATIONS_DIR, `${fallback}.ts`);
      const content = fs.readFileSync(fbPath, 'utf8');
      const parsed = safeParseTsDefaultExport(content) || {};
      TRANSLATIONS_CACHE.set(key, parsed);
      return parsed;
    }
    const content = fs.readFileSync(filePath, 'utf8');
    const parsed = safeParseTsDefaultExport(content) || {};
    TRANSLATIONS_CACHE.set(key, parsed);
    return parsed;
  } catch (e) {
    console.error('getTranslations error:', e);
    return {};
  }
}

// Admin routes (general utilities that may decrypt provided payloads)
registerAdminRoutes({
  app,
  supabase,
  decryptField,
  verifyJwtToken,
  logAudit,
  csrfProtection,
  resend,
  sendFCMNotificationV1
});

// --- نقاط نهاية Paymob ---

// نقطة نهاية لحفظ بلاغ فقدان الهاتف مع تشفير البيانات
// متغيرات البيئة
const PAYMOB_API_KEY = process.env.PAYMOB_API_KEY;
const INTEGRATION_ID = process.env.PAYMOB_INTEGRATION_ID;
const WALLET_INTEGRATION_ID = process.env.PAYMOB_WALLET_INTEGRATION_ID;
const IFRAME_ID = process.env.PAYMOB_IFRAME_ID;
const HMAC_SECRET = process.env.PAYMOB_HMAC_SECRET;

// طباعة متغيرات Paymob للتحقق
console.log('Paymob variables check:');
console.log('PAYMOB_API_KEY:', PAYMOB_API_KEY ? 'Found' : 'Not found');
console.log('INTEGRATION_ID:', INTEGRATION_ID ? 'Found' : 'Not found');
console.log('IFRAME_ID:', IFRAME_ID ? 'Found' : 'Not found');
console.log('HMAC_SECRET:', HMAC_SECRET ? 'Found' : 'Not found');

// التحقق من متغيرات البيئة عند بدء التشغيل
if (!PAYMOB_API_KEY || !INTEGRATION_ID || !IFRAME_ID || !HMAC_SECRET) {
  console.error("❌ خطأ: متغيرات البيئة الخاصة بـ Paymob غير مكتملة. يرجى التحقق من ملف .env");
  process.exit(1); // إيقاف السيرفر إذا كانت المتغيرات ناقصة
}

// ✅ SECURITY: مقارنة آمنة زمنياً (constant-time) لقيم HMAC القادمة من Paymob
// بدلاً من مقارنة النصوص العادية (===) التي قد تسرب معلومات توقيت عن مدى
// تطابق البادئة، مما قد يسهل هجمات timing attack على توقيع الطلبات.
const timingSafeHexCompare = (a, b) => {
  try {
    const strA = String(a || '');
    const strB = String(b || '');
    if (!strA || !strB) return false;
    if (!/^[0-9a-fA-F]+$/.test(strA) || !/^[0-9a-fA-F]+$/.test(strB)) return false;
    const bufA = Buffer.from(strA, 'hex');
    const bufB = Buffer.from(strB, 'hex');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
};

// 🏠 الصفحة الرئيسية
app.get("/", (req, res) => {
  res.json({
    status: "✅ Paymob Server Running Successfully",
    message: "مرحباً! سيرفر Paymob يعمل بنجاح",
    server_info: {
      name: "Paymob Payment Server",
      version: "1.0.0",
      uptime: Math.floor(process.uptime()) + " seconds",
      node_version: process.version,
      platform: process.platform
    },
    endpoints: {
      health: "/health - فحص حالة السيرفر",
      create_payment: "POST /paymob/create-payment - إنشاء عملية دفع",
      create_invoice: "POST /paymob/create-invoice - إنشاء فاتورة",
      webhook: "POST /paymob/webhook - استقبال إشعارات الدفع", send_fcm: "POST /api/send-fcm-v1 - إرسال إشعار FCM",
      send_notification: "POST /api/send-notification - إرسال إشعار من هاتف لآخر",
      send_notification_by_imei: "POST /api/send-notification-by-imei - إرسال إشعار باستخدام IMEI",
      get_finder_phone: "POST /api/get-finder-phone - جلب رقم هاتف الواجد",
      update_fcm_token: "POST /api/update-fcm-token - تحديث توكن الإشعارات للمستخدم", update_finder_phone_by_imei: "POST /api/update-finder-phone-by-imei - تحديث رقم هاتف الواجد باستخدام IMEI"
    },
    environment_status: {
      api_key: !!PAYMOB_API_KEY ? "✅ متوفر" : "❌ مفقود",
      integration_id: !!INTEGRATION_ID ? "✅ متوفر" : "❌ مفقود",
      iframe_id: !!IFRAME_ID ? "✅ متوفر" : "❌ مفقود",
      hmac_secret: !!HMAC_SECRET ? "✅ متوفر" : "❌ مفقود (مهم لأمان الـ webhook)"
    },
    test_payment_example: {
      description: "مثال لإنشاء عملية دفع",
      url: req.protocol + '://' + req.get('host') + '/paymob/create-payment',
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: {
        amount: 100,
        email: "test@example.com",
        name: "أحمد محمد",
        phone: "01234567890",
        merchantOrderId: "TEST-001"
      }
    },
    test_invoice_example: {
      description: "مثال لإنشاء فاتورة",
      url: req.protocol + '://' + req.get('host') + '/paymob/create-invoice',
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: {
        amount: 4000,
        currency: "EGP",
        shippingData: {
          first_name: "Test",
          last_name: "Account",
          phone_number: "01010101010",
          email: "test@account.com"
        },
        items: [
          {
            name: "ASC1525",
            amount_cents: "4000",
            quantity: "1",
            description: "Smart Watch"
          }
        ]
      }
    },
    timestamp: new Date().toISOString()
  });
});

// 2. تسجيل الفاتورة
const registerInvoice = async (token, { amount, currency, shippingData, items }) => {
  try {
    console.log("Registering invoice with Paymob...");

    const amountCents = Math.round(Number(amount) * 100);
    if (isNaN(amountCents)) {
      throw new Error("المبلغ المرسل غير صالح");
    }

    const currencyCode = currency || "EGP";
    const defaultShippingData = {
      first_name: "Test",
      last_name: "Account",
      phone_number: "01010101010",
      email: "test@account.com"
    };

    const orderData = await paymobRequest("https://accept.paymob.com/api/ecommerce/orders", {
      auth_token: token,
      api_source: "INVOICE",
      amount_cents: amountCents,
      currency: currencyCode,
      shipping_data: shippingData || defaultShippingData,
      items: items || [],
      delivery_needed: "false"
    });

    if (!orderData || !orderData.id) {
      console.error("Invalid invoice response from Paymob:", JSON.stringify(orderData, null, 2));
      throw new Error("فشل في إنشاء الفاتورة لدى Paymob - استجابة غير صالحة");
    }

    console.log(`Successfully registered invoice with ID: ${orderData.id}`);
    return orderData;
  } catch (error) {
    console.error("Error registering invoice:", error.message);
    throw new Error(`فشل في إنشاء الفاتورة لدى Paymob: ${error.message}`);
  }
};

// 3. الحصول على مفتاح الدفع
const normalizeEgyptianWalletPhone = (value) => {
  const digits = String(value || '').replace(/\D/g, '');
  let localNumber = digits;

  if (digits.startsWith('0020')) {
    localNumber = `0${digits.slice(4)}`;
  } else if (digits.startsWith('20')) {
    localNumber = `0${digits.slice(2)}`;
  }

  if (!/^01[0125]\d{8}$/.test(localNumber)) {
    throw new Error('أدخل رقم محفظة مصري صحيح');
  }

  return localNumber;
};

const getPaymentKey = async (token, { amount, orderId, email, name, phone, redirect_url, failed_redirect_url, integrationId = INTEGRATION_ID }) => {
  const billingData = {
    apartment: "NA",
    email: email || "user@example.com",
    floor: "NA",
    first_name: name ? name.split(' ')[0] : "User",
    street: "NA",
    building: "NA",
    phone_number: phone || "01000000000",
    shipping_method: "NA",
    postal_code: "NA",
    city: "Cairo",
    country: "EG",
    last_name: name ? name.split(' ').slice(1).join(' ') || "NA" : "NA",
    state: "NA",
  };

  // محاولة الحصول على مفتاح الدفع مع تجنب الأخطاء الشائعة
  try {
    // استخدام تكامل مبسط بدون خصومات أو قسائم
    const paymentKeyData = await paymobRequest("https://accept.paymob.com/api/acceptance/payment_keys", {
      auth_token: token,
      amount_cents: Math.round(Number(amount) * 100),
      expiration: 3600,
      order_id: orderId,
      currency: "EGP",
      integration_id: Number(integrationId),
      billing_data: billingData,
      // إعدادات لتجنب الأخطاء
      // تعطيل الخصومات والقسائم
      discount: null,
      coupons: [],
      // إضافة روابط إعادة التوجيه بشكل صريح
      redirect_url: redirect_url,
      failed_redirect_url: failed_redirect_url
    });

    if (!paymentKeyData.token) throw new Error("فشل في الحصول على مفتاح الدفع من Paymob");
    return paymentKeyData.token;
  } catch (error) {
    console.error("Error getting payment key:", error.message);

    // إذا فشل الاول، حاول بدون خصومات أو قسائم
    try {
      const paymentKeyData = await paymobRequest("https://accept.paymob.com/api/acceptance/payment_keys", {
        auth_token: token,
        amount_cents: Math.round(Number(amount) * 100),
        expiration: 3600,
        order_id: orderId,
        currency: "EGP",
        integration_id: Number(integrationId),
        billing_data: billingData,
        // إضافة روابط إعادة التوجيه بشكل صريح
        "redirect_url": redirect_url,
        "failed_redirect_url": failed_redirect_url
      });

      if (!paymentKeyData.token) throw new Error("فشل في الحصول على مفتاح الدفع من Paymob");
      return paymentKeyData.token;
    } catch (secondError) {
      console.error("Second attempt to get payment key failed:", secondError.message);
      throw new Error(`فشل في الحصول على مفتاح الدفع من Paymob: ${secondError.message}`);
    }
  }
};

app.post("/paymob/create-payment", paymentLimiter, rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 10 }), async (req, res) => {
  // per-operation timeout guard
  let _timedOut = false;
  const _timeoutHandle = setTimeout(() => {
    _timedOut = true;
    if (!res.headersSent) return sendError(res, 504, 'انتهت مهلة عملية الدفع');
  }, PAYMENT_OP_TIMEOUT_MS);

  const safeStatusJson = (status, payload) => {
    if (_timedOut || res.headersSent) return;
    clearTimeout(_timeoutHandle);
    return res.status(status).json(payload);
  };
  const safeJson = (payload) => {
    if (_timedOut || res.headersSent) return;
    clearTimeout(_timeoutHandle);
    return res.json(payload);
  };

  try {
    console.log("Received create-payment request:", JSON.stringify({
      merchantOrderId: req.body?.merchantOrderId || null,
      adId: req.body?.adId || null,
      paymentMethod: req.body?.paymentMethod || 'card'
    }));

    // ⭐ تعديل: استقبال adId للتمييز بين الإنشاء والتحديث
    const {
      amount,
      email,
      name,
      phone,
      merchantOrderId,
      adData,
      redirect_url_success,
      redirect_url_failed,
      isSpecialAd,
      adId,
      signature,
      timestamp,
      paymentType,
      paymentMethod = 'card',
      walletPhone
    } = req.body;
    let normalizedWalletPhone = null;
    let selectedIntegrationId = INTEGRATION_ID;

    if (paymentMethod !== 'card' && paymentMethod !== 'wallet') {
      return safeStatusJson(400, { error: 'وسيلة الدفع غير مدعومة' });
    }

    if (paymentMethod === 'wallet') {
      const walletIntegrationId = Number(WALLET_INTEGRATION_ID);
      if (!Number.isSafeInteger(walletIntegrationId) || walletIntegrationId <= 0) {
        return safeStatusJson(503, { error: 'الدفع بالمحفظة غير مفعّل حاليًا' });
      }

      try {
        normalizedWalletPhone = normalizeEgyptianWalletPhone(walletPhone);
      } catch (phoneError) {
        return safeStatusJson(400, { error: phoneError.message });
      }

      selectedIntegrationId = walletIntegrationId;
    }

    // سيتم التحقق من التوقيع بعد تحديد المبلغ المتوقع من الخادم (أكثر أماناً)

    // التحقق من وجود البيانات المطلوبة
    if (!amount) {
      return res.status(400).json({ error: "المبلغ مطلوب" });
    }

    // ===== تحقق من المبلغ: لا تعتمد على مبلغ العميل دون تحقق من الخادم =====
    // حاول تحديد السعر المتوقع بناءً على بيانات الإعلان أو معرف الإعلان
    let expectedAmount = null;
    try {
      if (paymentType === 'publish_ad') {
        expectedAmount = await getPublishAdPaymentAmount(adData);
      } else {
      // إذا كان هناك adId، حاول جلب الإعلان الموجود
      if (adId) {
        const { data: existingAd, error: fetchError } = await supabase
          .from('ads_payment')
          .select('id, type, duration_days, amount')
          .eq('id', adId)
          .single();
        if (!fetchError && existingAd) {
          // إذا كان السجل يحتوي على amount مخزّن فاعتمده
          if (existingAd.amount) expectedAmount = Number(existingAd.amount);
          // وإلا حاول جلب السعر من جدول ads_price باستخدام النوع والمدد
          if (!expectedAmount && existingAd.type && existingAd.duration_days) {
            const { data: priceRows } = await supabase
              .from('ads_price')
              .select('amount')
              .eq('type', existingAd.type)
              .eq('duration_days', existingAd.duration_days)
              .limit(1)
              .single();
            if (priceRows && priceRows.amount) expectedAmount = Number(priceRows.amount);
          }
        }
      }

      // إذا لم نحصل على سعر بعد، وحُدِثت بيانات الإعلان في الطلب، استخدمها
      if (!expectedAmount && adData && adData.type) {
        const durationDays = adData.duration_days || adData.duration || null;
        if (durationDays) {
          const { data: priceRows } = await supabase
            .from('ads_price')
            .select('amount')
            .eq('type', adData.type)
            .eq('duration_days', durationDays)
            .limit(1)
            .single();
          if (priceRows && priceRows.amount) expectedAmount = Number(priceRows.amount);
        }
        // كملطفة: إذا كان adData يحتوي على amount الموثوق به من النظام الخلفي، استخدمه
        if (!expectedAmount && typeof adData.amount !== 'undefined') expectedAmount = Number(adData.amount);
      }
      }

      // أخيرًا، إذا لم نستطع تحديد سعر متوقع، نفّذ فشل صريح
      if (expectedAmount === null) {
        console.warn('Unable to determine expected amount for payment verification', { adId, adData });
        return safeStatusJson(400, { error: 'تعذر التحقق من قيمة الدفع' });
      }

      // الآن نتحقق من التوقيع مقابل المبلغ المتوقع (أكثر صرامة)
      if (!(await verifySignatureHmac({ merchantOrderId, amount: expectedAmount, timestamp, signature }))) {
        console.warn('Rejected create-payment due to invalid/missing signature (post-amount)', { merchantOrderId, expectedAmount });
        return safeStatusJson(401, { error: 'Invalid or missing signature' });
      }

      // قارن السعر المتوقع بالمبلغ المرسل (تحقق صارم)
      const numericAmount = Number(amount);
      if (isNaN(numericAmount) || numericAmount !== expectedAmount) {
        console.warn('Payment amount mismatch', { expectedAmount, provided: amount, adId });
        return safeStatusJson(400, { error: 'قيمة الدفع غير مطابقة للسعر المتوقع' });
      }

    } catch (verifyErr) {
      console.error('Error during amount verification:', verifyErr);
      return safeStatusJson(500, { error: 'خطأ في التحقق من المبلغ' });
    }

    // 1. الحصول على توكن المصادقة
    console.log("Step 1: Getting auth token...");
    const token = await getAuthToken();

    // 2. تسجيل الطلب
    console.log("Step 2: Registering order...");
    const orderData = await registerOrder(token, { amount, merchantOrderId });

    // 3. الحصول على مفتاح الدفع
    console.log("Step 3: Getting payment key...");
    const paymentKey = await getPaymentKey(token, {
      amount,
      orderId: orderData.id,
      email,
      name,
      phone,
      redirect_url: redirect_url_success,
      failed_redirect_url: redirect_url_failed,
      integrationId: selectedIntegrationId
    });

    // 4. بناء رابط الدفع
    console.log("Step 4: Building iframe URL...");
    const iframe_url = paymentMethod === 'card'
      ? `https://accept.paymob.com/api/acceptance/iframes/${IFRAME_ID}?payment_token=${paymentKey}`
      : null;

    // تشفير الحقول الحساسة قبل الحفظ في ads_payment
    const adDataToStore = adData ? { ...adData } : null;
    if (adDataToStore) {
      if (Object.prototype.hasOwnProperty.call(adDataToStore, 'phone')) {
        adDataToStore.phone = encryptFieldForStorage(adDataToStore.phone);
      }
    }

    // 5. حفظ بيانات الإعلان في قاعدة البيانات
    let newAdId = null;
    if (adId) { // حالة تحديث إعلان موجود
      console.log(`Step 5: Updating existing ad with ID: ${adId}`);
      const tableName = isSpecialAd ? 'ads_payment' : 'ads_payment';
      // adData هنا يحتوي فقط على الحقول المراد تحديثها
      const { error: updateError } = await supabase
        .from(tableName)
        .update({ ...adDataToStore, paymob_order_id: orderData.id, payment_method: paymentMethod }) // ربط طلب الدفع الجديد
        .eq('id', adId);

      if (updateError) {
        console.error(`خطأ في تحديث الإعلان في جدول ${tableName}:`, updateError);
        throw updateError;
      }
      console.log(`تم تحديث الإعلان بنجاح.`);
    } else if (adData) { // حالة إنشاء إعلان جديد
      console.log("Step 5: Saving new ad data to database...");
      const tableName = isSpecialAd ? 'ads_payment' : 'ads_payment';
      const adInsertData = {
        ...adDataToStore,
        paymob_order_id: orderData.id, // ربط الإعلان بطلب الدفع
        payment_method: paymentMethod,
        payment_status: 'pending', // ⭐ تغيير: حالة الدفع المبدئية
        is_paid: false,
        status: 'pending',
        transaction: 'publish'
      };

      try {
        const { data: insertedAd, error: adError } = await supabase
          .from('ads_payment')
          .insert([adInsertData])
          .select('id, status')
          .single();

        if (adError) {
          console.error(`خطأ في حفظ الإعلان المبدئي في جدول ${tableName}:`, adError);
          throw adError;
        }
        newAdId = insertedAd.id;
        console.log(`تم حفظ الإعلان المبدئي بنجاح في جدول ${tableName} with ID: ${newAdId}`);
      } catch (insertError) {
        console.error(`خطأ في حفظ الإعلان المبدئي في جدول ${tableName}:`, insertError);
        throw insertError;
      }
    }

    let payment_url = null;
    if (paymentMethod === 'wallet') {
      const walletPayment = await paymobRequest('https://accept.paymob.com/api/acceptance/payments/pay', {
        source: {
          identifier: normalizedWalletPhone,
          subtype: 'WALLET'
        },
        payment_token: paymentKey
      });
      payment_url = walletPayment?.redirect_url || null;
      if (!payment_url) {
        throw new Error('لم يُرجع Paymob رابط تأكيد دفع المحفظة');
      }
    }

    // 6. إرسال الرد للواجهة الأمامية
    const response = {
      ok: true,
      iframe_url,
      payment_url,
      order_id: orderData.id,
      merchant_order_id: merchantOrderId || null,
      // ⭐ إرجاع adId سواء كان جديداً أو محدثاً
      adId: newAdId || adId || null
    };

    // لا نُرجع payment_token للعميل لتقليل سطح التسريب
    console.log("Sending response:", JSON.stringify({
      ok: response.ok,
      order_id: response.order_id,
      merchant_order_id: response.merchant_order_id,
      offerId: response.offerId,
      payment_id: response.payment_id,
      has_iframe_url: Boolean(response.iframe_url),
      has_payment_url: Boolean(response.payment_url)
    }, null, 2));
    return safeJson(response);
  } catch (e) {
    console.error("Error in create-payment:", e);
    if (_timedOut) return;
    return sendError(res, 500, 'حدث خطأ في الخادم', e);
  }
});

// Endpoint: Publish ad using user's bonus balance (server-side enforced)
app.post('/paymob/publish-from-bonus', paymentLimiter, rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 6 }), async (req, res) => {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader) return res.status(401).json({ error: 'Unauthorized: missing token' });
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Unauthorized: invalid token' });

    const userId = user.id;
    const { adData } = req.body || {};
    if (!adData) return res.status(400).json({ error: 'adData is required' });

    // Compute expected amount from ads_price (ignore any client-sent amount)
    let expectedAmount = null;
    try {
      const durationVal = adData.duration_days || adData.duration || null;
      const typeVal = adData.type || 'publish';
      if (durationVal !== null && typeof durationVal !== 'undefined') {
        const { data: priceRow, error: priceErr } = await supabase
          .from('ads_price')
          .select('amount')
          .eq('type', typeVal)
          .eq('duration_days', durationVal)
          .limit(1)
          .single();
        if (!priceErr && priceRow && typeof priceRow.amount !== 'undefined') expectedAmount = Number(priceRow.amount);
      }
      // fallback: if adData.amount provided and DB lookup failed, still refuse — require DB price
    } catch (e) {
      console.error('Error computing expectedAmount for bonus publish:', e);
    }

    if (expectedAmount === null) {
      return res.status(400).json({ error: 'Unable to determine expected amount for this ad' });
    }

    // Fetch user's latest paid bonus record
    const { data: lastBonus, error: bonusError } = await supabase
      .from('ads_payment')
      .select('id, bonus_offer, payment_status, is_paid')
      .eq('user_id', userId)
      .eq('transaction', 'bonus_add')
      .eq('is_paid', true)
      .order('payment_date', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (bonusError) {
      console.error('Error fetching last bonus for user:', bonusError);
      return res.status(500).json({ error: 'Server error' });
    }

    if (!lastBonus || typeof lastBonus.bonus_offer !== 'number' || lastBonus.bonus_offer <= 0) {
      return res.status(400).json({ error: 'No valid bonus balance available' });
    }

    if (lastBonus.bonus_offer < expectedAmount) {
      return res.status(400).json({ error: 'Insufficient bonus balance' });
    }

    // Perform deduction and insert ad record. Use optimistic update: ensure row id matches and update succeeds.
    const newBonusValue = Number(lastBonus.bonus_offer) - Number(expectedAmount);
    try {
      const { error: updateErr } = await supabase
        .from('ads_payment')
        .update({ bonus_offer: newBonusValue, payment_date: new Date().toISOString(), is_paid: true, payment_status: 'paid', transaction: 'bonus_add' })
        .eq('id', lastBonus.id);
      if (updateErr) {
        console.error('Failed to update bonus row:', updateErr);
        return res.status(500).json({ error: 'Could not deduct bonus' });
      }
    } catch (e) {
      console.error('Exception updating bonus row:', e);
      return res.status(500).json({ error: 'Server error' });
    }

    // تشفير الحقول الحساسة قبل حفظ الإعلان في ads_payment
    const adDataToStore = { ...adData };
    if (Object.prototype.hasOwnProperty.call(adDataToStore, 'phone')) {
      adDataToStore.phone = encryptFieldForStorage(adDataToStore.phone);
    }

    // Insert ad as paid using bonus
    try {
      const adInsert = {
        ...adDataToStore,
        user_id: userId,
        is_paid: true,
        payment_status: 'paid',
        transaction: 'ad_payment',
        amount: expectedAmount,
        upload_date: new Date().toISOString(),
        expires_at: (() => { const d = new Date(); d.setDate(d.getDate() + (adData.duration_days || 0)); return d.toISOString(); })(),
      };
      const { data: insertedAd, error: insertAdError } = await supabase
        .from('ads_payment')
        .insert([adInsert])
        .select('id')
        .single();
      if (insertAdError) {
        console.error('Error inserting ad using bonus:', insertAdError);
        // attempt to revert bonus update? Log and return error
        return res.status(500).json({ error: 'Failed to create ad' });
      }

      console.log(`Ad published using bonus for user ${userId}, ad id: ${insertedAd.id}`);
      // ⭐ لا يتم الإدراج يدوياً في publish_ad - المشغل (trigger_copy_ad) سيتكفل بذلك تلقائياً عند تفعيل is_active
      return res.json({ ok: true, adId: insertedAd.id, deducted: expectedAmount, remainingBonus: newBonusValue });
    } catch (e) {
      console.error('Exception inserting ad using bonus:', e);
      return res.status(500).json({ error: 'Server error' });
    }
  } catch (e) {
    console.error('Error in /paymob/publish-from-bonus:', e);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Endpoint: Publish ad for package users (gold/silver) — server verifies package and inserts ad without opening payment gateway
app.post('/api/ads/package-publish', verifyJwtToken, paymentLimiter, rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 6 }), async (req, res) => {
  try {

    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { adData, packageType, merchantOrderId } = req.body || {};
    if (!adData || !packageType) return res.status(400).json({ error: 'adData and packageType are required' });

    const requestedPackage = String(packageType || '').toLowerCase().trim().replace(/[\s\-]+/g, '_');
    if (!requestedPackage.includes('gold') && !requestedPackage.includes('silver')) {
      return res.status(400).json({ error: 'Invalid packageType' });
    }

    const { data: packageUser, error: packageUserError } = await supabase
      .from('users')
      .select('role, expires_at')
      .eq('id', userId)
      .maybeSingle();
    if (packageUserError || !packageUser) {
      console.error('package-publish: failed to load user package', packageUserError);
      return res.status(500).json({ error: 'تعذر التحقق من الباقة الحالية' });
    }

    const normalizedPackage = String(packageUser.role || '').toLowerCase().trim().replace(/[\s\-]+/g, '_');
    if (normalizedPackage !== requestedPackage || (!normalizedPackage.includes('gold') && !normalizedPackage.includes('silver'))) {
      return res.status(403).json({ error: 'لا توجد باقة فعالة مطابقة لهذا الطلب' });
    }
    if (packageUser.expires_at) {
      const expiryTime = Date.parse(packageUser.expires_at);
      if (!Number.isFinite(expiryTime) || expiryTime <= Date.now()) {
        return res.status(403).json({ error: 'انتهت صلاحية الباقة' });
      }
    }

    // 1) جلب الحد الأقصى من جدول plans بناءً على type المستخدم وعمود Publish_Ad فقط
    const { data: planRow, error: planError } = await supabase
      .from('plans')
      .select('type, Publish_Ad')
      .eq('type', normalizedPackage)
      .maybeSingle();
    if (planError) throw planError;

    const maxAdsAllowed = planRow?.Publish_Ad == null ? Number.NaN : Number(planRow.Publish_Ad);
    if (!planRow || !Number.isFinite(maxAdsAllowed) || maxAdsAllowed < 0) {
      return res.status(500).json({ error: 'تعذر تحديد الحد الأقصى للإعلانات المسموح بها للباقة' });
    }

    // 2) Use the current promo month as the shop-ad quota window when applicable.
    const now = new Date();
    const promoCycle = await refreshPromoQuotaCycle(userId, normalizedPackage, req.user?.email, now);
    let packageStartDate = promoCycle?.startsAt || null;
    const packageEndDate = promoCycle?.endsAt || packageUser.expires_at || null;

    if (!packageStartDate) {
      const { data: latestPaid, error: latestPaidError } = await supabase
        .from('ads_payment')
        .select('payment_date')
        .eq('user_id', userId)
        .eq('is_paid', true)
        .eq('type', normalizedPackage)
        .not('payment_date', 'is', null)
        .or('transaction.is.null,transaction.neq.package_publish')
        .order('payment_date', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestPaidError) throw latestPaidError;
      packageStartDate = latestPaid?.payment_date || null;
    }

    if (!packageStartDate && packageUser.expires_at && Number.isFinite(maxAdsAllowed)) {
      let planDuration = 30;
      const { data: planDurationRow, error: durationError } = await supabase
        .from('plans')
        .select('duration_days')
        .eq('type', normalizedPackage)
        .maybeSingle();
      if (durationError) throw durationError;
      if (planDurationRow?.duration_days) planDuration = Number(planDurationRow.duration_days);

      const expiresAt = new Date(packageUser.expires_at);
      const start = new Date(expiresAt);
      start.setDate(start.getDate() - planDuration);
      packageStartDate = start.toISOString();
    }

    if (!packageStartDate) {
      return res.status(400).json({ error: 'تعذر تحديد تاريخ بداية الباقة' });
    }

    // 3) عدّ الإعلانات الحالية (pending + approved) للمستخدم منذ بداية الباقة
    let adsQuery = supabase
      .from('ads_payment')
      .select('id, status, upload_date')
      .eq('user_id', userId)
      .eq('transaction', 'package_publish')
      .gte('upload_date', packageStartDate);
    if (packageEndDate) adsQuery = adsQuery.lt('upload_date', packageEndDate);

    const { data: adsList, error: countErr } = await adsQuery;
    if (countErr) throw countErr;
    const currentAdsCount = Array.isArray(adsList)
      ? adsList.filter(ad => ad.status === 'pending' || ad.status === 'approved').length
      : 0;
    console.log(`[PACKAGE-PUBLISH] userId=${userId} | currentAdsCount=${currentAdsCount} | maxAdsAllowed=${maxAdsAllowed} | packageStartDate=${packageStartDate}`);

    if (currentAdsCount >= maxAdsAllowed) {
      console.log(`[PACKAGE-PUBLISH] منع النشر: المستخدم وصل للحد الأقصى (${currentAdsCount}/${maxAdsAllowed})`);
      return res.status(403).json({ error: 'لقد وصلت للحد الأقصى للإعلانات المسموح بها في باقتك. لا يمكنك نشر إعلان جديد حتى انتهاء أو حذف إعلان سابق.' });
    }

    // ...باقي الكود كما هو (إدراج الإعلان)

    // Encrypt sensitive fields before storing
    const adDataToStore = { ...adData };
    if (Object.prototype.hasOwnProperty.call(adDataToStore, 'Actual_payment_date')) {
      delete adDataToStore.Actual_payment_date;
    }
    if (Object.prototype.hasOwnProperty.call(adDataToStore, 'phone')) {
      adDataToStore.phone = encryptFieldForStorage(adDataToStore.phone);
    }

    // Ensure package type stored uses server-normalized value
    const serverType = normalizedPackage;

    // حذف الحقول التي قد تسبب مشاكل مع المشغلات (triggers) في قاعدة البيانات
    // is_active يُفعّل trigger_copy_ad الذي يفشل بسبب عدم توافق أنواع الأعمدة (text vs uuid)
    const insertObj = {
      ...adDataToStore,
      user_id: userId,
      amount: 0,
      type: serverType,
      payment_status: 'package',
      is_paid: true,
      is_active: false,
      transaction: 'package_publish',
      merchant_order_id: merchantOrderId || null,
      upload_date: new Date().toISOString(),
      expires_at: (() => { const d = new Date(); d.setDate(d.getDate() + (adData.duration_days || 0)); return d.toISOString(); })(),
    };

    try {
      console.log('package-publish: inserting ads_payment payload', JSON.stringify(insertObj, null, 2));
      const { data: inserted, error: insertErr } = await supabase.from('ads_payment').insert([insertObj]).select('id').single();
      if (insertErr) {
        console.error('package-publish: failed to insert ads_payment', insertErr);
        try {
          if (insertErr.details) console.error('insertErr.details:', insertErr.details);
          if (insertErr.hint) console.error('insertErr.hint:', insertErr.hint);
        } catch (diag) { /* ignore */ }
        return res.status(500).json({ error: 'Failed to create ad record' });
      }

      // تحديث عداد الاستخدام فقط إذا كان usersPlansRow معرفًا
      if (typeof usersPlansRow !== 'undefined' && usersPlansRow && usersPlansRow.id) {
        try {
          const updates = {};
          if (Object.prototype.hasOwnProperty.call(usersPlansRow, 'used_publish_ad')) updates.used_publish_ad = Number(usersPlansRow.used_publish_ad || 0) + 1;
          else if (Object.prototype.hasOwnProperty.call(usersPlansRow, 'used_publish_ads')) updates.used_publish_ads = Number(usersPlansRow.used_publish_ads || 0) + 1;
          else if (Object.prototype.hasOwnProperty.call(usersPlansRow, 'used_ads')) updates.used_ads = Number(usersPlansRow.used_ads || 0) + 1;

          if (Object.keys(updates).length > 0) {
            await supabase.from('users_plans').update(updates).eq('id', usersPlansRow.id);
          }
        } catch (updErr) {
          console.warn('package-publish: failed to update users_plans usage counter', updErr);
        }
      }

      return res.json({
        ok: true,
        adId: inserted.id,
        currentAdsCount: currentAdsCount + 1,
        remainingAds: maxAdsAllowed - (currentAdsCount + 1),
        maxAdsAllowed
      });
    } catch (e) {
      console.error('package-publish: unexpected error', e);
      return res.status(500).json({ error: 'Server error' });
    }
  } catch (e) {
    console.error('Error in /api/ads/package-publish:', e);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/ads/my-pending-package', verifyJwtToken, async (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const { data, error } = await supabase
      .from('ads_payment')
      .select('id, image_url, store_name, upload_date, expires_at, type, payment_status, status')
      .eq('user_id', userId)
      .eq('transaction', 'package_publish')
      .eq('status', 'pending')
      .order('upload_date', { ascending: false });

    if (error) {
      console.error('my-pending-package: failed to load ads', error);
      return res.status(500).json({ error: 'Failed to load pending ads' });
    }

    return res.json({ ok: true, ads: data || [] });
  } catch (error) {
    console.error('my-pending-package: unexpected error', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/ads/my-pending-package/:id', verifyJwtToken, csrfProtection, async (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const { data, error } = await supabase
      .from('ads_payment')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .eq('transaction', 'package_publish')
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();

    if (error) {
      console.error('my-pending-package: failed to delete ad', error);
      return res.status(500).json({ error: 'Failed to delete pending ad' });
    }
    if (!data) return res.status(404).json({ error: 'Pending ad not found' });

    return res.json({ ok: true, adId: data.id });
  } catch (error) {
    console.error('my-pending-package: unexpected delete error', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/promo-codes/validate', verifyJwtToken, paymentLimiter, rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 8 }), async (req, res) => {
  try {
    const enteredCode = String(req.body?.code || '').trim();
    const offerId = Number(req.body?.offerId);
    if (!enteredCode || enteredCode.length > 64 || !Number.isSafeInteger(offerId) || offerId <= 0) {
      return res.status(400).json({ ok: false, error: 'أدخل بروموكود صالحاً' });
    }

    const { data: activePromos, error } = await supabase
      .from('promo_code')
      .select('*')
      .eq('is_active', true)
      .limit(500);

    if (error) {
      console.error('promo-code validation query failed:', error);
      return res.status(500).json({ ok: false, error: 'تعذر التحقق من البروموكود حالياً' });
    }

    const normalizedCode = enteredCode.toLocaleUpperCase();
    const promo = (activePromos || []).find((row) => {
      const storedCode = row.promo_code ?? row.code ?? row.name ?? row.promo_name;
      return typeof storedCode === 'string' && storedCode.trim().toLocaleUpperCase() === normalizedCode;
    });

    if (!promo) {
      return res.status(400).json({ ok: false, error: 'البروموكود غير صالح أو غير مفعّل' });
    }

    const expiresAt = promo.expires_at || promo.expiry_at || promo.expiration_date || promo.expiry_date || promo.valid_until || null;
    const expirationTime = expiresAt ? new Date(expiresAt).getTime() : NaN;
    if (!Number.isFinite(expirationTime) || expirationTime <= Date.now()) {
      return res.status(400).json({ ok: false, error: 'انتهت صلاحية البروموكود' });
    }

    const discountPercent = Number(promo.discount_percentage ?? promo.discount_percent ?? promo.discount);
    const durationMonths = Number(promo.duration_months ?? promo.duration_month);
    if (!Number.isFinite(discountPercent) || discountPercent <= 0 || discountPercent > 100 || !Number.isSafeInteger(durationMonths) || durationMonths <= 0) {
      console.error('promo-code row has invalid discount metadata');
      return res.status(500).json({ ok: false, error: 'بيانات البروموكود غير مكتملة' });
    }

    const { data: offer, error: offerError } = await supabase
      .from('ads_offar')
      .select('*')
      .eq('id', offerId)
      .maybeSingle();

    if (offerError) {
      console.error('promo-code offer lookup failed:', offerError);
      return res.status(500).json({ ok: false, error: 'تعذر قراءة بيانات العرض' });
    }

    if (!offer) {
      return res.status(404).json({ ok: false, error: 'العرض المحدد غير موجود' });
    }

    let monthlyPrice = Number(offer.amount ?? offer.price);
    let originalDurationDays = Number(offer.duration_days) || null;
    if (offer.type) {
      let priceQuery = supabase
        .from('ads_price')
        .select('amount, duration_days')
        .eq('type', offer.type);

      const { data: priceRow, error: priceError } = await priceQuery.maybeSingle();
      if (priceError) {
        console.error('promo-code price lookup failed:', priceError);
        return res.status(500).json({ ok: false, error: 'تعذر تحديد سعر العرض' });
      }
      if (priceRow?.amount) monthlyPrice = Number(priceRow.amount);
      if (priceRow?.duration_days) originalDurationDays = Number(priceRow.duration_days);
    }

    if (!Number.isFinite(monthlyPrice) || monthlyPrice <= 0) {
      return res.status(400).json({ ok: false, error: 'سعر العرض غير متاح' });
    }

    const originalPrice = Math.round(monthlyPrice * durationMonths * 100) / 100;
    const discountedPrice = Math.round(originalPrice * (1 - discountPercent / 100) * 100) / 100;

    return res.json({
      ok: true,
      promo: {
        code: promo.promo_code ?? promo.code ?? promo.name ?? promo.promo_name,
        discount_percentage: discountPercent,
        duration_months: durationMonths,
        expires_at: new Date(expirationTime).toISOString(),
        original_price: originalPrice,
        discounted_price: discountedPrice,
        original_duration_days: originalDurationDays,
        currency: 'EGP'
      }
    });
  } catch (error) {
    console.error('promo-code validation failed:', error);
    return res.status(500).json({ ok: false, error: 'تعذر التحقق من البروموكود حالياً' });
  }
});

// Endpoint لحساب عدد الإعلانات المتبقية من باقة المستخدم
app.get('/api/ads/my-promo-subscription', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const now = new Date();
    const planType = String(req.user?.role || '').toLowerCase().trim().replace(/[\s\-]+/g, '_');
    if (!planType.includes('gold') && !planType.includes('silver')) {
      return res.json({
        isPromoSubscription: false,
        planType: null,
        durationMonths: null,
        expiresAt: null,
        monthlyQuotaRenewsAt: null,
      });
    }

    const { data: payment, error } = await supabase
      .from('ads_payment')
      .select('type, promo_duration_months, expires_at, payment_date')
      .eq('user_id', userId)
      .eq('type', planType)
      .eq('is_paid', true)
      .not('payment_date', 'is', null)
      .or('transaction.is.null,transaction.neq.package_publish')
      .order('payment_date', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw error;
    const promoCycle = payment?.promo_duration_months
      ? getPromoQuotaCycle(payment, now)
      : null;
    return res.json({
      isPromoSubscription: Boolean(promoCycle),
      planType: promoCycle ? payment.type : null,
      durationMonths: promoCycle ? payment.promo_duration_months : null,
      expiresAt: promoCycle ? payment.expires_at : null,
      monthlyQuotaRenewsAt: promoCycle?.renewsAt || null,
    });
  } catch (error) {
    console.error('/api/ads/my-promo-subscription error:', error);
    return res.status(500).json({ error: 'تعذر تحميل بيانات الاشتراك الترويجي' });
  }
});

app.get('/api/ads/package-remaining', verifyJwtToken, async (req, res) => {
  let failureStage = 'user_lookup';
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    // 1) جلب دور المستخدم ونوع الباقة
    const { data: userData, error: userErr } = await supabase
      .from('users')
      .select('role, expires_at')
      .eq('id', userId)
      .maybeSingle();

    if (userErr || !userData) {
      console.error('package-remaining: error fetching user data', userErr);
      return res.status(400).json({ error: 'User not found' });
    }

    const now = new Date();
    const normalizedRole = String(userData.role || '').toLowerCase().trim().replace(/[\s\-]+/g, '_');
    const expiryTime = userData.expires_at ? Date.parse(userData.expires_at) : null;
    if (expiryTime !== null && (!Number.isFinite(expiryTime) || expiryTime <= now.getTime())) {
      return res.json({
        ok: true,
        isPackageUser: false,
        publishAdsCount: 0,
        actualPublishedAdsCount: 0,
        remainingAds: 0,
        daysRemaining: 0,
        planType: null,
        monthlyQuotaRenewsAt: null
      });
    }

    if (!normalizedRole.includes('gold') && !normalizedRole.includes('silver')) {
      return res.json({
        ok: true,
        isPackageUser: false,
        publishAdsCount: 0,
        actualPublishedAdsCount: 0,
        remainingAds: 0,
        daysRemaining: 0,
        planType: null,
        monthlyQuotaRenewsAt: null
      });
    }

    // 2) Resolve this exact plan's shop-ad quota.
    failureStage = 'plan_lookup';
    const { data: planRow, error: planError } = await supabase
      .from('plans')
      .select('*')
      .eq('type', normalizedRole)
      .maybeSingle();
    if (planError) throw planError;

    const publishAdsQuota = planRow?.Publish_Ad
      ?? planRow?.publish_ad
      ?? planRow?.PublishAd
      ?? planRow?.publishAd
      ?? planRow?.publish_ads;
    const maxAdsAllowed = publishAdsQuota == null ? Number.NaN : Number(publishAdsQuota);
    if (!planRow || !Number.isFinite(maxAdsAllowed) || maxAdsAllowed < 0) {
      return res.status(500).json({ error: 'تعذر تحديد الحد الأقصى لإعلانات الباقة' });
    }
    const rawPlanDuration = planRow.duration_days ?? planRow.Duration_Days;
    const planDuration = Number(rawPlanDuration) > 0 ? Number(rawPlanDuration) : 30;

    // 3) Promo subscriptions receive a fresh Publish_Ad quota each month.
    failureStage = 'promo_quota_refresh';
    const promoCycle = await refreshPromoQuotaCycle(userId, normalizedRole, req.user?.email, now);
    let packageStartDate = promoCycle?.startsAt || null;
    const packageEndDate = promoCycle?.endsAt || userData.expires_at || null;
    const monthlyQuotaRenewsAt = promoCycle?.renewsAt || null;

    if (!packageStartDate) {
      failureStage = 'latest_payment_lookup';
      const { data: latestPaid, error: latestErr } = await supabase
        .from('ads_payment')
        .select('payment_date')
        .eq('user_id', userId)
        .eq('is_paid', true)
        .eq('type', normalizedRole)
        .not('payment_date', 'is', null)
        .or('transaction.is.null,transaction.neq.package_publish')
        .order('payment_date', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestErr) throw latestErr;
      packageStartDate = latestPaid?.payment_date || null;
    }

    // 4) Fallback لحساب تاريخ البداية من expires_at
    if (!packageStartDate) {
      if (userData.expires_at) {
        const expiresAt = new Date(userData.expires_at);
        const start = new Date(expiresAt);
        start.setDate(start.getDate() - planDuration);
        packageStartDate = start.toISOString();
      }
    }

    // 5) Count only shop ads published through the package quota.
    let currentAdsCount = 0;
    if (packageStartDate) {
      failureStage = 'package_ads_count';
      let adsQuery = supabase
        .from('ads_payment')
        .select('id, status, upload_date')
        .eq('user_id', userId)
        .eq('transaction', 'package_publish')
        .gte('upload_date', packageStartDate);
      if (packageEndDate) adsQuery = adsQuery.lt('upload_date', packageEndDate);

      const { data: adsList, error: countErr } = await adsQuery;
      if (countErr) throw countErr;
      if (Array.isArray(adsList)) {
        currentAdsCount = adsList.filter(ad => ad.status === 'pending' || ad.status === 'approved').length;
      }
    }

    // 6) حساب الأيام المتبقية
    let daysRemaining = 0;
    if (userData.expires_at) {
      const expiryDate = new Date(userData.expires_at);
      const diffTime = expiryDate.getTime() - now.getTime();
      daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }

    const remainingAds = Math.max(0, maxAdsAllowed - currentAdsCount);
    const planType = normalizedRole.split('_')[0].toUpperCase();

    console.log(`[PACKAGE-REMAINING] userId=${userId} | maxAdsAllowed=${maxAdsAllowed} | currentAdsCount=${currentAdsCount} | remainingAds=${remainingAds} | daysRemaining=${daysRemaining}`);

    failureStage = 'response';
    return res.json({
      ok: true,
      isPackageUser: true,
      publishAdsCount: maxAdsAllowed,
      actualPublishedAdsCount: currentAdsCount,
      remainingAds,
      daysRemaining: Math.max(0, daysRemaining),
      planType,
      monthlyQuotaRenewsAt
    });
  } catch (e) {
    console.error(`Error in /api/ads/package-remaining [${failureStage}]:`, e);
    return res.status(500).json({ error: 'Server error' });
  }
});

// نقطة نهاية لإنشاء الفواتير
app.post("/paymob/create-invoice", async (req, res) => {
  // per-operation timeout guard
  let _timedOut = false;
  const _timeoutHandle = setTimeout(() => {
    _timedOut = true;
    if (!res.headersSent) return sendError(res, 504, 'انتهت مهلة عملية الدفع');
  }, PAYMENT_OP_TIMEOUT_MS);

  const safeStatusJson = (status, payload) => {
    if (_timedOut || res.headersSent) return;
    clearTimeout(_timeoutHandle);
    return res.status(status).json(payload);
  };
  const safeJson = (payload) => {
    if (_timedOut || res.headersSent) return;
    clearTimeout(_timeoutHandle);
    return res.json(payload);
  };

  try {
    console.log("Received create-invoice request:", JSON.stringify(req.body, null, 2));

    const { amount, currency, shippingData, items, merchantOrderId } = req.body;

    // التحقق من وجود البيانات المطلوبة
    if (!amount) {
      return safeStatusJson(400, { error: "المبلغ مطلوب" });
    }

    // التحقق من صحة المبلغ
    const amountCents = Math.round(Number(amount) * 100);
    if (isNaN(amountCents)) {
      return safeStatusJson(400, { error: "المبلغ المرسل غير صالح" });
    }

    // 1. الحصول على توكن المصادقة
    console.log("Step 1: Getting auth token...");
    const token = await getAuthToken();

    // 2. تسجيل الفاتورة
    console.log("Step 2: Registering invoice...");
    const invoiceData = await registerInvoice(token, {
      amount,
      currency,
      shippingData,
      items
    });

    // 3. بناء رابط الفاتورة
    console.log("Step 3: Building invoice URL...");
    let invoiceUrl = null;

    if (invoiceData && invoiceData.id) {
      invoiceUrl = `https://accept.paymob.com/api/ecommerce/invoices/${invoiceData.id}`;
    }

    const response = {
      ok: true,
      invoice_id: invoiceData.id || null,
      merchant_order_id: merchantOrderId || null,
      invoice_url: invoiceUrl
    };

    // سجل الاستجابة بدون أي حقول حساسة
    console.log("Sending response:", JSON.stringify(response, null, 2));
    return safeJson(response);
  } catch (e) {
    console.error("Error in create-invoice:", e);
    if (_timedOut) return;
    return sendError(res, 500, 'حدث خطأ في الخادم', e);
  }
});

// ⭐ تم حذف نقطة debug لإدراج publish_ad - المشغل (trigger_copy_ad) سيتكفل بذلك تلقائياً

// نقطة نهاية دفع الاشتراك بالعرض (offers)
app.post('/paymob/create-offer-payment', paymentLimiter, rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 10 }), async (req, res) => {
  // per-operation timeout guard
  let _timedOut = false;
  const _timeoutHandle = setTimeout(() => {
    _timedOut = true;
    if (!res.headersSent) return sendError(res, 504, 'انتهت مهلة عملية الدفع');
  }, PAYMENT_OP_TIMEOUT_MS);

  const safeStatusJson = (status, payload) => {
    if (_timedOut || res.headersSent) return;
    clearTimeout(_timeoutHandle);
    return res.status(status).json(payload);
  };
  const safeJson = (payload) => {
    if (_timedOut || res.headersSent) return;
    clearTimeout(_timeoutHandle);
    return res.json(payload);
  };

  try {
    // سجل الحدث بدون طباعة الحقول الحساسة
    console.log("Received create-offer-payment request:", JSON.stringify({ merchantOrderId: req.body?.merchantOrderId || null, offerId: req.body?.offerId || null, timestamp: req.body?.timestamp || null }));
    const {
      amount,
      email,
      name,
      phone,
      merchantOrderId,
      offerData,
      redirect_url_success,
      redirect_url_failed,
      offerId,
      promoCode,
      signature,
      timestamp,
      paymentMethod = 'card',
      walletPhone
    } = req.body;
    let normalizedWalletPhone = null;
    let selectedIntegrationId = INTEGRATION_ID;

    if (paymentMethod !== 'card' && paymentMethod !== 'wallet') {
      return safeStatusJson(400, { error: 'وسيلة الدفع غير مدعومة' });
    }

    if (paymentMethod === 'wallet') {
      const walletIntegrationId = Number(WALLET_INTEGRATION_ID);
      if (!Number.isSafeInteger(walletIntegrationId) || walletIntegrationId <= 0) {
        return safeStatusJson(503, { error: 'الدفع بالمحفظة غير مفعّل حاليًا' });
      }

      try {
        normalizedWalletPhone = normalizeEgyptianWalletPhone(walletPhone);
      } catch (phoneError) {
        return safeStatusJson(400, { error: phoneError.message });
      }

      selectedIntegrationId = walletIntegrationId;
    }
    // الملاحظة: الآن يمكن للعميل ألا يرسل حقل `amount`؛ الخادم سيحسب المبلغ المتوقع من قاعدة البيانات


    // NOTE: signature verification will be performed after computing expectedAmount
    // to avoid relying on client-sent `amount`. (see below)

    // ===== تحقق من المبلغ المتوقع لعرض الـ offer =====
    let numericAmount = null;
    let promoDurationMonths = null;
    let promoCodeName = null;
    try {
      let expectedAmount = null;

      // حاول جلب السعر من جدول ads_price باستخدام نوع العرض و/أو مدة إذا كانت متوفرة
      if (offerData && offerData.type) {
        const durationDays = offerData.duration_days || offerData.duration || null;
        if (durationDays) {
          const { data: priceRow, error: priceErr } = await supabase
            .from('ads_price')
            .select('amount')
            .eq('type', offerData.type)
            .eq('duration_days', durationDays)
            .limit(1)
            .single();
          // Debug log: record result of price lookup for given type+duration
          console.log('ads_price lookup (by type+duration):', { type: offerData.type, durationDays, priceRow: priceRow || null, priceErr: priceErr || null });
          if (!priceErr && priceRow && typeof priceRow.amount !== 'undefined') expectedAmount = Number(priceRow.amount);
        }

        // كملطفة: إذا لم نجد من ads_price، استخدم السعر المرفق في offerData إذا وُجِد
        if (expectedAmount === null && typeof offerData.price !== 'undefined') expectedAmount = Number(offerData.price);
      }

      // إن فشلنا في الحصول على سعر متوقع، حاول جلب السعر من سجل العرض في قاعدة البيانات إذا كان offerId موجودًا
      if (expectedAmount === null && offerId) {
        // حاول جلب الحقول المحتملة: amount أو price، بالإضافة إلى type
        const { data: offerRow, error: offerErr } = await supabase
          .from('ads_offar')
          .select('amount, price, type')
          .eq('id', offerId)
          .single();
        if (!offerErr && offerRow) {
          // Debug log: show fetched offerRow
          console.log('ads_offar lookup result:', { offerId, offerRow: offerRow || null, offerErr: offerErr || null });
          // استخدم عمود amount إن وُجد، وإلا عمود price
          if (typeof offerRow.amount !== 'undefined' && offerRow.amount !== null) expectedAmount = Number(offerRow.amount);
          else if (typeof offerRow.price !== 'undefined' && offerRow.price !== null) expectedAmount = Number(offerRow.price);
          else if (offerRow.type) {
            const { data: priceRow, error: priceErr } = await supabase
              .from('ads_price')
              .select('amount')
              .eq('type', offerRow.type)
              .limit(1)
              .single();
            // Debug log: record result of fallback price lookup by offerRow.type
            console.log('ads_price fallback lookup (by offerRow.type):', { type: offerRow.type, priceRow: priceRow || null, priceErr: priceErr || null });
            if (!priceErr && priceRow && typeof priceRow.amount !== 'undefined') expectedAmount = Number(priceRow.amount);
          }
        }
      }

      if (promoCode) {
        try {
          const promoPricing = await getPromoPricing(promoCode, offerId || offerData?.offer_id);
          expectedAmount = promoPricing.discountedAmount;
          promoDurationMonths = promoPricing.durationMonths;
          promoCodeName = promoPricing.code;
        } catch (promoError) {
          return safeStatusJson(400, { error: promoError.message || 'تعذر تطبيق البروموكود' });
        }
      }

      if (expectedAmount === null) {
        // Provide more detailed diagnostic info in logs to help root-cause investigation
        console.warn('Unable to determine expected amount for offer payment', {
          offerId: offerId || null,
          offerData: offerData || null,
          note: 'Checked ads_price by type/duration, fallback to offerData.price, then ads_offar and ads_price by offerRow.type'
        });
        return safeStatusJson(400, { error: 'تعذر التحقق من قيمة الدفع للعرض' });
      }
      // Verify signature against server-computed expectedAmount (strict)
      if (!(await verifySignatureHmac({ merchantOrderId, amount: expectedAmount, timestamp, signature }))) {
        console.warn('Rejected create-offer-payment due to invalid/missing signature', { merchantOrderId, expectedAmount });
        return safeStatusJson(401, { error: 'Invalid or missing signature' });
      }

      // تحقق إذا أرسل العميل مبلغاً مُقَدَّماً: يجب أن يطابق المبلغ المتوقع
      const providedAmount = (typeof amount !== 'undefined' && amount !== null) ? Number(amount) : null;
      if (providedAmount !== null) {
        if (isNaN(providedAmount) || providedAmount !== expectedAmount) {
          console.warn('Offer payment amount mismatch', { expectedAmount, provided: amount, offerId });
          return safeStatusJson(400, { error: 'قيمة الدفع غير مطابقة للسعر المتوقع للعرض' });
        }
      }

      // استخدم المبلغ المحسوب من الخادم لإنشاء الطلب ومفتاح الدفع
      numericAmount = Number(expectedAmount);
    } catch (amtErr) {
      console.error('Error verifying offer amount:', amtErr);
      return safeStatusJson(500, { error: 'خطأ في التحقق من المبلغ' });
    }
    console.log("Step 1: Getting auth token...");
    const token = await getAuthToken();
    console.log("Step 2: Registering order...");
    const orderData = await registerOrder(token, { amount: numericAmount, merchantOrderId });
    console.log("Step 3: Getting payment key...");
    const paymentKey = await getPaymentKey(token, {
      amount: numericAmount,
      orderId: orderData.id,
      email,
      name,
      phone,
      redirect_url: redirect_url_success,
      failed_redirect_url: redirect_url_failed,
      integrationId: selectedIntegrationId
    });
    console.log("Step 4: Building payment URL...");
    const iframe_url = paymentMethod === 'card'
      ? `https://accept.paymob.com/api/acceptance/iframes/${IFRAME_ID}?payment_token=${paymentKey}`
      : null;
    console.log("Step 5: Saving payment data to ads_payment table...");
    const offerRowId = (offerData && offerData.offer_id) ? offerData.offer_id : offerId;
    const { data: adData, error: adError } = await supabase
      .from('ads_offar')
      .select('mainimage_url')
      .eq('id', offerRowId)
      .single();
    const imageUrl = adData?.mainimage_url || '';
    let durationDays = 1;
    try {
      const { data: priceData, error: priceError } = await supabase
        .from('ads_price')
        .select('duration_days')
        .eq('type', offerData.type)
        .single();
      if (priceError) {
        console.warn('لم يتم العثور على مدة في ads_price, سيتم استخدام القيمة الافتراضية:', priceError.message);
      } else if (priceData && priceData.duration_days) {
        durationDays = priceData.duration_days;
        console.log(`تم جلب مدة الإعلان: ${durationDays} يوم`);
      }
    } catch (e) { console.warn('خطأ أثناء جلب مدة الإعلان:', e); }
    let currentUserData = null;
    try {
      const { data: userData, error: userError } = await supabase
        .from('users')
        .select('*')
        .eq('id', offerData.user_id)
        .single();
      if (userError || !userData) {
        console.error('خطأ في جلب بيانات المستخدم من جدول users:', userError);
        const { data: businessData, error: businessError } = await supabase
          .from('businesses')
          .select('store_name, phone')
          .eq('user_id', offerData.user_id)
          .single();
        currentUserData = {
          store_name: businessData?.store_name || offerData.store_name || 'متجر غير محدد',
          phone: businessData?.phone || offerData.phone || '',
          name: businessData?.store_name || offerData.name || ''
        };
      } else {
        currentUserData = {
          store_name: userData.user_metadata?.store_name || userData.store_name || offerData.store_name || '',
          phone: userData.phone || offerData.phone || '',
          name: userData.name || ''
        };
      }
    } catch (error) {
      console.error('خطأ في جلب بيانات المستخدم:', error);
      currentUserData = {
        store_name: offerData.store_name || '',
        phone: offerData.phone || '',
        name: offerData.name || ''
      };
    }
    const paymentData = {
      user_id: offerData.user_id,
      store_name: currentUserData.store_name,
      phone: currentUserData.phone,
      duration_days: durationDays,
      expires_at: null,
      paymob_order_id: orderData.id,
      is_paid: false,
      is_active: false,
      payment_date: null,
      amount: numericAmount,
      type: offerData.type,
      payment_method: paymentMethod,
      payment_status: 'pending',
      ...(promoDurationMonths ? { promo_duration_months: promoDurationMonths } : {}),
      ...(promoCodeName ? { promo_code: promoCodeName } : {}),
      offer_id: offerRowId,
      bonus_offer: offerData.bonus_offer || 0,
      image_url: imageUrl
    };
    let insertedPaymentId = null;
    try {
      const { data: insertedPayment, error: paymentError } = await supabase
        .from('ads_payment')
        .insert([paymentData])
        .select('id')
        .single();
      if (_timedOut) return; // abort remaining processing if timed out
      if (paymentError) {
        console.error('خطأ في حفظ بيانات الدفع في جدول ads_payment:', paymentError);
        throw paymentError;
      }
      insertedPaymentId = insertedPayment.id;
      console.log(`تم حفظ بيانات الدفع بنجاح في جدول ads_payment with ID: ${insertedPaymentId}`);
      // نحفظ iframe_url فقط (بدون payment_token) لتقليل المخاطر الأمنية
      if (iframe_url) {
        try {
          await supabase
            .from('ads_payment')
            .update({ iframe_url })
            .eq('id', insertedPaymentId);
          console.log('تم حفظ iframe_url في ads_payment');
        } catch (storeErr) {
          console.warn('Could not store iframe_url in ads_payment (column may not exist):', storeErr.message || storeErr);
          // لا نُعيد الخطأ لأننا نريد إرجاع الـ iframe إلى العميل مهما حدث
        }
      }
      // ⭐ لا يتم الإدراج يدوياً في publish_ad - المشغل (trigger_copy_ad) سيتكفل بذلك تلقائياً عند تفعيل is_active
    } catch (insertError) {
      console.error('خطأ في حفظ بيانات الدفع في جدول ads_payment:', insertError);
      throw insertError;
    }
    let payment_url = null;
    if (paymentMethod === 'wallet') {
      const walletPayment = await paymobRequest('https://accept.paymob.com/api/acceptance/payments/pay', {
        source: {
          identifier: normalizedWalletPhone,
          subtype: 'WALLET'
        },
        payment_token: paymentKey
      });
      payment_url = walletPayment?.redirect_url || null;
      if (!payment_url) {
        throw new Error('لم يُرجع Paymob رابط تأكيد دفع المحفظة');
      }
    }
    const response = {
      ok: true,
      iframe_url,
      payment_url,
      order_id: orderData.id,
      merchant_order_id: merchantOrderId || null,
      offerId: offerId || null,
      payment_id: insertedPaymentId // ⭐ إضافة payment_id في الرد
    };
    console.log("Sending response:", JSON.stringify({
      ok: response.ok,
      order_id: response.order_id,
      merchant_order_id: response.merchant_order_id,
      offerId: response.offerId,
      payment_id: response.payment_id,
      has_iframe_url: Boolean(response.iframe_url),
      has_payment_url: Boolean(response.payment_url)
    }, null, 2));
    return safeJson(response);
  } catch (e) {
    console.error("Error in create-offer-payment:", e);
    if (_timedOut) return;
    return sendError(res, 500, 'حدث خطأ في الخادم', e);
  }
});

// Endpoint to fetch stored iframe_url by payment_id
app.get('/paymob/payment-link', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const paymentId = req.query.payment_id;
    const merchantOrderId = req.query.merchant_order_id;
    console.log('/paymob/payment-link called with', { paymentId, merchantOrderId });

    if (!paymentId && !merchantOrderId) return res.status(400).json({ error: 'payment_id or merchant_order_id required' });

    let query = supabase
      .from('ads_payment')
      .select('id, iframe_url, paymob_order_id, user_id')
      .eq('user_id', userId);
    if (paymentId) query = query.eq('id', paymentId);
    else if (merchantOrderId) query = query.eq('merchant_order_id', merchantOrderId);

    const { data: paymentRow, error } = await query.maybeSingle();

    if (error) {
      console.error('/paymob/payment-link supabase error:', error);
      return res.status(500).json({ error: 'Database error' });
    }

    if (!paymentRow) return res.status(404).json({ error: 'payment not found' });

    return res.json({ ok: true, payment_id: paymentRow.id, iframe_url: paymentRow.iframe_url || null, order_id: paymentRow.paymob_order_id || null });
  } catch (e) {
    console.error('Error in /paymob/payment-link:', e);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ===================================================================
// ========= نقاط النهاية لصفحات نجاح وفشل الدفع المخصصة (Paymob) =========
// ===================================================================

// صفحة نجاح الدفع المخصصة (مع زر العودة للتطبيق)
app.get('/paymob/redirect-success', async (req, res) => {
  try {
    console.log('تم الوصول إلى نقطة إعادة التوجيه', req.query);
    const success = String(req.query?.success || '');
    const pending = String(req.query?.pending || '');
    const orderId = String(req.query?.order || '');
    const merchantOrderId = String(req.query?.merchant_order_id || '');
    const receivedHmac = String(req.query?.hmac || '');

    // Fallback: لو webhook لم يصل، حاول تثبيت حالة الدفع من redirect بشكل آمن
    if (success === 'true' && pending === 'false' && orderId && merchantOrderId) {
      try {
        let hmacValid = false;
        const requiredForHmac = [
          'amount_cents',
          'created_at',
          'currency',
          'error_occured',
          'has_parent_transaction',
          'id',
          'integration_id',
          'is_3d_secure',
          'is_auth',
          'is_capture',
          'is_refunded',
          'is_standalone_payment',
          'is_voided',
          'order',
          'owner',
          'pending',
          'source_data.pan',
          'source_data.sub_type',
          'source_data.type',
          'success'
        ];
        const hasAllFields = requiredForHmac.every((k) => typeof req.query?.[k] !== 'undefined');

        if (receivedHmac && hasAllFields) {
          const concatenatedString = [
            String(req.query['amount_cents']),
            String(req.query['created_at']),
            String(req.query['currency']),
            String(req.query['error_occured']),
            String(req.query['has_parent_transaction']),
            String(req.query['id']),
            String(req.query['integration_id']),
            String(req.query['is_3d_secure']),
            String(req.query['is_auth']),
            String(req.query['is_capture']),
            String(req.query['is_refunded']),
            String(req.query['is_standalone_payment']),
            String(req.query['is_voided']),
            String(req.query['order']),
            String(req.query['owner']),
            String(req.query['pending']),
            String(req.query['source_data.pan']),
            String(req.query['source_data.sub_type']),
            String(req.query['source_data.type']),
            String(req.query['success'])
          ].join('');

          const calculatedHmac = crypto
            .createHmac('sha512', HMAC_SECRET)
            .update(concatenatedString)
            .digest('hex');
          // ✅ SECURITY: مقارنة آمنة زمنياً بدلاً من === لمنع timing attacks
          hmacValid = timingSafeHexCompare(calculatedHmac, receivedHmac);
        }

        if (hmacValid) {
          const { data: existingAd, error: fetchError } = await supabase
            .from('ads_payment')
            .select('*')
            .eq('paymob_order_id', Number(orderId))
            .single();

          if (fetchError || !existingAd) {
            console.error('redirect-success fallback: payment row not found', { orderId, fetchError });
          } else if (existingAd.is_paid === true) {
            console.log('redirect-success fallback: payment already marked as paid', { orderId });
          } else {
            let expectedAmount = null;
            if (typeof existingAd.amount !== 'undefined' && existingAd.amount !== null) expectedAmount = Number(existingAd.amount);
            if ((expectedAmount === null || Number.isNaN(expectedAmount)) && existingAd.type && existingAd.duration_days) {
              const { data: priceRow } = await supabase
                .from('ads_price')
                .select('amount')
                .eq('type', existingAd.type)
                .eq('duration_days', existingAd.duration_days)
                .limit(1)
                .single();
              if (priceRow && typeof priceRow.amount !== 'undefined') expectedAmount = Number(priceRow.amount);
            }

            const paidAmount = Number(req.query?.amount_cents || 0) / 100;
            if (expectedAmount !== null && !Number.isNaN(paidAmount) && Math.abs(paidAmount - expectedAmount) <= 0.001) {
              const paymentDate = new Date();
              const promoDurationMonths = Number(existingAd.promo_duration_months);
              let expiresAt = Number.isSafeInteger(promoDurationMonths) && promoDurationMonths > 0
                ? addCalendarMonths(paymentDate, promoDurationMonths)
                : null;
              if (!expiresAt) {
                const duration = parseInt(existingAd.duration_days, 10) || 0;
                expiresAt = new Date(paymentDate);
                expiresAt.setDate(expiresAt.getDate() + duration);
              }
              const isOffersGallerySubscription = String(merchantOrderId || '').startsWith('ads_payment-');

              const { error: updateError } = await supabase
                .from('ads_payment')
                .update({
                  is_paid: true,
                  payment_status: 'paid',
                  ...(isOffersGallerySubscription ? { transaction: 'bonus_add' } : {}),
                  payment_date: paymentDate.toISOString(),
                  expires_at: expiresAt.toISOString()
                })
                .eq('paymob_order_id', Number(orderId));

              if (updateError) {
                console.error('redirect-success fallback: failed to mark paid', updateError);
              } else {
                console.log('redirect-success fallback: payment marked paid', { orderId, merchantOrderId });
                // ⭐ تحديث دور المستخدم وتاريخ الانتهاء من السيرفر للأمان (Fallback)
                if (existingAd.user_id && existingAd.type && !['publish', 'normal', 'ad_payment'].includes(existingAd.type)) {
                  await supabase
                    .from('users')
                    .update({ role: existingAd.type, expires_at: expiresAt.toISOString() })
                    .eq('id', existingAd.user_id);
                  console.log(`[Redirect] Updated user ${existingAd.user_id} role to ${existingAd.type}`);

                  try {
                    await logAudit({
                      userId: existingAd.user_id || null,
                      action: 'update_subscription',
                      resourceType: 'users',
                      resourceId: existingAd.user_id || null,
                      oldValues: null,
                      newValues: { role: existingAd.type, expires_at: expiresAt.toISOString() },
                      details: { source: 'redirect-success-fallback' },
                      ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
                      userAgent: req.headers['user-agent'] || null,
                      status: 'success'
                    });
                  } catch (auditErr) {
                    console.warn('[Redirect] update_subscription users audit failed:', auditErr?.message || auditErr);
                  }

                  // ⭐ تحديث أو إنشاء سجل في users_plans وتصفير العدادات (Fallback)
                  await supabase
                    .from('users_plans')
                    .upsert({
                      id: existingAd.user_id,
                      user_id: existingAd.user_id,
                      role: existingAd.type,
                      used_search_imei: 0,
                      used_register_phone: 0,
                      used_search_history: 0,
                      used_print_history: 0,
                      used_game: 0,
                      used_notify_in_app: 0,
                      used_notify_email: 0,
                      used_notify_push: 0,
                      silver_ad: 0,
                      gold_ad: 0
                    }, { onConflict: 'id' });

                  try {
                    await logAudit({
                      userId: existingAd.user_id || null,
                      action: 'update_subscription',
                      resourceType: 'users_plans',
                      resourceId: existingAd.user_id || null,
                      oldValues: null,
                      newValues: { role: existingAd.type },
                      details: { source: 'redirect-success-fallback' },
                      ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
                      userAgent: req.headers['user-agent'] || null,
                      status: 'success'
                    });
                  } catch (auditErr) {
                    console.warn('[Redirect] update_subscription users_plans audit failed:', auditErr?.message || auditErr);
                  }
                }
              }
            } else {
              await supabase
                .from('ads_payment')
                .update({ payment_status: 'amount_mismatch', paymob_amount_cents: Number(req.query?.amount_cents || 0) })
                .eq('paymob_order_id', Number(orderId));
              console.warn('redirect-success fallback: amount mismatch, skipped paid', { orderId, expectedAmount, paidAmount });
            }
          }
        } else {
          console.warn('redirect-success fallback skipped: invalid or missing HMAC/required fields');
        }
      } catch (fallbackError) {
        console.error('redirect-success fallback error:', fallbackError);
      }
    }

    // التحقق من حالة الدفع من خلال query parameter
    if (success === 'true') {
      console.log('الدفع ناجح، عرض صفحة النجاح.');
      const successPath = path.join(__dirname, 'views', 'success.html');
      if (fs.existsSync(successPath)) {
        res.sendFile(successPath);
      } else {
        res.status(404).send('صفحة النجاح غير موجودة');
      }
    } else {
      console.log('الدفع فاشل، عرض صفحة الفشل.');
      const failurePath = path.join(__dirname, 'views', 'failure.html');
      if (fs.existsSync(failurePath)) {
        res.sendFile(failurePath);
      } else {
        res.status(404).send('صفحة الفشل غير موجودة');
      }
    }
  } catch (error) {
    console.error('خطأ في عرض صفحة النجاح:', error);
    res.status(500).send('خطأ في عرض الصفحة');
  }
});

// صفحة فشل الدفع المخصصة
app.get('/paymob/redirect-failed', (req, res) => {
  try {
    console.log('تم الوصول إلى صفحة الفشل', req.query);
    const failurePath = path.join(__dirname, 'views', 'failure.html');

    // التحقق من وجود الملف قبل إرساله
    if (fs.existsSync(failurePath)) {
      res.sendFile(failurePath);
    } else {
      console.error('ملف failure.html غير موجود في:', failurePath);
      res.status(404).send('صفحة الفشل غير موجودة');
    }
  } catch (error) {
    console.error('خطأ في عرض صفحة الفشل:', error);
    res.status(500).send('خطأ في عرض الصفحة');
  }
});

app.post("/paymob/webhook", async (req, res) => {
  const payload = req.body;
  const receivedHmac = req.query.hmac;

  console.log("=== PAYMOB WEBHOOK NOTIFICATION ===");
  console.log("WEBHOOK RECEIVED:", JSON.stringify(payload, null, 2));
  console.log("Received HMAC:", receivedHmac);
  console.log("======================================");

  // --- 1. التحقق من صحة HMAC (مهم جداً للأمان) ---
  // التحقق من وجود HMAC في الطلب
  if (!receivedHmac) {
    console.error("HMAC not found in request");
    return res.status(400).send("HMAC missing");
  }

  // استخدام payload.obj بدلاً من obj فقط
  const { obj } = payload;
  console.log("Processing webhook payload:", JSON.stringify(obj, null, 2));

  // التأكد من وجود جميع الحقول المطلوبة لبناء سلسلة التحقق
  // const requiredFields = [
  //   'amount_cents', 'created_at', 'currency', 'error_occured', 'has_parent_transaction',
  //   'id', 'integration_id', 'is_3d_secure', 'is_auth', 'is_capture', 'is_refunded',
  //   'is_standalone_payment', 'is_voided', 'order.id', 'owner', 'pending', 'source_data.pan',
  //   'source_data.sub_type', 'source_data.type', 'success'
  // ];
  //
  // const missingFields = requiredFields.filter(field => {
  //   const parts = field.split('.');
  //   let value = obj;
  //   for (const part of parts) {
  //     if (value === undefined || value === null) return true;
  //     value = value[part];
  //   }
  //   return value === undefined || value === null;
  // });
  //
  // if (missingFields.length > 0) {
  //   console.error("Missing required fields for HMAC calculation:", missingFields.join(', '));
  //   console.error("Available fields:", Object.keys(obj).join(', '));
  //   return res.status(400).send(`Missing required fields: ${missingFields.join(', ')}`);
  // }

  // بناء سلسلة التحقق كما هو مطلوب بواسطة Paymob
  console.log("Building HMAC string...");

  // استخدام الترتيب المحدد في وثائق Paymob مع تحويل القيم المنطقية إلى نص
  const amountCents = obj.amount_cents; // number
  const createdAt = obj.created_at; // string
  const currency = obj.currency; // string
  const errorOccurred = String(obj.error_occured); // boolean -> "true" or "false"
  const hasParentTransaction = String(obj.has_parent_transaction); // boolean -> "true" or "false"
  const id = obj.id; // number
  const integrationId = obj.integration_id; // number
  const is3dSecure = String(obj.is_3d_secure); // boolean -> "true" or "false"
  const isAuth = String(obj.is_auth); // boolean -> "true" or "false"
  const isCapture = String(obj.is_capture); // boolean -> "true" or "false"
  const isRefunded = String(obj.is_refunded); // boolean -> "true" or "false"
  const isStandalonePayment = String(obj.is_standalone_payment); // boolean -> "true" or "false"
  const isVoided = String(obj.is_voided); // boolean -> "true" or "false"
  const orderId = obj.order.id; // number
  const owner = obj.owner; // number
  const pending = String(obj.pending); // boolean -> "true" or "false"
  const pan = obj.source_data.pan; // string
  const subType = obj.source_data.sub_type; // string
  const type = obj.source_data.type; // string
  const success = String(obj.success); // boolean -> "true" or "false"

  const concatenatedString = [
    amountCents.toString(),
    createdAt.toString(),
    currency,
    errorOccurred,
    hasParentTransaction,
    id.toString(),
    integrationId.toString(),
    is3dSecure,
    isAuth,
    isCapture,
    isRefunded,
    isStandalonePayment,
    isVoided,
    orderId.toString(),
    owner.toString(),
    pending,
    pan,
    subType,
    type,
    success
  ].join("");

  console.log("HMAC string:", concatenatedString);

  // حساب HMAC
  console.log("Calculating HMAC with secret...");
  const calculatedHmac = crypto
    .createHmac('sha512', HMAC_SECRET)
    .update(concatenatedString)
    .digest('hex');

  // مقارنة HMACs
  console.log("Received HMAC:", receivedHmac);
  console.log("Calculated HMAC:", calculatedHmac);

  // تحقق من تطابق HMACs
  // ✅ SECURITY: مقارنة آمنة زمنياً (constant-time) بدلاً من !== لمنع timing attacks،
  // كما تمت إزالة تسجيل أي جزء من HMAC_SECRET نفسه في السجلات (كان يُسرّب أول 10 أحرف من السر).
  if (!timingSafeHexCompare(calculatedHmac, receivedHmac)) {
    console.error("HMAC validation failed. Request might be tampered.");
    if (process.env.NODE_ENV === 'development') {
      console.error("Concatenated string:", concatenatedString);
    }

    // في بيئة التطوير، قد يكون من المفيد تجاهل التحقق من HMAC
    // لكن في بيئة الإنتاج، يجب إبقاء هذا التحقق
    if (process.env.NODE_ENV === 'development') {
      console.log("Development mode: accepting webhook despite HMAC mismatch");
    } else {
      return res.status(401).send("Invalid HMAC");
    }
  } else {
    console.log("HMAC validation successful");
  }

  // --- 2. معالجة الإشعار بعد التحقق من صحته ---
  try {
    console.log("Processing webhook notification...");

    // تحقق من نجاح الدفع
    if (obj?.success === true && obj?.pending === false) {
      console.log('تم تأكيد نجاح الدفع، سيتم تحديث حالة الإعلان');
      const orderId = payload.obj.order?.id;
      const merchantOrderId = payload.obj.order?.merchant_order_id;

      console.log("=== PAYMENT SUCCESS ===");
      console.log(`تم استلام دفع ناجح. orderId: ${orderId}, merchantOrderId: ${merchantOrderId}`);
      console.log(`مبلغ الدفع: ${obj.amount_cents} ${obj.currency}`);
      console.log(`طريقة الدفع: ${obj.source_data.type}`);
      console.log(`رقم المعاملة: ${obj.id}`);
      console.log(`حالة الدفع: ${obj.payment_status || "غير محددة"}`);
      console.log("========================");

      if (orderId && merchantOrderId) {
        // ⭐ توحيد منطق تحديث جميع أنواع الدفعات في جدول ads_payment
        console.log(`تحديث سجل الدفع المرتبط بـ paymob_order_id: ${orderId}`);
        try {
          // 1. البحث عن سجل الدفع عبر paymob_order_id
          const { data: existingAd, error: fetchError } = await supabase
            .from('ads_payment')
            .select('*')
            .eq('paymob_order_id', orderId)
            .single();

          if (fetchError || !existingAd) {
            console.error(`لم يتم العثور على سجل دفع لـ paymob_order_id: ${orderId}`, fetchError);
          } else {
            // ===== تحقق أمني: تأكد من أن المبلغ الذي أرسله Paymob يطابق السعر المخزن في قاعدة البيانات =====
            try {
              // الحصول على المبلغ المتوقع من السجل إن وُجد
              let expectedAmount = null;
              if (typeof existingAd.amount !== 'undefined' && existingAd.amount !== null) expectedAmount = Number(existingAd.amount);

              // إذا لم يوجد عمود amount في السجل حاول جلبه من جدول ads_price باستخدام النوع والمدد
              if ((expectedAmount === null || Number.isNaN(expectedAmount)) && existingAd.type && existingAd.duration_days) {
                try {
                  const { data: priceRow, error: priceErr } = await supabase
                    .from('ads_price')
                    .select('amount')
                    .eq('type', existingAd.type)
                    .eq('duration_days', existingAd.duration_days)
                    .limit(1)
                    .single();
                  if (!priceErr && priceRow && typeof priceRow.amount !== 'undefined') expectedAmount = Number(priceRow.amount);
                } catch (e) {
                  // ignore and continue
                }
              }

              const paidAmount = (typeof obj.amount_cents !== 'undefined') ? Number(obj.amount_cents) / 100 : NaN;

              // If we cannot determine expectedAmount or the amounts don't match, log and mark diagnostic field instead of auto-approving
              if (expectedAmount === null || Number.isNaN(paidAmount) || Math.abs(paidAmount - expectedAmount) > 0.001) {
                console.error('Amount mismatch or unable to verify payment amount for order. Skipping auto-mark-paid.', { orderId, paidAmount, expectedAmount });

                // حاول تسجيل المبلغ الذي استلمه Paymob في سجل الدفع لأغراض التحقيق
                try {
                  await supabase
                    .from('ads_payment')
                    .update({ payment_status: 'amount_mismatch', paymob_amount_cents: obj.amount_cents })
                    .eq('paymob_order_id', orderId);
                } catch (e) {
                  console.warn('Failed to write diagnostic amount_mismatch to ads_payment:', e?.message || e);
                }

                // أجب على webhook بنجاح حتى لا تحاول Paymob إعادة الإرسال، لكن لا تقم بتغيير حالة الإعلان إلى مدفوع
                return res.status(200).send('received');
              }
            } catch (amtErr) {
              console.error('Error while verifying expected amount in webhook:', amtErr);
              // في حالة خطأ داخلي، لا نكسر الاستجابة للـ webhook — سجّل فقط
            }

            console.log(`تم العثور على سجل الدفع:`, existingAd);

            // 2. حساب تاريخ الانتهاء
            const paymentDate = new Date();
            const promoDurationMonths = Number(existingAd.promo_duration_months);
            let expiresAt = Number.isSafeInteger(promoDurationMonths) && promoDurationMonths > 0
              ? addCalendarMonths(paymentDate, promoDurationMonths)
              : null;
            if (!expiresAt) {
              // Keep the existing day-based expiry for payments without a promo code.
              const duration = parseInt(existingAd.duration_days, 10) || 0;
              expiresAt = new Date(paymentDate);
              expiresAt.setDate(expiresAt.getDate() + duration);
            }
            const isOffersGallerySubscription = String(merchantOrderId || '').startsWith('ads_payment-');

            // 3. تحديث حالة الدفع وتاريخ الانتهاء
            const updatePayload = {
              is_paid: true,
              payment_date: paymentDate.toISOString(),
              payment_status: 'paid',
              ...(isOffersGallerySubscription ? { transaction: 'bonus_add' } : {}),
              expires_at: expiresAt.toISOString()
            };
            const { error: updateError } = await supabase
              .from('ads_payment')
              .update(updatePayload)
              .eq('paymob_order_id', orderId);

            if (updateError) {
              console.error('خطأ في تحديث حالة الدفع في Supabase:', updateError);
            } else {
              console.log(`تم تحديث سجل الدفع ${orderId} بنجاح. تاريخ الانتهاء: ${expiresAt.toISOString()}`);

              // --- ⭐ بداية: تحديث رصيد البونص للمستخدم ---
              const { user_id, bonus_offer } = existingAd;
              if (user_id && bonus_offer > 0) {
                console.log(`إضافة بونص بقيمة ${bonus_offer} للمستخدم ${user_id}`);
                const { error: rpcError } = await supabase.rpc('add_to_bonus_balance', {
                  p_user_id: user_id,
                  p_amount_to_add: bonus_offer
                });

                if (rpcError) {
                  console.error('خطأ في تحديث رصيد البونص عبر RPC:', rpcError);
                } else {
                  console.log(`تم تحديث رصيد البونص للمستخدم ${user_id} بنجاح.`);
                }
              } else {
                console.log('لا يوجد بونص لإضافته أو لا يوجد معرّف مستخدم.');
              }
              // --- ⭐ نهاية: تحديث رصيد البونص للمستخدم ---

              // ⭐ تحديث دور المستخدم وتاريخ الانتهاء من السيرفر عند نجاح الدفع (التحكم المركزي)
              if (user_id && existingAd.type && !['publish', 'normal', 'ad_payment'].includes(existingAd.type)) {
                await supabase
                  .from('users')
                  .update({ role: existingAd.type, expires_at: expiresAt.toISOString() })
                  .eq('id', user_id);
                console.log(`[Webhook] Updated user ${user_id} role to ${existingAd.type}`);

                try {
                  await logAudit({
                    userId: user_id || null,
                    action: 'update_subscription',
                    resourceType: 'users',
                    resourceId: user_id || null,
                    oldValues: null,
                    newValues: { role: existingAd.type, expires_at: expiresAt.toISOString() },
                    details: { source: 'payment-webhook' },
                    ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
                    userAgent: req.headers['user-agent'] || null,
                    status: 'success'
                  });
                } catch (auditErr) {
                  console.warn('[Webhook] update_subscription users audit failed:', auditErr?.message || auditErr);
                }

                // ⭐ تحديث أو إنشاء سجل في users_plans وتصفير العدادات
                const { error: upsertErr } = await supabase
                  .from('users_plans')
                  .upsert({
                    id: user_id,
                    user_id: user_id,
                    role: existingAd.type,
                    used_search_imei: 0,
                    used_register_phone: 0,
                    used_search_history: 0,
                    used_print_history: 0,
                    used_game: 0,
                    used_notify_in_app: 0,
                    used_notify_email: 0,
                    used_notify_push: 0,
                    silver_ad: String(existingAd.type || '').toLowerCase().includes('silver') ? 0 : undefined,
                    gold_ad: String(existingAd.type || '').toLowerCase().includes('gold') ? 0 : undefined
                  }, { onConflict: 'id' });

                if (upsertErr) console.error('[Webhook] Failed to upsert users_plans:', upsertErr);
                else console.log(`[Webhook] users_plans updated/created for user ${user_id}`);

                if (!upsertErr) {
                  try {
                    await logAudit({
                      userId: user_id || null,
                      action: 'update_subscription',
                      resourceType: 'users_plans',
                      resourceId: user_id || null,
                      oldValues: null,
                      newValues: { role: existingAd.type },
                      details: { source: 'payment-webhook' },
                      ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
                      userAgent: req.headers['user-agent'] || null,
                      status: 'success'
                    });
                  } catch (auditErr) {
                    console.warn('[Webhook] update_subscription users_plans audit failed:', auditErr?.message || auditErr);
                  }
                }
              }
            }
          }
        } catch (dbError) {
          console.error('خطأ في قاعدة البيانات عند تحديث سجل الدفع:', dbError);
        }
      } else {
        console.error('الطلب يحتوي على بيانات ناقصة:', JSON.stringify(payload.obj.order, null, 2));
      }
    } else {
      console.log("=== PAYMENT STATUS ===");
      console.log('الدفع لم ينجح أو لا يزال معلقاً:', JSON.stringify({ success: obj?.success, pending: obj?.pending }, null, 2));

      if (obj?.success === false && obj?.error_occurred) {
        console.log("حدث خطأ في الدفع:", obj.error);
        if (obj.data && obj.data.message) {
          console.log("رسالة الخطأ:", obj.data.message);
        }
      } else if (obj?.pending === true) {
        console.log("الدفع معلق بانتظار الموافقة");
      }

      console.log("======================");
    }
    res.status(200).send("received");
  } catch (e) {
    console.error(e);
    res.status(200).send("received");
  }
});

// =================================================================
// 5. نقاط نهاية إضافية
// =================================================================

// نقطة نهاية فحص صحة الخادم
app.get("/api/health", (req, res) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    message: 'Server is running properly'
  });
});

// نقطة نهاية لجلب رقم هاتف المحل وفك تشفيره
app.get('/api/store-phone/:productId', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const productId = req.params.productId;
    if (!productId) {
      return res.status(400).json({ error: 'Product ID is required' });
    }

    // جلب رقم الهاتف من جدول phones
    console.log('[store-phone] Looking for product with ID:', productId);
    const { data: phoneData, error: phoneError } = await supabase
      .from('phones')
      .select('contact_methods')
      .eq('id', productId)
      .maybeSingle();

    if (phoneError) {
      console.error('[store-phone] Error fetching from phones table:', phoneError);
    } else if (phoneData) {
      console.log('[store-phone] Found in phones table, contact_methods:', JSON.stringify(phoneData.contact_methods));
    } else {
      console.log('[store-phone] Not found in phones table');
    }

    // إذا لم يُوجد في phones، جلب من accessories
    let phoneNumber = null;
    if (phoneData && !phoneError) {
      // فك تشفير رقم الهاتف من contact_methods.phone إذا كان موجوداً
      if (phoneData.contact_methods && phoneData.contact_methods.phone) {
        // معالجة حالة التشفير المزدوج: contact_methods.phone قد يكون JSON داخل JSON
        try {
          // إذا كانت القيمة نصاً، حاول تحليلها كـ JSON
          if (typeof phoneData.contact_methods.phone === 'string') {
            const parsedContact = JSON.parse(phoneData.contact_methods.phone);
            // إذا كان parsedContact كائناً يحتوي على خاصية phone، حاول تحليلها أيضاً
            if (parsedContact && typeof parsedContact === 'object' && parsedContact.phone) {
              // إذا كانت phone أيضاً نصاً، حاول تحليلها كـ JSON
              if (typeof parsedContact.phone === 'string') {
                const parsedPhone = JSON.parse(parsedContact.phone);
                // إذا كان parsedPhone يحتوي على البيانات المشفرة، فك تشفيرها
                if (parsedPhone && parsedPhone.encryptedData && parsedPhone.iv && parsedPhone.authTag) {
                  phoneNumber = normalizeDecrypted(decryptAES(parsedPhone.encryptedData, parsedPhone.iv, parsedPhone.authTag));
                }
              }
            }
          }
          // إذا فشلت كل المحاولات، استخدم decryptField العادية
          if (!phoneNumber) {
            phoneNumber = decryptField(phoneData.contact_methods.phone);
          }
        } catch (e) {
          // في حالة الخطأ، استخدم decryptField العادية
          phoneNumber = decryptField(phoneData.contact_methods.phone);
        }
      }
    } else {
      console.log('[store-phone] Looking in accessories table for ID:', productId);
      const { data: accessoryData, error: accessoryError } = await supabase
        .from('accessories')
        .select('contact_methods')
        .eq('id', productId)
        .maybeSingle();

      if (accessoryError) {
        console.error('[store-phone] Error fetching from accessories table:', accessoryError);
      } else if (accessoryData) {
        console.log('[store-phone] Found in accessories table, contact_methods:', JSON.stringify(accessoryData.contact_methods));
      } else {
        console.log('[store-phone] Not found in accessories table');
      }

      if (accessoryData && !accessoryError) {
        // فك تشفير رقم الهاتف من contact_methods.phone إذا كان موجوداً
        if (accessoryData.contact_methods && accessoryData.contact_methods.phone) {
          // معالجة حالة التشفير المزدوج: contact_methods.phone قد يكون JSON داخل JSON
          try {
            // إذا كانت القيمة نصاً، حاول تحليلها كـ JSON
            if (typeof accessoryData.contact_methods.phone === 'string') {
              let parsedContact = accessoryData.contact_methods.phone;
              // التعامل مع HTML entities مثل &quot;
              if (parsedContact.includes('&quot;')) {
                parsedContact = parsedContact.replace(/&quot;/g, '"');
              }
              const parsedContactObj = JSON.parse(parsedContact);
              // إذا كان parsedContactObj كائناً يحتوي على خاصية phone، حاول تحليلها أيضاً
              if (parsedContactObj && typeof parsedContactObj === 'object' && parsedContactObj.phone) {
                // إذا كانت phone أيضاً نصاً، حاول تحليلها كـ JSON
                if (typeof parsedContactObj.phone === 'string') {
                  let parsedPhoneStr = parsedContactObj.phone;
                  // التعامل مع HTML entities مثل &quot;
                  if (parsedPhoneStr.includes('&quot;')) {
                    parsedPhoneStr = parsedPhoneStr.replace(/&quot;/g, '"');
                  }
                  const parsedPhone = JSON.parse(parsedPhoneStr);
                  // إذا كان parsedPhone يحتوي على البيانات المشفرة، فك تشفيرها
                  if (parsedPhone && parsedPhone.encryptedData && parsedPhone.iv && parsedPhone.authTag) {
                    phoneNumber = normalizeDecrypted(decryptAES(parsedPhone.encryptedData, parsedPhone.iv, parsedPhone.authTag));
                  }
                }
              }
            }
            // إذا فشلت كل المحاولات، استخدم decryptField العادية
            if (!phoneNumber) {
              phoneNumber = decryptField(accessoryData.contact_methods.phone);
            }
          } catch (e) {
            // في حالة الخطأ، استخدم decryptField العادية
            phoneNumber = decryptField(accessoryData.contact_methods.phone);
          }
        }
      }
    }

    // إذا لم يتم العثور على رقم الهاتف في المنتج، جلبه من جدول المستخدمين
    if (!phoneNumber) {
      console.log('[store-phone] Phone not found in product, trying to fetch from user table');

      // جلب بيانات المنتج للحصول على معرف البائع
      let sellerId = null;
      const { data: productData, error: productError } = await supabase
        .from('phones')
        .select('seller_id')
        .eq('id', productId)
        .maybeSingle();

      if (!productError && productData && productData.seller_id) {
        sellerId = productData.seller_id;
      } else {
        // إذا لم يُوجد في phones، جلب من accessories
        const { data: accessoryData, error: accessoryError } = await supabase
          .from('accessories')
          .select('seller_id')
          .eq('id', productId)
          .maybeSingle();

        if (!accessoryError && accessoryData && accessoryData.seller_id) {
          sellerId = accessoryData.seller_id;
        }
      }

      if (sellerId) {
        // جلب رقم الهاتف من جدول المستخدمين
        const { data: userData, error: userError } = await supabase
          .from('users')
          .select('phone')
          .eq('id', sellerId)
          .maybeSingle();

        if (!userError && userData && userData.phone) {
          // فك تشفير رقم الهاتف
          phoneNumber = decryptField(userData.phone);
          // ✅ SECURITY: لا نطبع رقم الهاتف الفعلي إلا في وضع التطوير
          if (process.env.NODE_ENV !== 'production') {
            console.log('[store-phone] Found phone in users table:', phoneNumber);
          }
        }
      }

      if (!phoneNumber) {
        console.error('[store-phone] Phone number not found for product ID:', productId);
        return res.status(404).json({ error: 'Phone number not found' });
      }
    }

    // فك تشفير رقم الهاتف إذا لم يتم فك تشفيره بالفعل
    // ✅ SECURITY: القيم الفعلية لرقم الهاتف (قبل/بعد فك التشفير) لا تُطبع إلا في وضع التطوير
    if (process.env.NODE_ENV !== 'production') {
      console.log('[store-phone] Phone number before final decryption:', typeof phoneNumber, phoneNumber);
    }
    const decryptedPhone = typeof phoneNumber === 'string' ? phoneNumber : decryptField(phoneNumber);
    if (process.env.NODE_ENV !== 'production') {
      console.log('[store-phone] Phone number after decryption:', decryptedPhone);
    }
    if (!decryptedPhone) {
      console.error('[store-phone] Failed to decrypt phone number');
      return res.status(500).json({ error: 'Failed to decrypt phone number' });
    }

    // تنظيف الرقم من أي رموز غير رقمية
    let cleanPhone = decryptedPhone.replace(/\D/g, '');

    // إضافة رمز الدولة الافتراضي إذا لم يكن موجوداً
    // نفترض +20 لمصر إذا كان الرقم يبدأ بـ 0 أو 1 (أرقام مصرية)
    if (cleanPhone.length > 0 && !cleanPhone.startsWith('+')) {
      // إذا كان الرقم يبدأ بـ 0 أو 1، نعتبره رقماً مصرياً
      if (cleanPhone.startsWith('0') || cleanPhone.startsWith('1')) {
        cleanPhone = '+20' + cleanPhone;
      }
    }

    // إرجاع الرقم وفك تشفيره
    return res.json({
      success: true,
      phone: cleanPhone
    });
  } catch (error) {
    console.error('Error in /api/store-phone/:productId:', error);
    return res.status(500).json({ error: 'Server error', details: error.message });
  }
});

// نقطة نهاية لجلب نوع الإعلان وسعره
app.get("/api/offer-details", async (req, res) => {
  try {
    const adId = req.query.id;

    if (!adId) {
      return res.status(400).json({ error: "معرّف الإعلان مطلوب" });
    }

    console.log(`جلب تفاصيل الإعلان بالمعرّف: ${adId}`);

    // 1. جلب بيانات الإعلان من جدول ads_offar
    const { data: offerData, error: offerError } = await supabase
      .from('ads_offar')
      .select('*')
      .eq('id', adId)
      .single();

    if (offerError || !offerData) {
      console.error('خطأ في جلب بيانات العرض:', offerError);
      return res.status(404).json({ error: "لم يتم العثور على الإعلان" });
    }

    console.log("بيانات الإعلان الكاملة:", JSON.stringify(offerData, null, 2));

    // 2. جلب سعر الإعلان من جدول ads_price بناءً على النوع
    const adType = offerData.type;
    console.log(`نوع الإعلان: ${adType}`);

    // 2.1. جلب سعر الإعلان من جدول ads_price بناءً على النوع
    const { data: priceData, error: priceError } = await supabase
      .from('ads_price')
      .select('*')
      .eq('type', adType);

    console.log("بيانات السعر من ads_price:", JSON.stringify(priceData, null, 2));

    if (priceError || !priceData || priceData.length === 0) {
      console.error('خطأ في جلب سعر الإعلان:', priceError);
      console.log(`محاولة البحث عن سعر للنوع: ${adType}`);

      // محاولة الحصول على السعر من الإعلان نفسه إذا كان موجودًا
      if (offerData.price) {
        console.log("تم العثور على السعر مباشرة في بيانات الإعلان:", offerData.price);
        return res.json({
          ok: true,
          adId: parseInt(adId),
          adType,
          price: offerData.price
        });
      }

      return res.status(404).json({ error: "لم يتم العثور على سعر للإعلان" });
    }

    // استخدام أول سعر متاح
    const price = priceData[0].price || priceData[0].amount;
    console.log(`سعر الإعلان: ${price}`);

    // 3. إرجاع الرد
    const response = {
      ok: true,
      adId: parseInt(adId),
      adType,
      price
    };

    console.log("إرسال تفاصيل الإعلان:", JSON.stringify(response, null, 2));
    res.json(response);
  } catch (e) {
    console.error("خطأ في جلب تفاصيل الإعلان:", e);
    return sendError(res, 500, 'حدث خطأ في الخادم', e);
  }
});

// Middleware للتحقق من JWT Token
async function verifyJwtToken(req, res, next) {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader) {
      try {
        await logAudit({
          userId: req.user?.id || null,
          action: 'unauthorized_access',
          resourceType: 'auth',
          resourceId: null,
          details: { reason: 'Unauthorized: No token provided' },
          ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
          userAgent: req.headers['user-agent'] || null,
          status: 'failed',
          errorMessage: 'Unauthorized: No token provided'
        });
      } catch (e) {
        console.warn('[verifyJwtToken] missing-token audit failed:', e?.message || e);
      }
      return res.status(401).json({ error: 'Unauthorized: No token provided' });
    }

    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;

    // Local dev bypass only in development environment
    if (IS_DEVELOPMENT && DEV_BYPASS_TOKEN && token === DEV_BYPASS_TOKEN) {
      req.user = { id: 'dev-user-id', email: 'dev@local.test', role: 'admin' };
      return next();
    }

    // التحقق من صحة JWT Token باستخدام Supabase
    const { data: { user }, error } = await supabase.auth.getUser(token);

    if (error || !user) {
      try {
        await logAudit({
          userId: req.user?.id || null,
          action: 'unauthorized_access',
          resourceType: 'auth',
          resourceId: null,
          details: { reason: 'Unauthorized: Invalid token' },
          ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
          userAgent: req.headers['user-agent'] || null,
          status: 'failed',
          errorMessage: error?.message || 'Unauthorized: Invalid token'
        });
      } catch (e) {
        console.warn('[verifyJwtToken] invalid-token audit failed:', e?.message || e);
      }
      return res.status(401).json({ error: 'Unauthorized: Invalid token' });
    }
    // 2. جلب الدور (role) من جدول users في قاعدة البيانات
    // ملاحظة: نستخدم service role client (supabase) لتجاوز قيود RLS
    const { data: appUserData, error: roleError } = await supabase
      .from('users')
      .select('role, expires_at')
      .eq('id', user.id)
      .maybeSingle();
    if (roleError) {
      console.error(roleError);
      return res.status(500).json({ error: "Role lookup failed" });
    }
    // 3. دمج الدور مع بيانات المستخدم
    // إذا لم يتم العثور على دور، نستخدم القيمة الافتراضية 'free_user'
    let userRole = (appUserData && appUserData.role) ? appUserData.role : 'free_user';

    // ⭐ التحقق من انتهاء صلاحية الباقة وتحويل الدور تلقائياً (Lazy Downgrade)
    if (appUserData && appUserData.expires_at) {
      const expiryDate = new Date(appUserData.expires_at);
      const isAdmin = String(userRole).trim().toLowerCase().includes('admin');
      if (new Date() > expiryDate && !userRole.startsWith('free_') && !isAdmin) {
        // تحديد الدور البديل بناءً على نوع الحساب (تجاري أم عادي)
        const isBusiness = userRole.toLowerCase().includes('business');
        userRole = isBusiness ? 'free_business' : 'free_user';

        // تحديث قاعدة البيانات لإلغاء الصلاحية المنتهية وإعادة الدور للافتراضي
        const oldRole = appUserData?.role || null;
        await supabase.from('users').update({ role: userRole, expires_at: null }).eq('id', user.id);
        console.log(`[Auth] User ${user.id} subscription expired. Reverted to ${userRole}`);

        try {
          await logAudit({
            userId: user.id || null,
            action: 'update_subscription',
            resourceType: 'users',
            resourceId: user.id || null,
            oldValues: { role: oldRole, expires_at: appUserData?.expires_at || null },
            newValues: { role: userRole, expires_at: null },
            details: { source: 'verifyJwtToken_lazy_downgrade' },
            ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
            userAgent: req.headers['user-agent'] || null,
            status: 'success'
          });
        } catch (e) {
          console.warn('[verifyJwtToken] users subscription audit failed:', e?.message || e);
        }

        // ⭐ تحديث جدول users_plans: تغيير role إلى المجاني وتصفير كل عدادات الاستخدام
        try {
          const { error: planUpdateErr } = await supabase
            .from('users_plans')
            .update({
              role: userRole,
              used_search_imei: 0,
              used_register_phone: 0,
              used_search_history: 0,
              used_print_history: 0,
              used_game: 0,
              used_notify_in_app: 0,
              used_notify_email: 0,
              used_notify_push: 0,
              silver_ad: 0,
              gold_ad: 0
            })
            .eq('id', user.id);
          if (planUpdateErr) {
            console.error('[Auth] Failed to reset users_plans on expiry:', planUpdateErr);
          } else {
            console.log(`[Auth] users_plans reset to ${userRole} for user ${user.id}`);
            try {
              await logAudit({
                userId: user.id || null,
                action: 'update_subscription',
                resourceType: 'users_plans',
                resourceId: user.id || null,
                oldValues: null,
                newValues: { role: userRole },
                details: { source: 'verifyJwtToken_users_plans_reset' },
                ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
                userAgent: req.headers['user-agent'] || null,
                status: 'success'
              });
            } catch (e) {
              console.warn('[verifyJwtToken] users_plans audit failed:', e?.message || e);
            }
          }
        } catch (planErr) {
          console.error('[Auth] Exception resetting users_plans on expiry:', planErr);
        }
      }
    }

    // تحديث كائن req.user ليشمل الدور
    req.user = {
      ...user,
      role: userRole // ⭐ هذا هو السطر المهم

    };

    next();
  } catch (error) {
    // Avoid referencing variables (`user`, `appUserData`) that may not be defined
    // when an exception occurs during token verification — doing so caused a
    // ReferenceError which turned a 401 into a 500. Log the error safely and
    // return 401 to the client.
    console.error('Error verifying JWT token:', error);
    try {
      console.error('[verifyJwtToken] error details:', error && error.message ? error.message : String(error));
    } catch (logErr) {
      // swallow logging errors
    }
    try {
      await logAudit({
        userId: req.user?.id || null,
        action: 'unauthorized_access',
        resourceType: 'auth',
        resourceId: null,
        details: { reason: error?.message || 'Unauthorized: Invalid token' },
        ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
        userAgent: req.headers['user-agent'] || null,
        status: 'failed',
        errorMessage: error?.message || null
      });
    } catch (e) {
      console.warn('[verifyJwtToken] catch audit failed:', e?.message || e);
    }
    return res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
}
// إضافة بيانات المستخدم إلى الطلب

registerProfileRoutes({
  app,
  supabase,
  sendError,
  decryptField,
  isDevelopment: IS_DEVELOPMENT,
  devBypassToken: DEV_BYPASS_TOKEN,
  logAudit,
});

app.get('/api/get-contact-info', verifyJwtToken, async (req, res) => {
  try {
    const requesterId = req.user?.id;
    if (!requesterId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const phoneId = String(req.query.phoneId || '').trim();
    if (!phoneId) {
      return res.status(400).json({ error: 'phoneId is required' });
    }

    const { data: allReports, error: reportError } = await supabase
      .from('phone_reports')
      .select('id, imei, email, owner_name, finder_phone, user_id, finder_user_id, report_date, updated_at')
      .not('status', 'eq', 'rejected')
      .order('report_date', { ascending: false, nullsFirst: false })
      .order('updated_at', { ascending: false, nullsFirst: false })
      .order('id', { ascending: false });

    if (reportError || !allReports || allReports.length === 0) {
      console.error('No phone_reports found. Error:', reportError);
      return res.status(404).json({ error: 'لم يتم العثور على الهاتف في البلاغات', phoneId });
    }

    const normalizedIncoming = phoneId.replace(/\D/g, '');
    const matchingReports = [];
    for (const r of allReports) {
      let decrypted = null;
      try {
        decrypted = decryptField(r.imei);
      } catch (e) { }
      if (decrypted && decrypted.replace(/\D/g, '') === normalizedIncoming) {
        matchingReports.push(r);
      }
    }

    if (matchingReports.length === 0) {
      return res.status(404).json({ error: 'لم يتم العثور على الهاتف في البلاغات' });
    }

    const foundReport = matchingReports.find((report) => (
      report.user_id === requesterId || report.finder_user_id === requesterId
    ));

    if (!foundReport) {
      return res.status(403).json({ error: 'Forbidden: not authorized to access this contact info' });
    }

    // تفويض: يسمح فقط لمالك البلاغ أو الواجد المرتبط بالبلاغ.
    const isOwner = !!foundReport.user_id && foundReport.user_id === requesterId;
    const isAssignedFinder = !!foundReport.finder_user_id && foundReport.finder_user_id === requesterId;
    if (!isOwner && !isAssignedFinder) {
      return res.status(403).json({ error: 'Forbidden: not authorized to access this contact info' });
    }

    const decryptedPhone = (() => {
      if (!foundReport.finder_phone) return null;
      try {
        return decryptField(foundReport.finder_phone) || foundReport.finder_phone;
      } catch (e) {
        console.error('فشل فك تشفير finder_phone:', e);
        return foundReport.finder_phone;
      }
    })();

    const decryptedEmail = (() => {
      if (!foundReport.email) return null;
      try {
        return decryptField(foundReport.email) || foundReport.email;
      } catch (e) {
        console.error('فشل فك تشفير email:', e);
        return foundReport.email;
      }
    })();

    const decryptedOwnerName = (() => {
      if (!foundReport.owner_name) return null;
      try {
        return decryptField(foundReport.owner_name) || foundReport.owner_name;
      } catch (e) {
        console.error('فشل فك تشفير owner_name:', e);
        return foundReport.owner_name;
      }
    })();

    const decryptedImei = (() => {
      if (!foundReport.imei) return null;
      try {
        return decryptField(foundReport.imei) || foundReport.imei;
      } catch (e) {
        console.error('فشل فك تشفير IMEI:', e);
        return foundReport.imei;
      }
    })();

    return res.json({
      phone: decryptedPhone,
      email: decryptedEmail,
      owner_name: decryptedOwnerName,
      imei: decryptedImei
    });
  } catch (err) {
    console.error('خطأ في جلب بيانات التواصل:', err);
    return res.status(500).json({ error: 'خطأ في الخادم' });
  }
});

// Return the authenticated user's business row with decrypted phone
app.get('/api/rewards/offers', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const latitude = Number(req.query.latitude);
    const longitude = Number(req.query.longitude);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return res.status(400).json({ error: 'موقع المستخدم غير صالح' });
    }

    const [{ data: currentUser, error: userError }, { data: countries, error: countriesError }] = await Promise.all([
      supabase.from('users').select('countries').eq('id', userId).maybeSingle(),
      supabase.from('countries').select('name_ar, name_en'),
    ]);
    if (userError) return sendError(res, 500, 'تعذر تحديد بلد المستخدم', userError);
    if (countriesError) return sendError(res, 500, 'تعذر تحميل قائمة الدول', countriesError);
    if (!currentUser?.countries) {
      return res.json({ ok: true, radius_meters: 10000, country_required: true, offers: [] });
    }

    const countryAliases = buildCountryAliases(countries);

    const { data: offers, error } = await supabase
      .from('business_offers')
      .select('id, user_id, business_id, countries, category, product_name, business_name, original_price, offer_price, currency_symbol, discount_percent, coins_required, expires_at, description, status, is_active, store_latitude, store_longitude, business_offer_images(image_path, main_image, sort_order)')
      .eq('status', 'approved')
      .eq('is_active', true)
      .is('deleted_at', null)
      .gt('expires_at', new Date().toISOString());

    if (error) return sendError(res, 500, 'تعذر تحميل عروض الاستبدال', error);

    const validCategories = ['screen_protectors', 'cases', 'chargers', 'cables', 'headphones', 'smartwatches', 'phone_holders', 'other'];
    const requestedCategory = typeof req.query.category === 'string' && validCategories.includes(req.query.category)
      ? req.query.category
      : null;

    const sellerIds = [...new Set((offers || []).map((offer) => offer.user_id).filter(Boolean))];
    const sellerCountries = new Map();
    const sellerBusinessDetails = new Map();
    if (sellerIds.length) {
      const [{ data: sellers, error: sellersError }, { data: businessRows, error: businessError }] = await Promise.all([
        supabase
        .from('users')
        .select('id, countries')
        .in('id', sellerIds),
        supabase
          .from('businesses')
          .select('user_id, phone, address, country_code')
          .in('user_id', sellerIds),
      ]);
      if (sellersError) return sendError(res, 500, 'تعذر تحديد بلد المتاجر', sellersError);
      if (businessError) return sendError(res, 500, 'تعذر تحميل بيانات المتاجر', businessError);
      for (const seller of sellers || []) sellerCountries.set(seller.id, seller.countries);
      for (const business of businessRows || []) {
        let phone = null;
        let address = null;
        try { phone = decryptField(business.phone) || business.phone || null; } catch (error) { console.warn('Could not decrypt reward offer business phone'); }
        try { address = decryptField(business.address) || business.address || null; } catch (error) { console.warn('Could not decrypt reward offer business address'); }
        sellerBusinessDetails.set(business.user_id, {
          business_phone: phone,
          business_address: address,
          business_country_code: business.country_code || null,
        });
      }
    }

    const countryAndCategoryOffers = (offers || []).filter((offer) => !requestedCategory || offer.category === requestedCategory);
    const nearbyOffers = filterNearbyRewardOffers({
      offers: countryAndCategoryOffers,
      sellerCountries,
      countryAliases,
      userCountry: currentUser.countries,
      latitude,
      longitude,
      radiusMeters: 10000,
    }).map(({ user_id, store_latitude, store_longitude, ...offer }) => ({
      ...offer,
      store_latitude,
      store_longitude,
      ...(sellerBusinessDetails.get(user_id) || {}),
    }));

    return res.json({
      ok: true,
      radius_meters: 10000,
      offers: nearbyOffers,
    });
  } catch (error) {
    return sendError(res, 500, 'حدث خطأ أثناء تحميل العروض القريبة', error);
  }
});

app.post('/api/rewards/redeem', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    const { offerId, businessId } = req.body || {};
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    if (typeof offerId !== 'string' || typeof businessId !== 'string') {
      return res.status(400).json({ error: 'بيانات الاستبدال غير مكتملة.' });
    }

    const redemptionCode = `IMEI-REWARD-${crypto.randomUUID().replace(/-/g, '').slice(0, 18).toUpperCase()}`;
    const { data, error } = await supabase.rpc('redeem_reward_offer', {
      p_user_id: userId,
      p_offer_id: offerId,
      p_business_id: businessId,
      p_redemption_code: redemptionCode,
    });

    if (error) {
      if (error.code === 'P0001') return res.status(409).json({ error: 'رصيد النقاط لا يكفي لإتمام الاستبدال.' });
      if (error.code === 'P0002') return res.status(409).json({ error: 'العرض لم يعد متاحًا في هذا المتجر.' });
      if (error.code === '23505') return res.status(409).json({ error: 'تعذر إنشاء رمز استبدال جديد. حاول مرة أخرى.' });
      return sendError(res, 500, 'تعذر إتمام استبدال العرض', error);
    }

    return res.status(201).json({ ok: true, redemption: data });
  } catch (error) {
    return sendError(res, 500, 'حدث خطأ أثناء استبدال العرض', error);
  }
});

app.get('/api/rewards/redemptions', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data, count, error } = await supabase
      .from('reward_redemptions')
      .select('id, offer_id, redemption_code, product_name, business_name, coins_used, original_price, offer_price, currency_symbol, status, redeemed_at', { count: 'exact' })
      .eq('user_id', userId)
      .order('redeemed_at', { ascending: false })
      .limit(100);

    if (error) return sendError(res, 500, 'تعذر تحميل سجل استبدالاتك', error);
    return res.json({ ok: true, total_count: count || 0, redemptions: data || [] });
  } catch (error) {
    return sendError(res, 500, 'حدث خطأ أثناء تحميل سجل الاستبدالات', error);
  }
});

app.get('/api/business/offers', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data: business, error: businessError } = await supabase
      .from('businesses')
      .select('id')
      .eq('user_id', userId)
      .maybeSingle();

    if (businessError) return sendError(res, 500, 'تعذر التحقق من المتجر', businessError);
    if (!business) return res.status(403).json({ error: 'هذا المسار مخصص للحسابات التجارية' });

    const { data: offers, error } = await supabase
      .from('business_offers')
      .select('id, product_name, category, offer_price, original_price, currency_symbol, status, created_at, expires_at, business_offer_images(id, image_path, main_image, sort_order)')
      .eq('business_id', business.id)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (error) return sendError(res, 500, 'تعذر تحميل عروض المتجر', error);
    return res.json({ ok: true, offers: offers || [] });
  } catch (error) {
    return sendError(res, 500, 'حدث خطأ أثناء تحميل العروض', error);
  }
});

app.get('/api/business/reward-redemptions', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data: business, error: businessError } = await supabase
      .from('businesses')
      .select('id')
      .eq('user_id', userId)
      .maybeSingle();
    if (businessError) return sendError(res, 500, 'تعذر التحقق من المتجر', businessError);
    if (!business) return res.status(403).json({ error: 'هذا المسار مخصص للحسابات التجارية' });

    const requestedPage = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 20));
    const offset = (requestedPage - 1) * pageSize;
    const { data, count, error } = await supabase
      .from('reward_redemptions')
      .select('id, product_name, business_name, coins_used, original_price, offer_price, currency_symbol, status, redeemed_at', { count: 'exact' })
      .eq('business_id', business.id)
      .eq('status', 'redeemed')
      .order('redeemed_at', { ascending: false })
      .range(offset, offset + pageSize - 1);
    if (error) return sendError(res, 500, 'تعذر تحميل استبدالات المتجر', error);

    return res.json({ ok: true, total_count: count || 0, page: requestedPage, page_size: pageSize, redemptions: data || [] });
  } catch (error) {
    return sendError(res, 500, 'حدث خطأ أثناء تحميل استبدالات المتجر', error);
  }
});

app.delete('/api/business/offers/:offerId', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    const offerId = req.params.offerId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data: business, error: businessError } = await supabase
      .from('businesses')
      .select('id')
      .eq('user_id', userId)
      .maybeSingle();

    if (businessError) return sendError(res, 500, 'تعذر التحقق من المتجر', businessError);
    if (!business) return res.status(403).json({ error: 'هذا المسار مخصص للحسابات التجارية' });

    const { data: offer, error: offerError } = await supabase
      .from('business_offers')
      .select('id, business_offer_images(image_path)')
      .eq('id', offerId)
      .eq('business_id', business.id)
      .is('deleted_at', null)
      .maybeSingle();

    if (offerError) return sendError(res, 500, 'تعذر تحميل بيانات العرض', offerError);
    if (!offer) return res.status(404).json({ error: 'العرض غير موجود أو لا تملك صلاحية حذفه' });

    const imagePaths = (offer.business_offer_images || [])
      .map((image) => image.image_path)
      .filter((imagePath) => typeof imagePath === 'string' && imagePath.startsWith(`${userId}/`));

    const deletedAt = new Date().toISOString();
    const { data: deletedOffer, error: deleteError } = await supabase
      .from('business_offers')
      .update({ deleted_at: deletedAt, is_active: false, updated_at: deletedAt })
      .eq('id', offerId)
      .eq('business_id', business.id)
      .is('deleted_at', null)
      .select('id')
      .maybeSingle();

    if (deleteError) return sendError(res, 500, 'تعذر حذف العرض', deleteError);
    if (!deletedOffer) return res.status(404).json({ error: 'العرض غير موجود أو لا تملك صلاحية حذفه' });

    if (imagePaths.length) {
      const { error: storageError } = await supabase.storage.from('business-offer-images').remove(imagePaths);
      if (storageError) {
        console.error('Offer deleted but image cleanup failed:', storageError);
        return res.json({ ok: true, imagesCleanupPending: true, message: 'تم حذف العرض، وتعذر حذف بعض الصور.' });
      }
    }

    return res.json({ ok: true, message: 'تم حذف العرض وصوره بنجاح.' });
  } catch (error) {
    return sendError(res, 500, 'حدث خطأ أثناء حذف العرض', error);
  }
});

app.post('/api/business/offers', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data: business, error: businessError } = await supabase
      .from('businesses')
      .select('id, store_name')
      .eq('user_id', userId)
      .maybeSingle();

    if (businessError) return sendError(res, 500, 'تعذر التحقق من المتجر', businessError);
    if (!business) return res.status(403).json({ error: 'هذا المسار مخصص للحسابات التجارية' });

    const {
      productName, description, category, originalPrice, offerPrice,
      expiresAt, notes, imagePaths, storeLatitude, storeLongitude
    } = req.body || {};

    let currencySymbol = 'EGP';
    const { data: owner, error: ownerError } = await supabase
      .from('users')
      .select('countries')
      .eq('id', userId)
      .maybeSingle();
    if (ownerError) return sendError(res, 500, 'تعذر تحديد عملة بلد المتجر', ownerError);
    if (owner?.countries) {
      const countryName = String(owner.countries).trim();
      const { data: countryAr } = await supabase
        .from('countries')
        .select('currency_symbol')
        .ilike('name_ar', countryName)
        .maybeSingle();
      if (countryAr?.currency_symbol) {
        currencySymbol = countryAr.currency_symbol;
      } else {
        const { data: countryEn } = await supabase
          .from('countries')
          .select('currency_symbol')
          .ilike('name_en', countryName)
          .maybeSingle();
        if (countryEn?.currency_symbol) currencySymbol = countryEn.currency_symbol;
      }
    }

    const original = Number(originalPrice);
    const offer = Number(offerPrice);
    const latitude = Number(storeLatitude);
    const longitude = Number(storeLongitude);
    const imageList = Array.isArray(imagePaths) ? imagePaths : [];

    if (typeof productName !== 'string' || !productName.trim() || productName.length > 120) {
      return res.status(400).json({ error: 'اسم العرض مطلوب وبحد أقصى 120 حرفًا' });
    }
    if (typeof description !== 'string' || !description.trim() || description.length > 1500) {
      return res.status(400).json({ error: 'وصف العرض مطلوب وبحد أقصى 1500 حرف' });
    }
    if (!Number.isFinite(original) || !Number.isFinite(offer) || original <= 0 || offer <= 0 || offer >= original) {
      return res.status(400).json({ error: 'يجب أن يكون سعر العرض أقل من السعر الأصلي' });
    }
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return res.status(400).json({ error: 'يجب تحديد موقع المتجر لإرسال العرض' });
    }
    if (imageList.length < 1 || imageList.length > 5 || imageList.some((path) => typeof path !== 'string' || !path.startsWith(`${userId}/`))) {
      return res.status(400).json({ error: 'أضف من صورة إلى خمس صور مرفوعة إلى مجلد حسابك' });
    }

    const expiration = new Date(`${expiresAt}T23:59:59.999Z`);
    if (!expiresAt || Number.isNaN(expiration.getTime()) || expiration.getTime() <= Date.now()) {
      return res.status(400).json({ error: 'تاريخ انتهاء العرض يجب أن يكون في المستقبل' });
    }

    const discountPercent = Math.round(((original - offer) / original) * 100);
    const coins = pointsForDiscountPercent(discountPercent);
    if (!coins) {
      return res.status(400).json({ error: 'يجب أن تكون نسبة الخصم 1% على الأقل' });
    }
    const { data: createdOffer, error: offerError } = await supabase
      .from('business_offers')
      .insert({
        business_id: business.id,
        user_id: userId,
        countries: owner?.countries || null,
        business_name: business.store_name || '',
        product_name: productName.trim(),
        description: description.trim(),
        category: String(category || 'أخرى').trim().slice(0, 80),
        original_price: original,
        offer_price: offer,
        currency_symbol: currencySymbol,
        discount_percent: discountPercent,
        coins_required: coins,
        store_latitude: latitude,
        store_longitude: longitude,
        expires_at: expiration.toISOString(),
        notes: typeof notes === 'string' ? notes.trim().slice(0, 500) : '',
        status: 'pending',
        is_active: false,
      })
      .select('id, product_name, status, created_at')
      .single();

    if (offerError) return sendError(res, 500, 'تعذر إنشاء العرض', offerError);

    const imageRows = imageList.map((imagePath, index) => ({
      offer_id: createdOffer.id,
      image_path: imagePath,
      main_image: index === 0,
      sort_order: index,
    }));
    const { error: imagesError } = await supabase.from('business_offer_images').insert(imageRows);

    if (imagesError) {
      await supabase.from('business_offers').delete().eq('id', createdOffer.id).eq('user_id', userId);
      return sendError(res, 500, 'تعذر حفظ صور العرض', imagesError);
    }

    return res.status(201).json({ ok: true, offer: createdOffer });
  } catch (error) {
    return sendError(res, 500, 'حدث خطأ أثناء إرسال العرض', error);
  }
});

app.get('/api/businesses/me', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data, error } = await supabase
      .from('businesses')
      .select('store_name, phone, business_type, status, reason')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      console.error('/api/businesses/me supabase error:', error);
      return sendError(res, 500, 'Database error', error);
    }
    if (!data) return res.json({ ok: true, business: null });

    const out = {
      store_name: data.store_name || null,
      business_type: data.business_type || null,
      status: data.status || null,
      reason: data.reason || null,
    };
    try {
      out.phone = decryptField(data.phone);
    } catch (e) {
      out.phone = null;
    }

    return res.json({ ok: true, business: out });
  } catch (e) {
    console.error('/api/businesses/me error:', e);
    return sendError(res, 500, 'Server error', e);
  }
});

// نقطة نهاية لإعادة التوجيه إلى واتساب المالك (تفك التشفير من الخادم فقط)
// الرقم يبقى مقنعاً في الواجهة، وعند الضغط على زر واتساب يتم التوجيه عبر هذه النقطة
const whatsappRedirectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 دقيقة
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  trustProxy: TRUST_PROXY,
  handler: (req, res) => res.status(429).json({ error: 'Too many WhatsApp redirect attempts, please try later.' })
});

app.post('/api/whatsapp-redirect', verifyJwtToken, whatsappRedirectLimiter, async (req, res) => {
  try {
    const requesterId = req.user?.id;
    if (!requesterId) return res.status(401).json({ error: 'Unauthorized' });

    const { imei } = req.body || {};
    if (!imei) return res.status(400).json({ error: 'IMEI is required' });

    const imeiHash = getImeiHash(imei);
    let allReports = [];
    let reportError = null;

    if (imeiHash) {
      const result = await supabase
        .from('phone_reports')
        .not('status', 'eq', 'rejected')
        .select('id, imei, user_id, phone_number, whatsapp, finder_user_id')
        .eq('imei_hash', imeiHash)
        .order('id', { ascending: true });
      allReports = result.data || [];
      reportError = result.error;
    }

    if ((!allReports || !allReports.length) && reportError === null) {
      const legacy = await supabase
        .from('phone_reports')
        .not('status', 'eq', 'rejected')
        .select('id, imei, user_id, phone_number, whatsapp, finder_user_id')
        .order('id', { ascending: true });
      allReports = legacy.data || [];
      reportError = legacy.error;
    }

    if (reportError || !allReports || !allReports.length) {
      return res.status(404).json({ error: 'لم يتم العثور على الهاتف في البلاغات' });
    }

    const normalizedIncoming = String(imei).replace(/\D/g, '');
    let foundReport = null;
    for (const r of allReports) {
      let decrypted = null;
      try { decrypted = decryptField(r.imei); } catch (e) { }
      if (decrypted && decrypted.replace(/\D/g, '') === normalizedIncoming) {
        foundReport = r;
        break;
      }
    }

    if (!foundReport) return res.status(404).json({ error: 'لم يتم العثور على البلاغ لهذا الـ IMEI' });

    // تفويض: أي مستخدم موثق يمكنه التواصل عبر واتساب مع المالك
    // شروط: البلاغ يجب أن يكون نشطاً والواتساب مفعّلاً عند المالك
    // المالك نفسه لا يحتاج لاستخدام هذا الرابط (يمكنه رؤية رقمه مباشرة)
    const isOwner = !!foundReport.user_id && foundReport.user_id === requesterId;
    // لا نسمح للمالك بالتواصل مع نفسه
    if (isOwner) {
      return res.status(400).json({ error: 'لا يمكنك التواصل مع نفسك عبر واتساب' });
    }

    // فك تشفير رقم الواتساب/الهاتف
    let whatsappNumber = null;

    // 1) من phone_reports.phone_number
    if (!whatsappNumber && foundReport.phone_number) {
      try {
        whatsappNumber = decryptField(foundReport.phone_number);
      } catch (e) { }
    }

    // 2) من phone_reports.whatsapp
    if (!whatsappNumber && foundReport.whatsapp) {
      try {
        const v = foundReport.whatsapp;
        whatsappNumber = (typeof v === 'string' && ['1', 'true', 'yes'].includes(v.trim().toLowerCase()))
          ? whatsappNumber // whatsapp is just a boolean flag
          : decryptField(v) || v;
      } catch (e) { }
    }

    // 3) من جدول users
    if (!whatsappNumber && foundReport.user_id) {
      try {
        const { data: userRow } = await supabase.from('users').select('phone').eq('id', foundReport.user_id).maybeSingle();
        if (userRow && userRow.phone) whatsappNumber = decryptField(userRow.phone);
      } catch (e) { }
    }

    // 4) من جدول businesses
    if (!whatsappNumber && foundReport.user_id) {
      try {
        const { data: bizRow } = await supabase.from('businesses').select('phone').eq('user_id', foundReport.user_id).maybeSingle();
        if (bizRow && bizRow.phone) whatsappNumber = decryptField(bizRow.phone);
      } catch (e) { }
    }

    if (!whatsappNumber) {
      return res.status(404).json({ error: 'رقم واتساب غير متوفر' });
    }

    // تنظيف الرقم: أرقام فقط
    const cleanNumber = String(whatsappNumber).replace(/\D/g, '');
    if (!cleanNumber) {
      return res.status(404).json({ error: 'رقم واتساب غير صالح' });
    }

    // تسجيل عملية التوجيه للمراجعة
    try {
      await logAudit({
        userId: requesterId,
        action: 'whatsapp_redirect',
        resourceType: 'phone_report',
        resourceId: foundReport.id,
        details: { imei_last_4: imei.slice(-4) },
        ip: req.ip,
        userAgent: req.headers['user-agent']
      });
    } catch (e) {
      // لا نوقف العملية بسبب فشل التدقيق
    }

    // إرجاع رابط واتساب المفكوك كـ JSON (الواجهة تفتحه عبر window.open)
    return res.json({ success: true, whatsapp_url: `https://wa.me/${cleanNumber}` });
  } catch (err) {
    console.error('خطأ في /api/whatsapp-redirect/:imei:', err);
    return res.status(500).json({ error: 'خطأ في الخادم' });
  }
});

app.post('/api/get-owner-email-by-imei', verifyJwtToken, async (req, res) => {
  try {
    const requesterId = req.user?.id;
    if (!requesterId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { imei } = req.body;

    if (!imei) {
      return res.status(400).json({ error: 'IMEI is required' });
    }

    const imeiHash = getImeiHash(imei);
    let allReports = [];
    let reportError = null;

    if (imeiHash) {
      const result = await supabase
        .from('phone_reports')
        .select('id, imei, email, owner_name, user_id, finder_user_id')
        .eq('imei_hash', imeiHash)
        .order('id', { ascending: true });
      allReports = result.data || [];
      reportError = result.error;
    }

    if ((!allReports || !allReports.length) && reportError === null) {
      const legacy = await supabase
        .from('phone_reports')
        .select('id, imei, email, owner_name, user_id, finder_user_id')
        .order('id', { ascending: true });
      allReports = legacy.data || [];
      reportError = legacy.error;
    }

    if (reportError || !allReports || !allReports.length) {
      console.error('No phone_reports found. Error:', reportError);
      return res.status(404).json({ error: 'لم يتم العثور على الهاتف في البلاغات', imei });
    }

    const normalizedIncoming = imei.replace(/\D/g, '');
    let foundReport = null;
    for (const r of allReports) {
      let decrypted = null;
      try {
        decrypted = decryptField(r.imei);
      } catch (e) { }
      if (decrypted && decrypted.replace(/\D/g, '') === normalizedIncoming) {
        foundReport = r;
        break;
      }
    }

    if (!foundReport || !foundReport.email) {
      return res.status(404).json({ error: 'لم يتم العثور على البريد الإلكتروني لهذا الهاتف' });
    }

    // تفويض: فقط المالك أو الواجد المعين لنفس البلاغ.
    const isOwner = !!foundReport.user_id && foundReport.user_id === requesterId;
    const isAssignedFinder = !!foundReport.finder_user_id && foundReport.finder_user_id === requesterId;
    if (!isOwner && !isAssignedFinder) {
      return res.status(403).json({ error: 'Forbidden: not authorized to access owner email' });
    }

    let decryptedEmail = null;
    try {
      decryptedEmail = decryptField(foundReport.email) || foundReport.email;
    } catch (e) {
      decryptedEmail = foundReport.email;
    }

    let decryptedOwnerName = null;
    try {
      decryptedOwnerName = foundReport.owner_name ? (decryptField(foundReport.owner_name) || foundReport.owner_name) : null;
    } catch (e) {
      decryptedOwnerName = foundReport.owner_name || null;
    }

    return res.json({
      email: decryptedEmail,
      owner_name: decryptedOwnerName
    });
  } catch (err) {
    console.error('خطأ في جلب بريد المالك:', err);
    res.status(500).json({ error: 'خطأ في الخادم' });
  }
});

// نقطة نهاية لجلب تفاصيل المالك (دور، حالة واتساب، ورقم واتساب مفكوك التشفير) بناءً على IMEI
app.post('/api/get-owner-details-by-imei', verifyJwtToken, async (req, res) => {
  try {
    const requesterId = req.user?.id;
    if (!requesterId) return res.status(401).json({ error: 'Unauthorized' });

    const { imei } = req.body;
    if (!imei) return res.status(400).json({ error: 'IMEI is required' });

    console.log('/api/get-owner-details-by-imei called by', requesterId, 'imei:', imei);
    const imeiHash = getImeiHash(imei);
    let allReports = [];
    let reportError = null;

    if (imeiHash) {
      const result = await supabase
        .from('phone_reports')
        .not('status', 'eq', 'rejected')
        .select('id, imei, user_id, phone_number, email, whatsapp, owner_name, finder_user_id')
        .eq('imei_hash', imeiHash)
        .order('id', { ascending: true });
      allReports = result.data || [];
      reportError = result.error;
    }

    if ((!allReports || !allReports.length) && reportError === null) {
      const legacy = await supabase
        .from('phone_reports')
        .not('status', 'eq', 'rejected')
        .select('id, imei, user_id, phone_number, email, whatsapp, owner_name, finder_user_id')
        .order('id', { ascending: true });
      allReports = legacy.data || [];
      reportError = legacy.error;
    }

    if (reportError || !allReports || !allReports.length) {
      return res.status(404).json({ error: 'لم يتم العثور على الهاتف في البلاغات', imei });
    }

    const normalizedIncoming = String(imei).replace(/\D/g, '');
    console.log('Looking for normalized IMEI:', normalizedIncoming, 'among', (allReports || []).length, 'reports');
    let foundReport = null;
    for (const r of allReports) {
      let decrypted = null;
      try {
        decrypted = decryptField(r.imei);
      } catch (e) { }
      if (decrypted && decrypted.replace(/\D/g, '') === normalizedIncoming) {
        foundReport = r;
        break;
      }
    }

    if (!foundReport) return res.status(404).json({ error: 'لم يتم العثور على البلاغ لهذا الـ IMEI' });

    // ✅ SECURITY: طباعة الحقول الكاملة (بما فيها email) تقتصر على وضع التطوير فقط
    if (process.env.NODE_ENV !== 'production') {
      console.log('Matched report:', { id: foundReport.id, user_id: foundReport.user_id, email: foundReport.email });
    } else {
      console.log('Matched report id:', foundReport.id);
    }

    const ownerId = foundReport.user_id;

    // Configure response defaults
    let role = null;
    let whatsappEnabled = false;
    let whatsappNumber = null;

    // 1) Always try to fetch owner row to obtain the canonical `role`
    let fetchedUserRow = null;
    try {
      if (ownerId) {
        const { data: userRow, error: userErr } = await supabase.from('users').select('role, phone').eq('id', ownerId).maybeSingle();
        fetchedUserRow = userRow || null;
        if (userErr) {
          console.error('Error fetching users row for ownerId', ownerId, userErr);
        } else if (fetchedUserRow) {
          role = fetchedUserRow.role ? String(fetchedUserRow.role).trim() : null;
          // Note: `users.whatsapp_enabled` column may not exist; prefer report/business flags
          // Keep user phone as fallback if phone_reports doesn't have a number
          try {
            const decryptedUserPhone = decryptField(fetchedUserRow.phone);
            if (decryptedUserPhone) {
              // do not override phone_reports value if present — this is fallback
              if (!whatsappNumber) whatsappNumber = decryptedUserPhone;
            }
          } catch (e) {
            // Ignore decryption failure here; we'll try other sources
            if (!whatsappNumber && fetchedUserRow.phone) whatsappNumber = fetchedUserRow.phone;
          }
        }
      }
    } catch (e) {
      console.error('Error while fetching owner user row:', e);
    }

    // 2) Prefer phone_reports.phone_number (decrypted) as primary WhatsApp number
    try {
      if (foundReport.phone_number) {
        console.log('Found phone_number in phone_reports (raw):', foundReport.phone_number);
        try {
          const fromReport = decryptField(foundReport.phone_number);
          console.log('Decrypted phone_number from phone_reports:', fromReport);
          whatsappNumber = fromReport || normalizeDecrypted(foundReport.phone_number) || whatsappNumber;
        } catch (dErr) {
          console.error('Failed to decrypt phone_reports.phone_number, using raw value if it looks valid:', dErr?.message || dErr);
          if (/^\+?\d+$/.test(String(foundReport.phone_number))) whatsappNumber = String(foundReport.phone_number);
        }

        // If the report row explicitly contains a whatsapp flag, honor it
        if (typeof foundReport.whatsapp !== 'undefined') {
          const v = foundReport.whatsapp;
          whatsappEnabled = typeof v === 'string'
            ? ['1', 'true', 'yes'].includes(String(v).trim().toLowerCase())
            : !!v;
        } else if (typeof foundReport.whatsapp_enabled !== 'undefined') {
          const v = foundReport.whatsapp_enabled;
          whatsappEnabled = typeof v === 'string'
            ? ['1', 'true', 'yes'].includes(String(v).trim().toLowerCase())
            : !!v;
        }
      }
    } catch (e) {
      console.error('Error while processing phone_reports.phone_number:', e);
    }

    // 3) If still no number, fallback to businesses table
    let fetchedBizRow = null;
    if (!whatsappNumber && ownerId) {
      try {
        const { data: bizRow, error: bizErr } = await supabase.from('businesses').select('phone, whatsapp_enabled, store_name').eq('user_id', ownerId).maybeSingle();
        fetchedBizRow = bizRow || null;
        if (bizErr) {
          console.error('Error fetching businesses row for ownerId', ownerId, bizErr);
        } else if (fetchedBizRow) {
          try {
            const decryptedBizPhone = decryptField(fetchedBizRow.phone);
            if (decryptedBizPhone) whatsappNumber = decryptedBizPhone;
            else if (fetchedBizRow.phone) whatsappNumber = fetchedBizRow.phone;
          } catch (e) {
            if (fetchedBizRow.phone) whatsappNumber = fetchedBizRow.phone;
          }
          if (!whatsappEnabled && typeof fetchedBizRow.whatsapp_enabled !== 'undefined') {
            const v = fetchedBizRow.whatsapp_enabled;
            whatsappEnabled = typeof v === 'string'
              ? ['1', 'true', 'yes'].includes(String(v).trim().toLowerCase())
              : !!v;
          }
        }
      } catch (e) {
        console.error('Error while checking businesses table:', e);
      }
    }

    // 4) If role still missing, infer a convincing role for the UI: prefer business then gold_user when phone exists
    try {
      if (!role) {
        if (fetchedBizRow) {
          role = 'gold_business';
        } else if (fetchedUserRow && (whatsappNumber || fetchedUserRow.phone)) {
          role = 'gold_user';
        }
      }
    } catch (e) {
      // ignore
    }

    // If we have a WhatsApp number and the owner role is privileged, but no explicit whatsapp flag,
    // be permissive so the UI can offer the WhatsApp contact (prevents UX breakage).
    try {
      const roleLower = role ? String(role).toLowerCase() : '';
      if (whatsappNumber && !whatsappEnabled && (roleLower.includes('gold') || roleLower.includes('business') || roleLower.includes('user'))) {
        whatsappEnabled = true;
      }
    } catch (e) {
      // ignore
    }

    // إخفاء رقم واتساب قبل الإرجاع لحماية الخصوصية
    const maskedWhatsappNumber = maskWhatsAppNumber(whatsappNumber);
    console.log('Responding from /api/get-owner-details-by-imei with', { role, whatsapp_enabled: !!whatsappEnabled, whatsapp_number: '***masked***' });
    return res.json({ role, whatsapp_enabled: !!whatsappEnabled, whatsapp_number: maskedWhatsappNumber });
  } catch (err) {
    console.error('خطأ في /api/get-owner-details-by-imei:', err);
    return res.status(500).json({ error: 'خطأ في الخادم' });
  }
});

// نقطة نهاية لجلب الهواتف المسجلة للمستخدم الحالي مع فك تشفير IMEI
app.get('/api/user-phones', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;

    // التحقق من التخويل: يمكن فقط للمستخدم رؤية هواتفه الخاصة
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized: No user ID' });
    }

    // دالة مساعدة لفك التشفير الآمن
    const safeDecryptImei = (value) => {  // ✅ صحيح في JavaScript
      if (!value) return '';
      try {
        const decrypted = decryptField(value);
        return decrypted || String(value);
      } catch (e) {
        return String(value);
      }
    };

    // جلب الهواتف التي يملكها المستخدم الحالي فقط (استبعاد المنقولة والمن بيعها)
    const { data: phones, error } = await supabase
      .from('registered_phones')
      .select('id, imei, imei_hash, phone_type, registration_date, last_confirmed_at, status, user_id')
      .eq('user_id', userId)
      .not('status', 'in', '(rejected,transferred)'); // استبعاد الهواتف المرفوضة والمنقولة من قائمة المالك السابق

    if (error) throw error;

    // جلب البلاغات النشطة للمستخدم للتحقق منها
    const { data: reports, error: reportsError } = await supabase
      .from('phone_reports')
      .select('imei, user_id, status')
      .eq('user_id', userId)
      .eq('status', 'active');

    if (reportsError) throw reportsError;

    // إنشاء خريطة سريعة للبحث في البلاغات
    const reportsMap = new Map();
    if (reports && reports.length > 0) {
      for (const report of reports) {
        const decryptedImei = safeDecryptImei(report.imei);
        if (decryptedImei) {
          reportsMap.set(decryptedImei, true);
        }
      }
    }

    // تطبيق دورة التأكيد على السيرفر قبل إرسال القائمة للواجهة.
    const lifecyclePhones = await Promise.all((phones || []).map(expireUnconfirmedPhone));

    // معالجة البيانات: فك التشفير مرة واحدة فقط لكل هاتف
    const processedPhones = lifecyclePhones.map(({ phone, schedule }) => {
      const decryptedImei = safeDecryptImei(phone.imei);
      const maskedImei = decryptedImei
        ? decryptedImei.substring(0, 4) + '*******' + decryptedImei.slice(-4)
        : 'غير متوفر';

      const encryptedImei = encryptAES(decryptedImei || '');

      // البحث في الخريطة بدلاً من التكرار
      const hasActiveReport = reportsMap.has(decryptedImei);

      return {
        id: phone.id,
        phone_type: phone.phone_type || 'غير محدد',
        registration_date: phone.registration_date,
        last_confirmed_at: phone.last_confirmed_at,
        status: phone.status,
        needsConfirmation: schedule.needsConfirmation && !schedule.expired,
        confirmationDueAt: schedule.confirmationDueAt?.toISOString() || null,
        ownershipExpiresAt: schedule.ownershipExpiresAt?.toISOString() || null,
        // هذا endpoint محمي ويعيد هواتف المستخدم الحالي فقط.
        imei: decryptedImei,
        imei_encrypted: encryptedImei,
        imei_masked: maskedImei,
        hasActiveReport: hasActiveReport
      };
    });

    return res.json({ success: true, data: processedPhones });
  } catch (error) {
    console.error('Error fetching user phones:', error);
    return sendError(res, 500, 'حدث خطأ في الخادم', error, { success: false });
  }
});

app.get('/api/user-phones/:id/imei', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data: phone, error } = await supabase
      .from('registered_phones')
      .select('imei')
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) throw error;
    if (!phone) return res.status(404).json({ error: 'Phone not found' });

    const imei = decryptField(phone.imei) || '';
    return res.json({ imei: normalizeDigitsOnly(imei) });
  } catch (error) {
    console.error('Error fetching user phone IMEI:', error);
    return sendError(res, 500, 'حدث خطأ في الخادم', error);
  }
});


// نقطة نهاية للتحقق من كلمة مرور البلاغ ومن ثم حل البلاغ بنفس النداء
app.post('/api/verify-and-resolve-report', verifyJwtToken, async (req, res) => {
  const { reportId, password } = req.body;
  const userId = req.user.id;

  if (!reportId || !password) {
    return res.status(400).json({ success: false, error: 'reportId and password are required' });
  }

  try {
    console.log('/api/verify-and-resolve-report called by user:', userId, 'reportId:', reportId);
    console.log('Request body keys:', Object.keys(req.body));
    // جلب البلاغ للتأكد من ملكيته وحالته
    const { data: reports, error: fetchError } = await supabase
      .from('phone_reports')
      .select('id, user_id, status, password')
      .eq('id', reportId)
      .limit(1);

    if (fetchError) console.error('supabase fetchError for report:', fetchError);
    if (fetchError) throw fetchError;
    const report = reports && reports[0];
    console.log('Fetched report:', !!report, report ? { id: report.id, user_id: report.user_id, status: report.status, passwordExists: !!report.password } : null);
    if (!report) return res.status(404).json({ success: false, error: 'Report not found' });
    if (report.user_id !== userId) {
      try {
        await logAudit({
          userId: req.user?.id || null,
          action: 'forbidden_access',
          resourceType: 'phone_report',
          resourceId: report?.id || null,
          details: { reason: 'Not authorized' },
          ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
          userAgent: req.headers['user-agent'] || null,
          status: 'failed',
          errorMessage: 'Not authorized'
        });
      } catch (e) {
        console.warn('/api/verify-and-resolve-report forbidden audit failed:', e?.message || e);
      }
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }
    if (report.status !== 'active') return res.status(400).json({ success: false, error: 'Report not active' });

    const passwordMatched = report.password
      ? await bcrypt.compare(String(password), String(report.password))
      : false;
    if (!passwordMatched) {
      console.warn('Password mismatch for report:', reportId);
      try {
        await logAudit({
          userId: req.user?.id || null,
          action: 'update_report_status',
          resourceType: 'phone_report',
          resourceId: report?.id || null,
          details: { reason: 'Wrong Password' },
          ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
          userAgent: req.headers['user-agent'] || null,
          status: 'failed',
          errorMessage: 'Wrong Password'
        });
      } catch (e) {
        console.warn('/api/verify-and-resolve-report wrong-password audit failed:', e?.message || e);
      }
      return res.status(401).json({ success: false, error: 'Invalid password' });
    }

    // قم بحل البلاغ (تغيير الحالة إلى resolved)
    const { data: updateData, error: updateError } = await supabase
      .from('phone_reports')
      .update({ status: 'resolved' })
      .eq('id', reportId)
      .select();
    if (updateError) {
      console.error('supabase updateError resolving report:', updateError);
      throw updateError;
    }
    console.log('Report update result:', updateData);

    // 📝 Audit Log: Record report verification and resolution
    await logAudit({
      userId: userId,
      action: 'verify_and_resolve_report',
      resourceType: 'phone_report',
      resourceId: reportId,
      oldValues: { status: 'active' },
      newValues: { status: 'resolved' },
      ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
      userAgent: req.headers['user-agent'] || null,
      status: 'success'
    });

    res.json({ success: true, message: 'Report verified and resolved' });
  } catch (error) {
    console.error('Error in /api/verify-and-resolve-report:', error);
    return sendError(res, 500, 'حدث خطأ في الخادم', error, { success: false });
  }
});

// Endpoint: تغيير رقم الهاتف للمستخدم (يتطلب تحقق بالـ last6 وكلمة المرور)
app.post('/api/change-phone', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized' });

    const { newPhone, last6, password } = req.body || {};
    if (!newPhone || !last6 || !password) {
      return res.status(400).json({ success: false, error: 'phone_change_required_fields' });
    }

    // جلب صف التطبيق للمستخدم
    const { data: userRow, error: userErr } = await supabase.from('users').select('*').eq('id', userId).maybeSingle();
    if (userErr) {
      console.error('/api/change-phone users fetch error', userErr);
      return sendError(res, 500, 'Failed to fetch user data', userErr);
    }
    if (!userRow) return res.status(404).json({ success: false, error: 'User record not found' });

    // التحقق من last6
    const storedLast6Raw = decryptField(userRow.id_last6) || '';
    const storedLast6Digits = String(storedLast6Raw).replace(/\D/g, '');
    const providedLast6 = String(last6 || '').replace(/\D/g, '');
    if (!providedLast6 || providedLast6.length !== 6) {
      return res.status(400).json({ success: false, error: 'phone_change_invalid_last6' });
    }
    if (!storedLast6Digits || !storedLast6Digits.endsWith(providedLast6) && storedLast6Digits !== providedLast6) {
      return res.status(403).json({ success: false, error: 'phone_change_last6_mismatch' });
    }

    // تحقق من كلمة المرور عن طريق إعادة التوثيق عبر Supabase Auth
    // Prefer authenticated token email; fall back to decrypted stored email if token lacks it
    let email = null;
    if (req.user && req.user.email) {
      email = req.user.email;
    } else if (userRow && userRow.email) {
      try {
        email = decryptField(userRow.email) || null;
      } catch (e) {
        console.warn('/api/change-phone failed to decrypt stored email, falling back to raw value');
        email = userRow.email || null;
      }
    }
    if (!email) return res.status(400).json({ success: false, error: 'User email not available for password verification' });

    // استدعاء نقطة الدخول الخاصة بـ Supabase Auth للتحقق من كلمة المرور
    const authUrlBase = SUPABASE_URL ? SUPABASE_URL.replace(/\/$/, '') : null;
    if (!authUrlBase || !SUPABASE_KEY) return sendError(res, 500, 'Server not configured for auth operations');

    const verifyResp = await fetch(`${authUrlBase}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`
      },
      body: JSON.stringify({ email, password })
    });

    if (!verifyResp.ok) {
      const txt = await verifyResp.text();
      // Mask email for safe logging
      const maskEmail = (e) => {
        try {
          if (!e) return 'unknown';
          const parts = String(e).split('@');
          if (parts.length !== 2) return String(e).replace(/.(?=.{2})/g, '*');
          const name = parts[0];
          const domain = parts[1];
          const visible = name.length > 2 ? name.slice(0, 2) + '...' : name.charAt(0) + '...';
          return `${visible}@${domain}`;
        } catch (e) { return 'masked'; }
      };

      console.warn('/api/change-phone password verification failed', { status: verifyResp.status, email: maskEmail(email), body: txt });

      // Try to surface the auth service message when helpful (development), otherwise generic
      const clientMsg = 'phone_change_password_incorrect';

      // Use the upstream status when it's a 4xx to reflect client error
      const statusToReturn = verifyResp.status && verifyResp.status >= 400 && verifyResp.status < 500 ? verifyResp.status : 401;
      try {
        await logAudit({
          userId: req.user?.id || null,
          action: 'update_phone',
          resourceType: 'registered_phone',
          resourceId: null,
          details: { reason: clientMsg || 'Wrong Password' },
          ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
          userAgent: req.headers['user-agent'] || null,
          status: 'failed',
          errorMessage: clientMsg || 'Wrong Password'
        });
      } catch (e) {
        console.warn('/api/change-phone wrong-password audit failed:', e?.message || e);
      }
      return res.status(statusToReturn).json({ success: false, error: clientMsg });
    }

    // تشفير رقم الهاتف الجديد
    const currentPhone = decryptField(userRow.phone);
    if (currentPhone && String(currentPhone).trim() === String(newPhone).trim()) {
      return res.json({ success: true, message: 'No changes detected' });
    }

    // تشفير رقم الهاتف الجديد
    const encPhone = encryptObject(newPhone);
    const encPhoneJson = encPhone ? JSON.stringify(encPhone) : null;

    // تحديث جدول users
    const { data: updatedUser, error: updateUserErr } = await supabase.from('users').update({ phone: encPhoneJson }).eq('id', userId).select();
    if (updateUserErr) {
      console.error('/api/change-phone update users error', updateUserErr);
      return sendError(res, 500, 'Failed to update user phone', updateUserErr);
    }

    // تحديث جدول businesses إن وجد
    const { data: businessRow, error: businessErr } = await supabase.from('businesses').select('id').eq('user_id', userId).maybeSingle();
    if (businessErr) console.warn('/api/change-phone fetch business error', businessErr);
    if (businessRow) {
      const { error: updateBusinessErr } = await supabase.from('businesses').update({ phone: encPhoneJson }).eq('user_id', userId);
      if (updateBusinessErr) console.error('/api/change-phone update businesses error', updateBusinessErr);
    }

    // تحديث phone_reports حيث user_id = current user
    try {
      const { error: updateReportsErr } = await supabase.from('phone_reports').update({ phone_number: encPhoneJson }).eq('user_id', userId);
      if (updateReportsErr) console.error('/api/change-phone update phone_reports error', updateReportsErr);
    } catch (e) {
      console.error('/api/change-phone update phone_reports exception', e);
    }

    // تحديث registered_phones حيث user_id = current user
    try {
      const { error: updateRegErr } = await supabase.from('registered_phones').update({ phone_number: encPhoneJson }).eq('user_id', userId);
      if (updateRegErr) console.error('/api/change-phone update registered_phones error', updateRegErr);
    } catch (e) {
      console.error('/api/change-phone update registered_phones exception', e);
    }

    // سجل عملية التدقيق
    await logAudit({
      userId,
      action: 'update_phone',
      resourceType: 'registered_phone',
      resourceId: userId,
      oldValues: { phone: currentPhone },
      newValues: { phone: newPhone },
      details: { route: '/api/change-phone' },
      ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
      userAgent: req.headers['user-agent'] || null,
      status: 'success'
    });

    return res.json({ success: true, message: 'Phone updated' });
  } catch (err) {
    console.error('/api/change-phone error', err);
    return sendError(res, 500, 'Server error', err);
  }
});

app.get('/api/rejected-account-profile', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data: userRow, error } = await supabase
      .from('users')
      .select('id, email, full_name, phone, country_code, id_last6, status')
      .eq('id', userId)
      .maybeSingle();
    if (error) throw error;
    if (!userRow) return res.status(404).json({ error: 'User not found' });
    if (userRow.status !== 'rejected') return res.json({ profile: null });

    const { data: rejectionNotice, error: noticeError } = await supabase
      .from('notifications')
      .select('body')
      .eq('user_id', userId)
      .eq('type', 'user_rejected')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (noticeError) console.warn('/api/rejected-account-profile notification lookup failed', noticeError);

    const noticeBody = String(rejectionNotice?.body || '').trim();
    const reasonMatch = noticeBody.match(/(?:Reason:\s*|السبب:\s*)([\s\S]*)$/i);
    return res.json({
      profile: {
        id: userRow.id,
        status: userRow.status,
        email: userRow.email || req.user.email || '',
        full_name: decryptField(userRow.full_name) || '',
        phone: decryptField(userRow.phone) || '',
        country_code: userRow.country_code || '+20',
        id_last6: decryptField(userRow.id_last6) || '',
        rejection_reason: reasonMatch?.[1]?.trim() || noticeBody
      }
    });
  } catch (error) {
    console.error('/api/rejected-account-profile error:', error);
    return sendError(res, 500, 'Failed to load rejected account details', error);
  }
});

app.post('/api/resubmit-rejected-account', verifyJwtToken, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized' });

    const email = String(req.body?.email || '').trim().toLowerCase();
    const fullName = String(req.body?.full_name || '').trim().replace(/\s+/g, ' ');
    const phone = String(req.body?.phone || '').replace(/\D/g, '');
    const countryCode = `+${String(req.body?.country_code || '').replace(/\D/g, '')}`;
    const idLast6 = String(req.body?.id_last6 || '').replace(/\D/g, '');

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'invalid_email' });
    }
    if (fullName.split(/\s+/).filter(Boolean).length < 4) {
      return res.status(400).json({ success: false, error: 'full_name_must_have_four_parts' });
    }
    if (phone.length < 6 || phone.length > 15 || countryCode === '+') {
      return res.status(400).json({ success: false, error: 'invalid_phone_or_country_code' });
    }
    if (idLast6.length !== 6) {
      return res.status(400).json({ success: false, error: 'id_last6_must_be_six_digits' });
    }

    const { data: userRow, error: fetchError } = await supabase
      .from('users')
      .select('id, email, status')
      .eq('id', userId)
      .maybeSingle();
    if (fetchError) throw fetchError;
    if (!userRow) return res.status(404).json({ success: false, error: 'User not found' });
    if (userRow.status !== 'rejected') {
      return res.status(409).json({ success: false, error: 'account_is_not_rejected' });
    }

    const { error: authUpdateError } = await supabase.auth.admin.updateUserById(userId, {
      email,
      email_confirm: true
    });
    if (authUpdateError) {
      return res.status(400).json({ success: false, error: authUpdateError.message || 'failed_to_update_email' });
    }

    const encryptedFields = {
      full_name: JSON.stringify(encryptObject(fullName)),
      phone: JSON.stringify(encryptObject(phone)),
      id_last6: JSON.stringify(encryptObject(idLast6))
    };
    const { data: updatedUser, error: updateError } = await supabase
      .from('users')
      .update({
        email,
        ...encryptedFields,
        country_code: countryCode,
        status: 'pending'
      })
      .eq('id', userId)
      .select('id, status')
      .maybeSingle();

    if (updateError || !updatedUser) {
      try {
        if (userRow.email) await supabase.auth.admin.updateUserById(userId, { email: userRow.email, email_confirm: true });
      } catch (rollbackError) {
        console.error('/api/resubmit-rejected-account auth email rollback failed:', rollbackError);
      }
      if (updateError) throw updateError;
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    try {
      await logAudit({
        userId,
        action: 'resubmit_rejected_account',
        resourceType: 'user',
        resourceId: userId,
        newValues: { email, status: 'pending' },
        ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
        userAgent: req.headers['user-agent'] || null,
        status: 'success'
      });
    } catch (auditError) {
      console.warn('/api/resubmit-rejected-account audit failed:', auditError);
    }

    return res.json({ success: true, status: updatedUser.status });
  } catch (error) {
    console.error('/api/resubmit-rejected-account error:', error);
    return sendError(res, 500, 'Failed to resubmit account for review', error, { success: false });
  }
});

// نقطة نهاية لإعادة تعيين كلمة مرور الهاتف المسجل
app.post('/api/reset-phone-password', verifyJwtToken, async (req, res) => {
  const { imei, currentPassword, newPassword } = req.body;
  const userId = req.user.id;

  // ✅ Ownership verification: فقط مالك الهاتف يمكنه إعادة تعيين كلمة المرور
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!imei || !currentPassword || !newPassword) {
    return res.status(400).json({ error: 'IMEI, current password and new password are required' });
  }

  try {
    // Rate limit check (per requesting user/IP)
    const userKey = req.user && req.user.id ? `uid:${req.user.id}` : `ip:${req.ip}`;
    const blocked = checkAuthBlocked(userKey);
    if (blocked.blocked) {
      const retryAfter = Math.ceil((blocked.retryAfterMs || 0) / 1000);
      try {
        await logAudit({
          userId: req.user?.id || null,
          action: 'rate_limit_exceeded',
          resourceType: 'registered_phone',
          resourceId: null,
          details: { reason: 'Rate limit exceeded', retryAfter },
          ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
          userAgent: req.headers['user-agent'] || null,
          status: 'failed',
          errorMessage: 'Rate limit exceeded'
        });
      } catch (e) {
        console.warn('/api/reset-phone-password rate-limit audit failed:', e?.message || e);
      }
      return res.status(429).json({ error: 'Rate limit exceeded', retryAfter });
    }

    // 1. جلب جميع هواتف المستخدم
    const { data: userPhones, error: fetchError } = await supabase
      .from('registered_phones')
      .select('id, imei, password, user_id, email, registration_date, created_at')
      .eq('user_id', userId);

    if (fetchError) throw fetchError;

    // 2. البحث عن الهاتف المطابق عبر IMEI بعد التطبيع (digits only)
    const normalizedIncomingImei = normalizeDigitsOnly(imei);
    const matchingUserPhones = (userPhones || []).filter((p) => {
      const storedImei = decryptField(p.imei);
      return normalizeDigitsOnly(storedImei) === normalizedIncomingImei;
    });
    matchingUserPhones.sort((left, right) => {
      const leftDate = Date.parse(left.registration_date || left.created_at || '') || 0;
      const rightDate = Date.parse(right.registration_date || right.created_at || '') || 0;
      return rightDate - leftDate || Number(right.id || 0) - Number(left.id || 0);
    });
    const targetPhone = matchingUserPhones[0] || null;

    if (!targetPhone) {
      // Record failed attempt (possible probing)
      recordAuthFailure(userKey);
      return res.status(404).json({ error: 'Phone not found for this user' });
    }

    // 3. تحقق ملكية إضافي: user_id + email (إن وجد) + كلمة المرور الحالية
    if (targetPhone.user_id !== userId) {
      recordAuthFailure(userKey);
      try {
        await logAudit({
          userId: req.user?.id || null,
          action: 'forbidden_access',
          resourceType: 'registered_phone',
          resourceId: targetPhone?.id || null,
          details: { reason: 'Not authorized for this phone' },
          ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
          userAgent: req.headers['user-agent'] || null,
          status: 'failed',
          errorMessage: 'Not authorized for this phone'
        });
      } catch (e) {
        console.warn('/api/reset-phone-password forbidden audit failed:', e?.message || e);
      }
      return res.status(403).json({ error: 'Not authorized for this phone' });
    }

    if (targetPhone.email && req.user?.email) {
      const storedEmail = normalizeTextForCompare(decryptField(targetPhone.email));
      const requesterEmail = normalizeTextForCompare(req.user.email);
      if (storedEmail && requesterEmail && storedEmail !== requesterEmail) {
        recordAuthFailure(userKey);
        return res.status(403).json({ error: 'Identity verification failed' });
      }
    }

    const currentPasswordMatched = targetPhone.password
      ? await bcrypt.compare(String(currentPassword), String(targetPhone.password))
      : false;
    if (!currentPasswordMatched) {
      recordAuthFailure(userKey);
      try {
        await logAudit({
          userId: req.user?.id || null,
          action: 'reset_registered_phone_password',
          resourceType: 'registered_phone',
          resourceId: targetPhone?.id || null,
          details: { reason: 'Wrong Password', imei_last_4: String(imei || '').slice(-4) },
          ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
          userAgent: req.headers['user-agent'] || null,
          status: 'failed',
          errorMessage: 'Wrong Password'
        });
      } catch (e) {
        console.warn('/api/reset-phone-password wrong-password audit failed:', e?.message || e);
      }
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    // منع إعادة تعيين نفس كلمة المرور الحالية
    const sameAsOldPassword = targetPhone.password
      ? await bcrypt.compare(String(newPassword), String(targetPhone.password))
      : false;
    if (sameAsOldPassword) {
      return res.status(400).json({ error: 'New password must be different from current password' });
    }

    // 4. تحديث كلمة المرور (bcrypt) بنفس آلية القديمة
    const hashedPassword = await hashPasswordForStorage(newPassword);

    const { error: updateError } = await supabase
      .from('registered_phones')
      .update({ password: hashedPassword })
      .eq('id', targetPhone.id);

    if (updateError) throw updateError;

    // success: clear any recorded failures for this user
    clearAuthFailures(userKey);

    // 📝 Audit Log: Record password reset
    await logAudit({
      userId: userId,
      action: 'reset_phone_password',
      resourceType: 'registered_phone',
      resourceId: targetPhone.id,
      details: { imei_last_4: imei.slice(-4) },
      ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
      userAgent: req.headers['user-agent'] || null,
      status: 'success'
    });

    res.json({ success: true, message: 'Password updated successfully' });

  } catch (error) {
    console.error('Error resetting phone password:', error);
    return sendError(res, 500, 'حدث خطأ في الخادم', error);
  }
});

// --- نقاط نهاية تسجيل الهاتف ---

// دالة التحقق من حد التسجيل (Rate Limiting)
const checkRegisterLimit = async (userId, consumeBonusOnLimit = false) => {
  try {
    // 1. جلب أحدث دفع من جدول ads_payment
    const { data: latestPayment, error: paymentError } = await supabase
      .from('ads_payment')
      .select('type, is_paid, user_id, payment_date')
      .eq('user_id', userId)
      .eq('is_paid', true)
      .in('type', ['gold_business', 'silver_business'])
      .not('payment_date', 'is', null)
      .or('transaction.is.null,transaction.neq.package_publish')
      .gt('expires_at', new Date().toISOString())
      .order('payment_date', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (paymentError) {
      console.error('Payment query error:', paymentError);
      throw paymentError;
    }

    let userType = 'free_user';
    // try to infer a sensible default from the users.role when possible
    try {
      const { data: userRec, error: userErr } = await supabase
        .from('users')
        .select('role')
        .eq('id', userId)
        .maybeSingle();
      if (!userErr && userRec && typeof userRec.role === 'string' && userRec.role.toLowerCase().includes('business')) {
        userType = 'free_business';
      }
    } catch (e) {
      console.warn('checkRegisterLimit: failed to read user role, using default free_user', e);
    }

    // If a latest payment exists, prefer its type (keeps upgrade logic intact)
    if (latestPayment && latestPayment.type) {
      userType = latestPayment.type;
    }

    console.log('نوع المستخدم بعد التحقق:', userType);

    // 2. جلب تفاصيل الخطة بناءً على type
    const { data: planData, error: planError } = await supabase
      .from('plans')
      .select('*')
      .eq('type', userType)
      .maybeSingle();

    if (planError || !planData) {
      console.error('Plan query error:', planError);
      throw new Error('لم يتم العثور على تفاصيل الخطة لهذا النوع');
    }

    await refreshPromoQuotaCycle(userId, userType, null);

    // 3. جلب الاستخدام الحالي
    const { data: usageData, error: usageError } = await supabase
      .from('users_plans')
      .select('id, user_id, used_register_phone')
      .eq('user_id', userId)
      .maybeSingle();

    if (usageError) {
      // إذا لم يوجد سجل، قم بإنشاء سجل جديد
      if (usageError.code === 'PGRST116') {
        // Determine role for users_plans from users.role (free_user or free_business)
        let roleToInsert = 'free_user';
        try {
          const { data: urec, error: uerr } = await supabase.from('users').select('role').eq('id', userId).maybeSingle();
          if (!uerr && urec && typeof urec.role === 'string' && urec.role.toLowerCase().includes('business')) roleToInsert = 'free_business';
        } catch (e) {
          console.warn('checkRegisterLimit: failed to read user role for users_plans insert, defaulting to free_user', e);
        }

        console.log('checkRegisterLimit: inserting users_plans for user', userId, 'resolved roleToInsert=', roleToInsert);
        try {
          const { data: urecCheck, error: urecErr } = await supabase.from('users').select('role').eq('id', userId).maybeSingle();
          console.log('checkRegisterLimit: users table lookup for users_plans insert', { userId, urec: urecCheck, urecErr: urecErr ? String(urecErr) : null });
        } catch (e) {
          console.warn('checkRegisterLimit: users lookup failed before insert', e);
        }

        const { data: insertData, error: insertError } = await supabase
          .from('users_plans')
          .insert({
            id: userId,
            user_id: userId,
            role: roleToInsert,
            used_register_phone: 0
          })
          .select()
          .maybeSingle();

        if (insertError) {
          throw new Error('حدث خطأ في تهيئة بيانات الخطة الخاصة بك');
        }
        return { canRegister: true, limit: parseInt(planData.register_phone_limit), currentUsage: 0, isLastUsage: false, bonusAvailable: false, offerCost: Number(planData.price_offer || 0), remainingBonus: 0 };
      }
      throw usageError;
    }

    const currentUsage = usageData.used_register_phone || 0;
    const limit = parseInt(planData.register_phone_limit);
    const isLastUsage = currentUsage >= limit - 1;

    if (currentUsage >= limit) {
      const offerCost = Number(planData.price_offer || 0);
      let bonusAvailable = false;
      let remainingBonus = 0;
      let lastBonusId = null;

      if (offerCost > 0) {
        const { data: lastBonus, error: bonusError } = await supabase
          .from('ads_payment')
          .select('id, bonus_offer, payment_status, is_paid')
          .eq('user_id', userId)
          .eq('transaction', 'bonus_add')
          .eq('is_paid', true)
          .order('payment_date', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (!bonusError && lastBonus) {
          const amount = Number(lastBonus.bonus_offer || 0);
          bonusAvailable = amount >= offerCost;
          remainingBonus = amount;
          lastBonusId = lastBonus.id;
        }
      }

      if (consumeBonusOnLimit && bonusAvailable && lastBonusId) {
        const newBonusValue = Number(remainingBonus) - offerCost;
        const { error: updateErr } = await supabase
          .from('ads_payment')
          .update({
            bonus_offer: newBonusValue,
            payment_date: new Date().toISOString(),
            is_paid: true,
            payment_status: 'paid',
            transaction: 'bonus_add',
            Actual_bonus: remainingBonus
          })
          .eq('id', lastBonusId);

        if (!updateErr) {
          return {
            canRegister: true,
            limit,
            currentUsage,
            isLastUsage: false,
            usedBonus: true,
            deductedAmount: offerCost,
            remainingBonus: newBonusValue,
            bonusAvailable: true,
            offerCost
          };
        }
        console.error('checkRegisterLimit: failed to deduct bonus:', updateErr);
      }

      return {
        canRegister: false,
        limit,
        currentUsage,
        isLastUsage: false,
        message: 'تم الوصول إلى الحد الأقصى للتسجيل',
        bonusAvailable,
        offerCost,
        remainingBonus
      };
    }

    return {
      canRegister: true,
      limit,
      currentUsage,
      isLastUsage,
      message: isLastUsage ? 'هذا هو آخر تسجيل مسموح' : null,
      bonusAvailable: false,
      offerCost: Number(planData.price_offer || 0),
      remainingBonus: 0
    };
  } catch (error) {
    console.error('Error in checkRegisterLimit:', error);
    throw error;
  }
};

// دالة تحديث العداد بعد التسجيل
const updateRegisterUsage = async (userId) => {
  try {
    const { error } = await supabase.rpc('increment_register_usage', {
      p_user_id: userId
    });
    if (error) {
      console.error('خطأ في تحديث الاستخدام:', error);
      throw error;
    }
  } catch (error) {
    console.error('خطأ في تحديث استخدام التسجيل:', error);
    throw error;
  }
};
const updateSearchUsage = async (userId) => {
  try {
    const { error } = await supabase.rpc('increment_search_imei_usage', {
      p_user_id: userId
    });

    if (error) {
      console.error('خطأ في تحديث استخدام البحث:', error);
      throw error;
    }
  } catch (error) {
    console.error('خطأ في تحديث عداد البحث:', error);
    throw error;
  }
};
// نقطة نهاية للتحقق من وجود IMEI
app.post('/api/check-imei', verifyJwtToken, async (req, res) => {
  const { imei } = req.body;
  const requesterId = req.user?.id;

  // ✅ Ownership verification: يمكن فقط للمستخدم التحقق من IMEIs الخاصة به
  if (!requesterId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!isImeiAllowed(imei, req.user?.role)) {
    return res.status(400).json({ error: 'invalid_imei', message: 'Enter a valid 15-digit IMEI' });
  }

  try {
    // أولاً: التحقق من جدول البلاغات (phone_reports) قبل أي شيء
    // جلب جميع السجلات للتحقق منها
    const imeiHash = getImeiHash(imei);
    if (imeiHash) {
      const { data: matchingReports, error: matchErr } = await supabase
        .from('phone_reports')
        .select('id, user_id, report_mode')
        .eq('status', 'active')
        .eq('imei_hash', imeiHash);

      if (matchErr) {
        console.error('Error fetching phone_reports by imei_hash:', matchErr);
      } else if (matchingReports && matchingReports.some((report) => report.report_mode !== 'quick')) {
        const matchingReport = matchingReports.find((report) => report.report_mode !== 'quick');
        if (requesterId && matchingReport.user_id === requesterId) {
          return res.json({ exists: true, phoneDetails: null, isOtherUser: false, hasActiveReport: true, isOwnReport: true, isStolen: true });
        }
        return res.json({ exists: true, phoneDetails: null, isOtherUser: true, hasActiveReport: true, isStolen: true });
      }
    } else {
      const { data: allReports, error: reportsFetchError } = await supabase
        .from('phone_reports')
        .select('id, user_id, imei, report_mode')
        .eq('status', 'active');

      if (reportsFetchError) {
        console.error('Error fetching phone_reports:', reportsFetchError);
      } else if (allReports && allReports.length > 0) {
        const matchingReport = allReports.find(report => {
          const decryptedImei = decryptField(report.imei);
          if (process.env.NODE_ENV !== 'production') console.log('[check-imei] report decrypted IMEI:', decryptedImei, 'normalized:', normalizeDigitsOnly(decryptedImei));
          return report.report_mode !== 'quick' && normalizeDigitsOnly(decryptedImei) === normalizeDigitsOnly(imei);
        });

        if (matchingReport) {
          if (requesterId && matchingReport.user_id === requesterId) {
            return res.json({ exists: true, phoneDetails: null, isOtherUser: false, hasActiveReport: true, isOwnReport: true, isStolen: true });
          }
          return res.json({ exists: true, phoneDetails: null, isOtherUser: true, hasActiveReport: true, isStolen: true });
        }
      }
    }

    // ثانياً: التحقق من جدول الهواتف المسجلة (registered_phones)
    // جلب جميع السجلات للتحقق منها
    const { data: allPhones, error: phonesFetchError } = await supabase
      .from('registered_phones')
      .select('id, owner_name, phone_number, phone_image_url, phone_type, status, user_id, imei, id_last6, country_code, registration_date, created_at');

    if (phonesFetchError) {
      console.error('Error fetching registered_phones:', phonesFetchError);
      return res.status(500).json({ error: 'Error fetching registered phones' });
    }

    // فك تشفير جميع أرقام IMEI والبحث عن المطابقة (بما في ذلك الهواتف التي قد تكون بحالة 'transferred')
    const matchingPhones = (allPhones || []).filter(phone => {
      const decryptedImei = decryptField(phone.imei);
      if (process.env.NODE_ENV !== 'production') console.log('[check-imei] phone row decrypted IMEI:', decryptedImei, 'normalized:', normalizeDigitsOnly(decryptedImei));
      return normalizeDigitsOnly(decryptedImei) === normalizeDigitsOnly(imei);
    });
    matchingPhones.sort((left, right) => {
      const leftDate = Date.parse(left.registration_date || left.created_at || '') || 0;
      const rightDate = Date.parse(right.registration_date || right.created_at || '') || 0;
      return rightDate - leftDate || Number(right.id || 0) - Number(left.id || 0);
    });
    const matchingPhone = matchingPhones[0] || null;

    // If not found, in non-prod print a summary of all decrypted IMEIs to help debugging
    if (!matchingPhone && process.env.NODE_ENV !== 'production') {
      console.log('[check-imei] incoming IMEI raw/norm ->', imei, '/', normalizeDigitsOnly(imei));
      console.log('[check-imei] registered_phones rows count ->', (allPhones || []).length);
      console.log('[check-imei] No matching phone found. Listing decrypted IMEIs (first 50 rows):');
      (allPhones || []).slice(0, 50).forEach((p, idx) => {
        try {
          const d = decryptField(p.imei);
          const norm = normalizeDigitsOnly(d);
          console.log(`  [${idx}] id_last6=${p.id_last6} user_id=${p.user_id} status=${p.status} decryptedImei=${d} normalized=${norm}`);
        } catch (e) {
          console.log(`  [${idx}] error decrypting row:`, e?.message || e);
        }
      });
    }

    // إذا كان الهاتف مسجلاً
    if (matchingPhone) {
      // التحقق مما إذا كان مسجلاً لمستخدم آخر أو منقول الملكية
      if (requesterId && matchingPhone.user_id === requesterId) {
        // الهاتف مسجل للمستخدم الحالي
        if (matchingPhone.status === 'transferred') {
          // Keep the former owner from filing a report while allowing a new owner to register.
          return res.json({
            exists: false,
            phoneDetails: null,
            isTransferred: true,
            isSoldByCurrentAccount: true
          });
        }
        if (matchingPhone.status === 'rejected') {
          // تم رفض التسجيل سابقًا - السماح بإعادة التسجيل
          return res.json({ exists: false, phoneDetails: null, isRejected: true });
        }
        // Allow current owner to continue even if status is 'sold'
        // (do NOT short-circuit here with phoneDetails: null) — fall through to decrypt and return details so
        // the current signed-in owner can view/edit/transfer the phone even when status === 'sold'.
        // نسمح له بتحديث البيانات - فك تشفير البيانات قبل إرجاعها
        let decryptedPhoneNumber = null;
        try {
          decryptedPhoneNumber = decryptField(matchingPhone.phone_number);
          if (!decryptedPhoneNumber) {
            console.warn('[check-imei] decryptField returned null/empty for phone_number, using original');
            decryptedPhoneNumber = matchingPhone.phone_number;
          }
        } catch (e) {
          console.error('[check-imei] Error decrypting phone_number:', e);
          decryptedPhoneNumber = matchingPhone.phone_number;
        }

        let decryptedIdLast6 = null;
        try {
          decryptedIdLast6 = decryptField(matchingPhone.id_last6);
          if (!decryptedIdLast6) {
            console.warn('[check-imei] decryptField returned null/empty for id_last6, using original');
            decryptedIdLast6 = matchingPhone.id_last6;
          }
        } catch (e) {
          console.error('[check-imei] Error decrypting id_last6:', e);
          decryptedIdLast6 = matchingPhone.id_last6;
        }

        const decryptedOwnerName = decryptField(matchingPhone.owner_name) || matchingPhone.owner_name || '';
        const decryptedPhone = {
          ...matchingPhone,
          imei: decryptField(matchingPhone.imei),
          phone_number: decryptedPhoneNumber || '',
          id_last6: decryptedIdLast6 || '',
          owner_name: decryptedOwnerName,
          country_key: decryptField(matchingPhone.country_key) || matchingPhone.country_key || matchingPhone.country_code || ''
        };
        if (process.env.NODE_ENV !== 'production') {
          console.log('[check-imei] Returning decrypted phoneDetails for current user:', {
            phone_number: decryptedPhoneNumber,
            id_last6: decryptedIdLast6,
            owner_name: decryptedOwnerName
          });
        }
        return res.json({ exists: true, phoneDetails: decryptedPhone, isOtherUser: false });
      } else {
        // مسجل لمستخدم آخر
        if (matchingPhone.status === 'transferred') {
          // المستخدم تخلى عن الهاتف - يُسمح بتسجيله من جديد
          return res.json({ exists: false, phoneDetails: null, isTransferred: true });
        }
        if (matchingPhone.status === 'rejected') {
          // تم رفض التسجيل سابقًا - السماح بإعادة التسجيل
          return res.json({ exists: false, phoneDetails: null, isRejected: true });
        }
        if (matchingPhone.status === 'sold') {
          // الهاتف مُباع ومسجّل لحساب آخر — عيّن isOtherUser=true لتمييزه بوضوح
          // حاول استخراج بعض الحقول المقنعة (بدون كشف البيانات الحقيقية)
          let ownerName = null;
          let ownerPhone = null;
          let ownerIdLast6 = null;
          let ownerCountryKey = null;
          try {
            ownerName = decryptField(matchingPhone.owner_name) || null;
          } catch (e) { ownerName = null; }
          try {
            ownerPhone = decryptField(matchingPhone.phone_number) || null;
          } catch (e) { ownerPhone = null; }
          try {
            ownerIdLast6 = decryptField(matchingPhone.id_last6) || null;
          } catch (e) { ownerIdLast6 = null; }
          try { ownerCountryKey = decryptField(matchingPhone.country_key) || matchingPhone.country_key || matchingPhone.country_code || null; } catch (e) { ownerCountryKey = null; }

          return res.json({
            exists: true,
            isOtherUser: true,
            isSold: true,
            phoneDetails: null,
            ownerMasked: {
              name: maskName(ownerName || ''),
              phone: maskPhoneNumber(ownerPhone || ''),
              idLast6: maskIdLast6(ownerIdLast6 || '')
            },
            // hints for the client about whether any real data existed server-side
            ownerHints: {
              hasName: !!ownerName,
              hasPhone: !!ownerPhone,
              hasIdLast6: !!ownerIdLast6
            }
            ,
            // include phone type and image/receipt references so client can show model and receipt
            phone_type: matchingPhone.phone_type || null,
            phone_image_url: matchingPhone.phone_image_url || null,
            receipt_image_url: matchingPhone.receipt_image_url || null,
            // include masked country key hint
            maskedCountryKey: ownerCountryKey ? (String(ownerCountryKey).slice(0, 1) + '*'.repeat(Math.max(0, String(ownerCountryKey).length - 1))) : null
          });
        }

        // Registrations still owned by another account must block duplicate registration.
        return res.json({
          exists: true,
          isOtherUser: true,
          isPendingReview: String(matchingPhone.status || '').toLowerCase() === 'pending',
          phoneDetails: null,
          phone_type: matchingPhone.phone_type || null
        });
      }
    }

    /// ⭐ التعديل الرئيسي: إذا لم يتم العثور على الهاتف، جلب بيانات المستخدم الحالي للملء التلقائي
    if (!matchingPhone) {
      try {
        // جلب بيانات المستخدم الحالي
        const { data: userData, error: userError } = await supabase
          .from('users')
          .select('full_name, phone, id_last6')
          .eq('id', requesterId)
          .maybeSingle();

        if (!userError && userData) {
          // فك تشفير بيانات المستخدم
          const decryptedFullName = decryptField(userData.full_name) || '';
          const decryptedPhone = decryptField(userData.phone) || '';
          const decryptedIdLast6 = decryptField(userData.id_last6) || '';

          // ✅ إخفاء البيانات (Masking) قبل الإرجاع
          const maskedFullName = maskName(decryptedFullName);
          const maskedPhone = maskPhoneNumber(decryptedPhone);
          const maskedIdLast6 = maskIdLast6(decryptedIdLast6);

          // إرجاع البيانات المقنعة للملء التلقائي
          return res.json({
            exists: false,
            phoneDetails: null,
            autoFillData: {
              ownerName: maskedFullName,  // ✅ صحيح: مقنعة
              phoneNumber: maskedPhone,    // ✅ صحيح: مقنعة
              idLast6: maskedIdLast6,      // ✅ صحيح: مقنعة
              isReadOnly: true
            }
          });
        }
      } catch (e) {
        console.error('[check-imei] Error fetching user data for auto-fill:', e);
      }
    }


    res.json({ exists: false, phoneDetails: null });
  } catch (error) {
    console.error('Error checking IMEI:', error);
    return sendError(res, 500, 'حدث خطأ في الخادم', error);
  }
});


// نقطة نهاية لتسجيل الهاتف
// تخزين مؤقت لتتبع محاولات التسجيل لمنع الهجمات العشوائية
const registrationAttempts = new Map(); // تخزين محاولات التسجيل لكل مستخدم
const MAX_ATTEMPTS_PER_HOUR = 10; // الحد الأقصى للمحاولات في الساعة
const ATTEMPT_COOLDOWN = 3600000; // فترة التهدئة: ساعة بالمللي ثانية

// ==========================
// Rate limiter for auth attempts (login/password checks)
// ==========================
// This protects endpoints that accept passwords (verify-seller-password, transfer-ownership)
const authFailures = new Map(); // key -> array of timestamps (failed attempts)
const authBlockedUntil = new Map(); // key -> timestamp until which blocked
const MAX_AUTH_ATTEMPTS = process.env.MAX_AUTH_ATTEMPTS ? parseInt(process.env.MAX_AUTH_ATTEMPTS, 10) : 5;
const AUTH_WINDOW_MS = process.env.AUTH_WINDOW_MS ? parseInt(process.env.AUTH_WINDOW_MS, 10) : (15 * 60 * 1000); // 15 minutes
const AUTH_LOCK_MS = process.env.AUTH_LOCK_MS ? parseInt(process.env.AUTH_LOCK_MS, 10) : (30 * 60 * 1000); // 30 minutes

const recordAuthFailure = (key) => {
  try {
    const now = Date.now();
    if (!authFailures.has(key)) authFailures.set(key, []);
    const arr = (authFailures.get(key) || []).filter(ts => now - ts < AUTH_WINDOW_MS);
    arr.push(now);
    authFailures.set(key, arr);
    if (arr.length >= MAX_AUTH_ATTEMPTS) {
      authBlockedUntil.set(key, now + AUTH_LOCK_MS);
      // clear the failure timestamps to avoid unbounded growth
      authFailures.delete(key);
    }
  } catch (e) {
    console.error('recordAuthFailure error:', e);
  }
};

const clearAuthFailures = (key) => {
  try {
    authFailures.delete(key);
    authBlockedUntil.delete(key);
  } catch (e) {
    console.error('clearAuthFailures error:', e);
  }
};

const checkAuthBlocked = (key) => {
  try {
    const now = Date.now();
    const until = authBlockedUntil.get(key) || 0;
    if (until && until > now) {
      return { blocked: true, retryAfterMs: until - now };
    }
    // if block expired, cleanup
    if (until && until <= now) {
      authBlockedUntil.delete(key);
      authFailures.delete(key);
    }
    return { blocked: false };
  } catch (e) {
    console.error('checkAuthBlocked error:', e);
    return { blocked: false };
  }
};

app.post('/api/store-referral/retry', verifyJwtToken, async (req, res) => {
  const phoneRegistrationId = Number(req.body?.phoneRegistrationId);
  const referralCode = String(req.body?.referralCode || '').trim().slice(0, 128);

  if (!Number.isInteger(phoneRegistrationId) || phoneRegistrationId <= 0) {
    return res.status(400).json({ success: false, error: 'invalid_phone_registration_id' });
  }
  if (!referralCode) {
    return res.status(400).json({ success: false, error: 'missing_referral_code' });
  }

  const { data: phone, error: phoneError } = await supabase
    .from('registered_phones')
    .select('id, user_id')
    .eq('id', phoneRegistrationId)
    .eq('user_id', req.user.id)
    .maybeSingle();

  if (phoneError) {
    console.error('Store referral retry could not verify phone:', phoneError);
    return sendError(res, 500, 'تعذر التحقق من الهاتف للإحالة', phoneError);
  }
  if (!phone) {
    return res.status(404).json({ success: false, error: 'phone_not_found' });
  }

  const { data: referralResult, error: referralError } = await supabase.rpc(
    'complete_store_phone_referral',
    {
      p_user_id: req.user.id,
      p_phone_registration_id: phoneRegistrationId,
      p_referral_code: referralCode
    }
  );

  if (referralError) {
    console.error('Store referral retry failed:', {
      phoneRegistrationId,
      error: referralError
    });
    return sendError(res, 500, 'تعذر إضافة نقاط الإحالة', referralError);
  }

  if (referralResult?.success !== true) {
    return res.json({
      success: false,
      reason: referralResult?.reason || 'unknown',
      referralReward: referralResult
    });
  }

  return res.json({
    success: true,
    referralReward: referralResult
  });
});

app.post('/api/register-phone', verifyJwtToken, async (req, res) => {
  const phoneData = req.body;
  const userId = req.user.id;
  const referralCode = String(phoneData?.referralCode || '').trim().slice(0, 128);
  delete phoneData.referralCode;
  if (!isImeiAllowed(phoneData?.imei, req.user?.role)) {
    return res.status(400).json({ success: false, error: 'invalid_imei', message: 'Enter a valid 15-digit IMEI' });
  }

  // تسجيل الهاتف لا يحتاج بيانات شخصية؛ تجاهلها قبل أي معالجة أو إدراج.
  [
    'owner_name', 'ownerName',
    'phone_number', 'phoneNumber',
    'countryCode',
    'email',
    'id_last6', 'idLast6'
  ].forEach((field) => delete phoneData[field]);

  // الأعمدة القديمة مطلوبة في قاعدة البيانات؛ القيم الفارغة لا تحتوي بيانات شخصية.
  phoneData.owner_name = '';
  phoneData.phone_number = '';
  phoneData.country_code = String(phoneData.country_code || '').trim();
  phoneData.email = '';
  phoneData.id_last6 = '';

  const limitCheck = await checkRegisterLimit(req.user.id);

  if (!limitCheck.canRegister) {
    return res.status(403).json(limitCheck);
  }
  const rawImei = typeof phoneData.imei === 'string' ? phoneData.imei : '';
  // If an IMEI is provided, compute a stable SHA-256 hash of the normalized digits
  // and store it in `imei_hash` for indexing/searching (non-reversible).
  try {
    if (rawImei && String(rawImei).trim() !== '') {
      const norm = normalizeDigitsOnly(rawImei);
      if (norm) {
        phoneData.imei_hash = crypto.createHash('sha256').update(String(norm)).digest('hex');
      }
    }
  } catch (e) {
    console.warn('Failed to compute imei_hash for registration', e);
  }
  const useBonusOnLimit = phoneData.useBonusOnLimit === true || phoneData.useBonusOnLimit === 'true';
  delete phoneData.useBonusOnLimit;

  // ✅ Ownership verification: فقط المستخدم نفسه يمكنه تسجيل هاتفه الخاص
  if (!userId) {
    try {
      await logAudit({
        userId: req.user?.id || null,
        action: 'unauthorized_access',
        resourceType: 'registered_phone',
        resourceId: null,
        details: { reason: 'Unauthorized: Invalid user' },
        ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
        userAgent: req.headers['user-agent'] || null,
        status: 'failed',
        errorMessage: 'Unauthorized: Invalid user'
      });
    } catch (e) {
      console.warn('/api/register-phone unauthorized audit failed:', e?.message || e);
    }
    return res.status(401).json({ error: 'Unauthorized: Invalid user' });
  }

  // التحقق من حد المحاولات
  const userAttempts = registrationAttempts.get(userId) || [];
  const now = Date.now();

  // إزالة المحاولات القديمة (أقدم من ساعة)
  const recentAttempts = userAttempts.filter(attempt => now - attempt.timestamp < ATTEMPT_COOLDOWN);

  // التحقق من تجاوز الحد الأقصى
  if (recentAttempts.length >= MAX_ATTEMPTS_PER_HOUR) {
    const oldestAttempt = recentAttempts[0];
    const timeUntilReset = Math.ceil((oldestAttempt.timestamp + ATTEMPT_COOLDOWN - now) / 60000); // بالدقائق
    try {
      await logAudit({
        userId: req.user?.id || null,
        action: 'rate_limit_exceeded',
        resourceType: 'registered_phone',
        resourceId: null,
        details: { reason: 'Registration attempts exceeded', retryAfter: timeUntilReset },
        ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
        userAgent: req.headers['user-agent'] || null,
        status: 'failed',
        errorMessage: 'Rate limit exceeded'
      });
    } catch (e) {
      console.warn('/api/register-phone rate-limit audit failed:', e?.message || e);
    }
    return res.status(429).json({
      error: `تم تجاوز الحد الأقصى للمحاولات. يرجى المحاولة مرة أخرى بعد ${timeUntilReset} دقيقة`,
      retryAfter: timeUntilReset,
      attemptsRemaining: 0
    });
  }

  // تشفير كلمة المرور قبل التخزين في قاعدة البيانات (bcrypt)
  if (phoneData.password) {
    phoneData.password = await hashPasswordForStorage(phoneData.password);
  }

  // تشفير رقم IMEI باستخدام AES
  if (phoneData.imei) {
    const encryptedImei = encryptAES(phoneData.imei);
    if (!encryptedImei) {
      return res.status(400).json({ error: 'فشل تشفير رقم IMEI' });
    }
    phoneData.imei = JSON.stringify({
      encryptedData: encryptedImei.encryptedData,
      iv: encryptedImei.iv,
      authTag: encryptedImei.authTag
    });
  }

  try {
    // ⭐ التحقق من حد التسجيل (Rate Limiting)
    const limitCheck = await checkRegisterLimit(req.user.id, false);
    if (!limitCheck.canRegister && !(useBonusOnLimit && limitCheck.bonusAvailable)) {
      return res.status(429).json({
        success: false,
        error: limitCheck.message || 'تم الوصول إلى الحد الأقصى للتسجيل',
        limit: limitCheck.limit,
        currentUsage: limitCheck.currentUsage,
        bonusAvailable: limitCheck.bonusAvailable || false,
        offerCost: limitCheck.offerCost || 0,
        remainingBonus: limitCheck.remainingBonus || 0
      });
    }

    // أولاً: التحقق من عدم وجود بلاغ نشط لهذا الـ IMEI
    if (rawImei) {
      const imeiHash = crypto.createHash('sha256').update(String(normalizeDigitsOnly(rawImei))).digest('hex');
      const normalizedRawImei = normalizeDigitsOnly(rawImei);
      const { data: allExistingPhones, error: existingPhonesError } = await supabase
        .from('registered_phones')
        .select('id, user_id, status, imei, imei_hash, registration_date, created_at, last_confirmed_at');

      if (existingPhonesError) throw existingPhonesError;

      const existingPhones = (allExistingPhones || []).filter((phone) => {
        if (phone.imei_hash && phone.imei_hash === imeiHash) return true;
        const storedImei = decryptField(phone.imei) || phone.imei || '';
        return normalizeDigitsOnly(storedImei) === normalizedRawImei;
      });

      const latestExistingPhone = (existingPhones || []).sort((left, right) => {
        const leftDate = Date.parse(left.registration_date || left.created_at || '') || 0;
        const rightDate = Date.parse(right.registration_date || right.created_at || '') || 0;
        return rightDate - leftDate || Number(right.id || 0) - Number(left.id || 0);
      })[0];

      if (latestExistingPhone) {
        const { phone: currentPhone } = await expireUnconfirmedPhone(latestExistingPhone);
        const currentStatus = String(currentPhone.status || '').toLowerCase();
        if (!['transferred', 'sold', 'rejected'].includes(currentStatus)) {
          return res.status(409).json({
            success: false,
            error: 'هذا الهاتف مسجل بالفعل ولا يمكن تسجيله مرة أخرى قبل انتهاء ملكيته الحالية',
            alreadyRegistered: true
          });
        }
      }

      // جلب جميع السجلات للتحقق منها
      const { data: allReports, error: reportsFetchError } = await supabase
        .from('phone_reports')
        .select('id, imei')
        .eq('status', 'active');

      if (reportsFetchError) {
        console.error('Error checking phone_reports:', reportsFetchError);
      } else if (allReports && allReports.length > 0) {
        // فك تشفير جميع أرقام IMEI والمقارنة
        const matchingReport = allReports.find(report => {
          const decryptedImei = decryptField(report.imei);
          return normalizeDigitsOnly(decryptedImei) === normalizeDigitsOnly(rawImei);
        });

        if (matchingReport) {
          // يوجد بلاغ نشط لهذا الـ IMEI، لا يسمح بالتسجيل
          return res.status(400).json({
            success: false,
            error: 'لا يمكن تسجيل هذا الهاتف لأنه مسجل به بلاغ نشط',
            hasActiveReport: true,
            isStolen: true
          });
        }
      }
    }

    // إذا كان التسجيل للغير (user_id === null أو غير معرف)، لا تضع user_id
    if (typeof phoneData.user_id === 'undefined' || phoneData.user_id === null) {
      delete phoneData.user_id;
    } else {
      // إذا أرسل العميل user_id (تسجيل لنفسه)، استخدم معرف المستخدم من التوكن
      phoneData.user_id = req.user.id;
    }

    const { data, error } = await supabase
      .from('registered_phones')
      .insert([phoneData])
      .select();

    if (error) throw error;

    const insertedPhone = Array.isArray(data) ? data[0] : data;
    const registeredId = insertedPhone?.id;

    let referralReward = null;
    if (referralCode && registeredId) {
      try {
        const { data: referralResult, error: referralError } = await supabase.rpc(
          'complete_store_phone_referral',
          {
            p_user_id: userId,
            p_phone_registration_id: registeredId,
            p_referral_code: referralCode
          }
        );
        if (referralError) throw referralError;
        referralReward = referralResult;
        if (referralResult?.success !== true) {
          console.warn('Store referral reward was not issued:', {
            phoneRegistrationId: registeredId,
            reason: referralResult?.reason || 'unknown'
          });
        }
      } catch (referralError) {
        console.error('Store referral reward failed after phone registration:', referralError);
        referralReward = { success: false, reason: 'reward_processing_failed' };
      }
    }

    if (useBonusOnLimit && limitCheck.currentUsage >= limitCheck.limit) {
      const bonusResult = await checkRegisterLimit(req.user.id, true);
      if (!bonusResult.canRegister) {
        console.error('Failed to consume bonus after successful registration:', bonusResult);
        try {
          if (registeredId) {
            await supabase.rpc('reverse_store_phone_referral', {
              p_phone_registration_id: registeredId,
              p_reason: 'phone_registration_rolled_back'
            });
            await supabase.from('registered_phones').delete().eq('id', registeredId);
          }
        } catch (deleteError) {
          console.error('Failed to rollback registered phone after bonus consumption failure:', deleteError);
        }
        return res.status(500).json({ success: false, error: 'فشل خصم البونص بعد حفظ الهاتف' });
      }
    }

    let recoveryCard = null;
    try {
      if (insertedPhone && insertedPhone.id) {
        recoveryCard = await createOrRefreshRecoveryCard(supabase, insertedPhone, {
          forceRefresh: false,
          lookupStoreReferral: Boolean(referralCode)
        });
      }
    } catch (qrError) {
      console.error('QR recovery card generation failed after registration:', qrError);
    }

    // 📝 Audit Log: Record phone registration
    try {
      await logAudit({
        userId: userId,
        action: 'register_phone',
        resourceType: 'registered_phone',
        resourceId: registeredId,
        oldValues: null,
        newValues: { status: 'pending' },
        details: {
          imei_last_4: rawImei.slice(-4),
          phone_type: phoneData.phone_type,
          status: 'pending'
        },
        ip: req.headers['x-forwarded-for']?.split(',')[0] || req.ip || null,
        userAgent: req.headers['user-agent'] || null,
        status: 'success'
      });
    } catch (auditError) {
      console.error('خطأ غير حرج في تسجيل Audit:', auditError);
      // لا نوقف العملية بسبب فشل Audit Log
    }

    // ⭐ تسجيل محاولة التسجيل الناجحة
    registrationAttempts.set(userId, [
      ...(userAttempts || []),
      { timestamp: Date.now() }
    ].filter(attempt => Date.now() - attempt.timestamp < ATTEMPT_COOLDOWN));

    // ⭐ تحديث العداد بعد التسجيل الناجح
    try {
      await updateRegisterUsage(userId);
    } catch (updateError) {
      console.error('خطأ غير حرج في تحديث الاستخدام:', updateError);
      // لا نوقف الاستجابة الناجحة بسبب خطأ في تحديث الاستخدام
    }

    // ==== إرسال إشعار للمستخدم وحفظه في جدول notifications ====
    try {
      const { data: userRow } = await supabase
        .from('users')
        .select('fcm_token, language')
        .eq('id', userId)
        .single();

      const language = (userRow?.language || 'ar').toString().slice(0, 2).toLowerCase();
      const translations = (typeof getTranslations === 'function') ? getTranslations(language) : {};

      const title = translations.notification_phone_registered_title || translations.register_new_phone_title || (language === 'en' ? 'New Phone Registered' : 'تسجيل هاتف جديد');
      const body = translations.notification_phone_registered_body || translations.phone_registered_success_description || (language === 'en' ? 'A new phone has been registered and is now under review.' : 'تم تسجيل هاتف جديد وهو الان تحت المراجعه');

      // حفظ داخل جدول الإشعارات
      try {
        await supabase.from('notifications').insert({
          user_id: userId,
          title,
          body,
          type: 'phone_registration',
          is_read: false,
          created_at: new Date().toISOString()
        });
      } catch (notifInsertErr) {
        console.error('/api/register-phone notification insert error:', notifInsertErr);
      }

      // إشعار خارجي عبر FCM
      if (userRow?.fcm_token) {
        try {
          await sendFCMNotificationV1({ token: userRow.fcm_token, title, body });
        } catch (fcmErr) {
          console.error('/api/register-phone FCM send error:', fcmErr);
        }
      }
    } catch (notifErr) {
      console.error('Register-phone notification error:', notifErr);
    }

    res.json({ success: true, data, recoveryCard, referralReward });
  } catch (error) {
    console.error('Error registering phone:', error);
    return sendError(res, 500, 'حدث خطأ في الخادم', error);
  }
});

const resolveSellListingExpiry = async (rawDuration) => {
  const durationDays = Number(rawDuration);
  if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 365) return null;

  const { data: configuredDuration, error } = await supabase
    .from('ads_price')
    .select('duration_days')
    .eq('type', 'sell_phone')
    .eq('duration_days', durationDays)
    .maybeSingle();

  if (error) throw error;
  if (!configuredDuration) return null;

  return {
    durationDays,
    expiresAt: new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString()
  };
};

// Compatibility endpoint: create-phone (client previously posts to /api/create-phone)
app.post('/api/create-phone', verifyJwtToken, async (req, res) => {
  const phoneData = { ...req.body };
  const userId = req.user?.id;

  const rawImei = typeof phoneData.imei === 'string' ? phoneData.imei : '';

  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  if (!isImeiAllowed(rawImei, req.user?.role)) {
    return res.status(400).json({ success: false, error: 'invalid_imei', message: 'Enter a valid 15-digit IMEI' });
  }

  const { data: accountRow, error: accountError } = await supabase
    .from('users')
    .select('role')
    .eq('id', userId)
    .maybeSingle();
  if (accountError) return sendError(res, 500, 'تعذر التحقق من نوع الحساب', accountError);
  const accountRole = String(accountRow?.role || req.user?.role || '').trim().toLowerCase();
  const isBusinessSeller = accountRole.includes('business');
  const isAdminSeller = accountRole.includes('admin');

  // Minimal masked logging to help debug client 400s (avoid logging full IMEI)
  try {
    if (process.env.NODE_ENV !== 'production') {
      const masked = rawImei ? `****${String(rawImei).slice(-4)}` : null;
      console.log(`/api/create-phone called user=${userId} imei_last4=${masked} bodyKeys=${Object.keys(phoneData).join(',')}`);
    }
  } catch (e) {
    // non-fatal logging error
    console.warn('/api/create-phone logging failed', e && e.message);
  }

  // Normalize and validate incoming payload to avoid DB insert errors
  try {
    // Ensure contact_methods is an object
    if (!phoneData.contact_methods || typeof phoneData.contact_methods !== 'object') phoneData.contact_methods = {};

    const countryCodeDigits = normalizeDigitsOnly(phoneData.country_code || '');
    const contactPhoneDigits = normalizeDigitsOnly(phoneData.contact_methods.phone || '');
    if (countryCodeDigits && contactPhoneDigits) {
      const localPhone = contactPhoneDigits.replace(/^0+/, '');
      phoneData.contact_methods.phone = contactPhoneDigits.startsWith(countryCodeDigits)
        ? contactPhoneDigits
        : `${countryCodeDigits}${localPhone}`;
      phoneData.country_code = `+${countryCodeDigits}`;
    }

    // Normalize phone in contact_methods (digits only)
    if (phoneData.contact_methods.phone) {
      phoneData.contact_methods.phone = normalizeDigitsOnly(String(phoneData.contact_methods.phone));
      if (phoneData.contact_methods.phone === '') delete phoneData.contact_methods.phone;
    }

    // Normalize and validate IMEI: digits only, exactly 15
    if (phoneData.imei) {
      phoneData.imei = String(phoneData.imei).replace(/\D/g, '').slice(0, 15);
      if (phoneData.imei.length !== 15) {
        return res.status(400).json({ success: false, error: 'invalid_imei', message: 'IMEI must be 15 digits' });
      }
    } else {
      return res.status(400).json({ success: false, error: 'missing_imei', message: 'IMEI is required' });
    }

    // Clean up city (remove stray quotes/backslashes) and trim
    if (phoneData.city && typeof phoneData.city === 'string') {
      phoneData.city = String(phoneData.city).replace(/(^["\\]+|["\\]+$)/g, '').trim();
    }

    // Ensure numeric fields
    phoneData.price = Number(phoneData.price) || 0;
    phoneData.warranty_months = parseInt(String(phoneData.warranty_months || '0').replace(/\D/g, ''), 10) || 0;

    // Trim common string fields to avoid weird characters
    ['title', 'brand', 'phone_type', 'model', 'description', 'store_name', 'status', 'role'].forEach(k => {
      if (phoneData[k] && typeof phoneData[k] === 'string') phoneData[k] = phoneData[k].trim();
    });

    // If client sent `brand` but DB uses `phone_type`, move brand -> phone_type and remove brand
    try {
      if (phoneData.brand && !phoneData.phone_type) {
        phoneData.phone_type = phoneData.brand;
        delete phoneData.brand;
      }
    } catch (mapErr) {
      console.warn('Failed to map brand->phone_type:', mapErr && mapErr.message);
    }

    // Ensure specs is an object
    if (!phoneData.specs || typeof phoneData.specs !== 'object') phoneData.specs = {};

  } catch (normErr) {
    console.error('/api/create-phone payload normalization failed:', normErr && (normErr.stack || normErr.message || normErr));
    return res.status(400).json({ success: false, error: 'payload_normalization_failed' });
  }

  try {
    const listingExpiry = await resolveSellListingExpiry(phoneData.duration_days);
    if (!listingExpiry) {
      return res.status(400).json({ success: false, error: 'invalid_listing_duration' });
    }
    phoneData.duration_days = listingExpiry.durationDays;
    phoneData.expires_at = listingExpiry.expiresAt;

    // Rate limit / plan checks
    // NOTE: Exempt phone sale listings from registration limits per product requirement.
    // Skipping `checkRegisterLimit(userId)` here so users can post phones for sale without quota.

    // Prevent registration if active report exists for this IMEI
    if (rawImei) {
      const imeiHash = getImeiHash(rawImei);
      if (imeiHash) {
        const { data: matchingReports, error: reportsFetchError } = await supabase
          .from('phone_reports')
          .select('id')
          .eq('status', 'active')
          .eq('imei_hash', imeiHash);

        if (reportsFetchError) {
          console.error('Error checking phone_reports by imei_hash:', reportsFetchError);
        } else if (matchingReports && matchingReports.length > 0) {
          return res.status(400).json({ success: false, error: 'Cannot register: active report exists for this IMEI', hasActiveReport: true });
        }
      } else {
        const { data: allReports, error: reportsFetchError } = await supabase
          .from('phone_reports')
          .select('id, imei')
          .eq('status', 'active');

        if (reportsFetchError) {
          console.error('Error checking phone_reports:', reportsFetchError);
        } else if (allReports && allReports.length > 0) {
          const matchingReport = allReports.find(report => {
            const decryptedImei = decryptField(report.imei);
            return normalizeDigitsOnly(decryptedImei) === normalizeDigitsOnly(rawImei);
          });

          if (matchingReport) {
            return res.status(400).json({ success: false, error: 'Cannot register: active report exists for this IMEI', hasActiveReport: true });
          }
        }
      }
    }

    if (!isBusinessSeller && !isAdminSeller) {
      const personalImeiHash = getImeiHash(rawImei);
      const normalizedPersonalImei = normalizeDigitsOnly(rawImei);
      const registrationColumns = 'id, imei, imei_hash, status, user_id, registration_date, created_at';
      const [hashedRegistrationsResult, legacyRegistrationsResult] = await Promise.all([
        supabase
          .from('registered_phones')
          .select(registrationColumns)
          .eq('imei_hash', personalImeiHash),
        supabase
          .from('registered_phones')
          .select(registrationColumns)
          .is('imei_hash', null)
      ]);

      const registrationLookupError = hashedRegistrationsResult.error || legacyRegistrationsResult.error;
      if (registrationLookupError) {
        return sendError(res, 500, 'تعذر التحقق من اعتماد تسجيل الهاتف', registrationLookupError);
      }

      const matchingPersonalRegistrations = [
        ...(hashedRegistrationsResult.data || []),
        ...(legacyRegistrationsResult.data || [])
      ].filter((registration) => {
        if (personalImeiHash && registration.imei_hash === personalImeiHash) return true;
        try {
          const registeredImei = registration.imei ? decryptField(registration.imei) : '';
          return normalizeDigitsOnly(registeredImei) === normalizedPersonalImei;
        } catch (error) {
          console.warn('Unable to compare personal seller IMEI registration:', error?.message || error);
          return false;
        }
      });

      matchingPersonalRegistrations.sort((left, right) => {
        const leftDate = Date.parse(left.registration_date || left.created_at || '') || 0;
        const rightDate = Date.parse(right.registration_date || right.created_at || '') || 0;
        return rightDate - leftDate;
      });

      const latestPersonalRegistration = matchingPersonalRegistrations[0];
      if (
        latestPersonalRegistration?.user_id !== userId ||
        String(latestPersonalRegistration?.status || '').toLowerCase() !== 'approved'
      ) {
        return res.status(403).json({
          success: false,
          error: 'phone_registration_not_approved'
        });
      }
    }

    if (isBusinessSeller || isAdminSeller) {
      const normalizedImeiForBusiness = normalizeDigitsOnly(rawImei);
      const imeiHashForBusiness = getImeiHash(rawImei);
      const matchesImei = (row) => {
        if (imeiHashForBusiness && row.imei_hash) return row.imei_hash === imeiHashForBusiness;
        const decrypted = row.imei ? decryptField(row.imei) : '';
        return normalizeDigitsOnly(decrypted) === normalizedImeiForBusiness;
      };

      const [registeredResult, activeReportsResult, existingListingsResult] = await Promise.all([
        supabase.from('registered_phones').select('id, imei, imei_hash, status, user_id, registration_date, created_at'),
        supabase.from('phone_reports').select('imei, imei_hash').eq('status', 'active'),
        supabase.from('phones').select('id, imei, status').eq('status', 'active'),
      ]);

      const lookupFailure = registeredResult.error || activeReportsResult.error || existingListingsResult.error;
      if (lookupFailure) return sendError(res, 500, 'تعذر التحقق من حالة رقم IMEI', lookupFailure);

      const matchingRegistrations = (registeredResult.data || []).filter(matchesImei);
      matchingRegistrations.sort((left, right) => {
        const leftDate = Date.parse(left.registration_date || left.created_at || '') || 0;
        const rightDate = Date.parse(right.registration_date || right.created_at || '') || 0;
        return rightDate - leftDate || Number(right.id || 0) - Number(left.id || 0);
      });
      const latestRegistration = matchingRegistrations[0] || null;
      const blockingRegistration = Boolean(latestRegistration &&
        latestRegistration.user_id !== userId &&
        !['sold', 'transferred', 'rejected'].includes(String(latestRegistration.status || '').toLowerCase())
      );
      if (blockingRegistration) {
        return res.status(409).json({ success: false, error: 'imei_already_registered' });
      }
      if ((activeReportsResult.data || []).some(matchesImei)) {
        return res.status(409).json({ success: false, error: 'imei_has_active_report', hasActiveReport: true });
      }
      if ((existingListingsResult.data || []).some(matchesImei)) {
        return res.status(409).json({ success: false, error: 'phone_already_advertised' });
      }
    }

    // Encrypt sensitive fields (password, imei, phone_number, id_last6, email, owner_name)
    if (phoneData.password) phoneData.password = await hashPasswordForStorage(phoneData.password);

    if (phoneData.imei) {
      const enc = encryptAES(phoneData.imei);
      if (!enc) return res.status(400).json({ error: 'IMEI encryption failed' });
      phoneData.imei = JSON.stringify({ encryptedData: enc.encryptedData, iv: enc.iv, authTag: enc.authTag });
    }

    if (phoneData.phone_number) {
      const enc = encryptAES(phoneData.phone_number);
      if (!enc) return res.status(400).json({ error: 'Phone encryption failed' });
      phoneData.phone_number = JSON.stringify({ encryptedData: enc.encryptedData, iv: enc.iv, authTag: enc.authTag });
    }

    if (phoneData.id_last6) {
      const enc = encryptAES(phoneData.id_last6);
      if (!enc) return res.status(400).json({ error: 'ID encryption failed' });
      phoneData.id_last6 = JSON.stringify({ encryptedData: enc.encryptedData, iv: enc.iv, authTag: enc.authTag });
    }

    if (phoneData.email) {
      const enc = encryptAES(phoneData.email);
      if (!enc) return res.status(400).json({ error: 'Email encryption failed' });
      phoneData.email = JSON.stringify({ encryptedData: enc.encryptedData, iv: enc.iv, authTag: enc.authTag });
    }

    // Encrypt contact_methods.phone if present (store encrypted JSON blob)
    if (phoneData.contact_methods && phoneData.contact_methods.phone) {
      try {
        const enc = encryptAES(String(phoneData.contact_methods.phone));
        if (!enc) return res.status(400).json({ error: 'Contact phone encryption failed' });
        phoneData.contact_methods.phone = JSON.stringify({ encryptedData: enc.encryptedData, iv: enc.iv, authTag: enc.authTag });
      } catch (e) {
        console.error('Failed encrypting contact_methods.phone:', e && e.message);
        return res.status(400).json({ error: 'Contact phone encryption failed' });
      }
    }

    if (typeof phoneData.ownerName !== 'undefined') {
      phoneData.owner_name = phoneData.ownerName;
      delete phoneData.ownerName;
    }

    if (typeof phoneData.owner_name !== 'undefined' && phoneData.owner_name !== null && phoneData.owner_name !== '') {
      let rawOwner = phoneData.owner_name;
      try {
        if (typeof rawOwner === 'string') {
          try {
            const parsed = JSON.parse(rawOwner);
            if (parsed && parsed.encryptedData && parsed.iv && parsed.authTag) {
              phoneData.owner_name = JSON.stringify({ encryptedData: parsed.encryptedData, iv: parsed.iv, authTag: parsed.authTag });
            } else {
              const encOwner = encryptAES(String(rawOwner));
              if (!encOwner) return res.status(400).json({ error: 'Owner encryption failed' });
              phoneData.owner_name = JSON.stringify({ encryptedData: encOwner.encryptedData, iv: encOwner.iv, authTag: encOwner.authTag });
            }
          } catch (e) {
            const encOwner = encryptAES(String(rawOwner));
            if (!encOwner) return res.status(400).json({ error: 'Owner encryption failed' });
            phoneData.owner_name = JSON.stringify({ encryptedData: encOwner.encryptedData, iv: encOwner.iv, authTag: encOwner.authTag });
          }
        } else if (typeof rawOwner === 'object' && rawOwner.encryptedData && rawOwner.iv && rawOwner.authTag) {
          phoneData.owner_name = JSON.stringify({ encryptedData: rawOwner.encryptedData, iv: rawOwner.iv, authTag: rawOwner.authTag });
        } else {
          const encOwner = encryptAES(String(rawOwner));
          if (!encOwner) return res.status(400).json({ error: 'Owner encryption failed' });
          phoneData.owner_name = JSON.stringify({ encryptedData: encOwner.encryptedData, iv: encOwner.iv, authTag: encOwner.authTag });
        }
      } catch (e) {
        const encOwner = encryptAES(String(rawOwner));
        if (!encOwner) return res.status(400).json({ error: 'Owner encryption failed' });
        phoneData.owner_name = JSON.stringify({ encryptedData: encOwner.encryptedData, iv: encOwner.iv, authTag: encOwner.authTag });
      }
    }

    // Ensure user_id set to token user
    phoneData.user_id = userId;

    // Log a masked snapshot of the payload to help debug insertion errors (never log full IMEI)
    try {
      const safeSnapshot = { ...phoneData };
      if (safeSnapshot.imei && typeof safeSnapshot.imei === 'string') safeSnapshot.imei = `****${String(rawImei).slice(-4)}`;
      if (safeSnapshot.phone_number) safeSnapshot.phone_number = '***masked***';
      // don't include large fields
      if (safeSnapshot.specs) delete safeSnapshot.specs;
      console.log('/api/create-phone inserting registered_phones, user=', userId, 'snapshot=', JSON.stringify(safeSnapshot));
    } catch (logErr) {
      console.warn('Failed to create safe snapshot for create-phone log', logErr && logErr.message);
    }

    let data, error;
    try {
      // تحديد نوع الإعلان بناءً على دور المستخدم
      const userRole = req.user?.role || 'free_user';
      const adType = ['silver_business', 'gold_business', 'silver_user', 'gold_user'].includes(userRole)
        ? 'promotions'
        : 'normal';

      // إضافة type و role إلى phoneData
      phoneData.type = adType;
      phoneData.role = userRole;

      // ثم الإدراج
      const insertRes = await supabase
        .from('phones')
        .insert([phoneData])
        .select()
        .maybeSingle();

      data = insertRes.data;
      error = insertRes.error;
      if (error) {
        console.error('/api/create-phone supabase insert error (phones):', error);
        throw error;
      }
    } catch (dbErr) {
      console.error('/api/create-phone DB insert exception (phones):', dbErr && (dbErr.stack || dbErr.message || dbErr));
      return sendError(res, 500, 'Database insert failed', process.env.NODE_ENV !== 'production' ? dbErr : undefined);
    }

    // Audit
    try {
      await logAudit({ userId, action: 'create_phone', resourceType: 'phone', resourceId: data?.id, details: { imei_last_4: rawImei.slice(-4) }, ip: req.ip, userAgent: req.headers['user-agent'] });
    } catch (e) {
      console.error('Audit log failed for create-phone:', e);
    }

    return res.json({ success: true, phone: data });
  } catch (error) {
    console.error('/api/create-phone error:', error && (error.stack || error.message || error));
    if (!res.headersSent) {
      const safeMessage = process.env.NODE_ENV !== 'production' ? (error && (error.message || String(error))) : 'Server error while creating phone';
      return res.status(500).json({ success: false, error: 'server_error', message: safeMessage });
    }
  }
});

app.post('/api/upload-business-phone-proof', verifyJwtToken, async (req, res) => {
  const userId = req.user?.id;
  const { phoneId, boxImageBase64, phoneImageBase64 } = req.body || {};
  const bucket = 'business-phone-proof';
  const maxImageBytes = 8 * 1024 * 1024;

  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(phoneId || ''))) {
    return res.status(400).json({ error: 'invalid_phone_id' });
  }

  try {
    const [{ data: account, error: accountError }, { data: phone, error: phoneError }] = await Promise.all([
      supabase.from('users').select('role').eq('id', userId).maybeSingle(),
      supabase.from('phones').select('id, user_id').eq('id', phoneId).maybeSingle(),
    ]);

    if (accountError || phoneError) {
      return sendError(res, 500, 'تعذر التحقق من الحساب والهاتف', accountError || phoneError);
    }
    if (!String(account?.role || req.user?.role || '').toLowerCase().includes('business')) {
      return res.status(403).json({ error: 'business_account_required' });
    }
    if (!phone || phone.user_id !== userId) {
      return res.status(404).json({ error: 'phone_not_found' });
    }

    const decodeProofImage = async (value) => {
      if (typeof value !== 'string') throw Object.assign(new Error('proof_image_required'), { status: 400 });
      const base64 = value.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
      if (base64.length > Math.ceil(maxImageBytes * 4 / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
        throw Object.assign(new Error('invalid_proof_image'), { status: 413 });
      }

      const source = Buffer.from(base64, 'base64');
      if (!source.length || source.length > maxImageBytes) {
        throw Object.assign(new Error('invalid_proof_image_size'), { status: 413 });
      }

      const detectedType = await fileTypeFromBuffer(source);
      if (!detectedType || !['image/jpeg', 'image/png', 'image/webp'].includes(detectedType.mime)) {
        throw Object.assign(new Error('unsupported_proof_image_type'), { status: 400 });
      }

      const sanitized = await sharp(source, { limitInputPixels: 40000000 })
        .rotate()
        .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82, effort: 4 })
        .toBuffer();

      if (sanitized.length > 4 * 1024 * 1024) {
        throw Object.assign(new Error('processed_proof_image_too_large'), { status: 413 });
      }
      return sanitized;
    };

    const boxImage = await decodeProofImage(boxImageBase64);
    const phoneImage = await decodeProofImage(phoneImageBase64);
    const boxPath = `${userId}/${phoneId}/box-${crypto.randomUUID()}.webp`;
    const phonePath = `${userId}/${phoneId}/phone-${crypto.randomUUID()}.webp`;
    const uploadedPaths = [];

    try {
      for (const [objectPath, imageBuffer] of [[boxPath, boxImage], [phonePath, phoneImage]]) {
        const { error: uploadError } = await supabase.storage.from(bucket).upload(objectPath, imageBuffer, {
          contentType: 'image/webp',
          upsert: false,
        });
        if (uploadError) throw uploadError;
        uploadedPaths.push(objectPath);
      }

      const { error: recordError } = await supabase.from('business_phone_proofs').upsert({
        phone_id: phoneId,
        seller_id: userId,
        box_imei_image_path: boxPath,
        phone_imei_image_path: phonePath,
      }, { onConflict: 'phone_id' });
      if (recordError) throw recordError;
    } catch (uploadOrRecordError) {
      if (uploadedPaths.length) await supabase.storage.from(bucket).remove(uploadedPaths);
      throw uploadOrRecordError;
    }

    return res.json({ success: true });
  } catch (error) {
    if (error?.status) return res.status(error.status).json({ error: error.message });
    console.error('Business phone proof upload failed:', error?.message || error);
    return res.status(500).json({ error: 'business_phone_proof_upload_failed' });
  }
});

// Create accessory via server: normalize input, encrypt PII, insert as seller
app.post('/api/create-accessory', verifyJwtToken, async (req, res) => {
  const accessoryData = { ...req.body };
  const userId = req.user?.id;

  if (!userId) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const listingExpiry = await resolveSellListingExpiry(accessoryData.duration_days);
    if (!listingExpiry) {
      return res.status(400).json({ success: false, error: 'invalid_listing_duration' });
    }
    accessoryData.duration_days = listingExpiry.durationDays;
    accessoryData.expires_at = listingExpiry.expiresAt;

    // Ensure contact_methods is an object
    if (!accessoryData.contact_methods || typeof accessoryData.contact_methods !== 'object') accessoryData.contact_methods = {};

    const countryCodeDigits = normalizeDigitsOnly(accessoryData.country_code || '');
    const contactPhoneDigits = normalizeDigitsOnly(accessoryData.contact_methods.phone || '');
    if (countryCodeDigits && contactPhoneDigits) {
      const localPhone = contactPhoneDigits.replace(/^0+/, '');
      accessoryData.contact_methods.phone = contactPhoneDigits.startsWith(countryCodeDigits)
        ? contactPhoneDigits
        : `${countryCodeDigits}${localPhone}`;
      accessoryData.country_code = `+${countryCodeDigits}`;
    }

    // Normalize contact phone (digits only)
    if (accessoryData.contact_methods.phone) {
      accessoryData.contact_methods.phone = normalizeDigitsOnly(String(accessoryData.contact_methods.phone)).slice(0, 20);
      if (accessoryData.contact_methods.phone === '') delete accessoryData.contact_methods.phone;
    }

    // Clean and trim common string fields
    ['title', 'category', 'brand', 'compatibility', 'description', 'store_name', 'city', 'status', 'role'].forEach(k => {
      if (accessoryData[k] && typeof accessoryData[k] === 'string') accessoryData[k] = accessoryData[k].trim();
    });

    // Ensure numeric fields
    accessoryData.price = Number(accessoryData.price) || 0;
    accessoryData.warranty_months = parseInt(String(accessoryData.warranty_months || '0').replace(/\D/g, ''), 10) || 0;

    // Default status
    if (!accessoryData.status) accessoryData.status = 'pending';

    // Encrypt PII fields if present
    if (accessoryData.contact_methods && accessoryData.contact_methods.phone) {
      try {
        const enc = encryptAES(String(accessoryData.contact_methods.phone));
        if (!enc) return res.status(400).json({ error: 'Contact phone encryption failed' });
        accessoryData.contact_methods.phone = JSON.stringify({ encryptedData: enc.encryptedData, iv: enc.iv, authTag: enc.authTag });
      } catch (e) {
        console.error('Failed encrypting accessory contact phone:', e && e.message);
        return res.status(400).json({ error: 'Contact phone encryption failed' });
      }
    }

    if (typeof accessoryData.owner_name !== 'undefined' && accessoryData.owner_name !== null && accessoryData.owner_name !== '') {
      try {
        const rawOwner = accessoryData.owner_name;
        if (typeof rawOwner === 'string') {
          try {
            const parsed = JSON.parse(rawOwner);
            if (parsed && parsed.encryptedData && parsed.iv && parsed.authTag) {
              accessoryData.owner_name = JSON.stringify({ encryptedData: parsed.encryptedData, iv: parsed.iv, authTag: parsed.authTag });
            } else {
              const encOwner = encryptAES(String(rawOwner));
              if (!encOwner) return res.status(400).json({ error: 'Owner encryption failed' });
              accessoryData.owner_name = JSON.stringify({ encryptedData: encOwner.encryptedData, iv: encOwner.iv, authTag: encOwner.authTag });
            }
          } catch (e) {
            const encOwner = encryptAES(String(rawOwner));
            if (!encOwner) return res.status(400).json({ error: 'Owner encryption failed' });
            accessoryData.owner_name = JSON.stringify({ encryptedData: encOwner.encryptedData, iv: encOwner.iv, authTag: encOwner.authTag });
          }
        } else if (typeof rawOwner === 'object' && rawOwner.encryptedData && rawOwner.iv && rawOwner.authTag) {
          accessoryData.owner_name = JSON.stringify({ encryptedData: rawOwner.encryptedData, iv: rawOwner.iv, authTag: rawOwner.authTag });
        } else {
          const encOwner = encryptAES(String(rawOwner));
          if (!encOwner) return res.status(400).json({ error: 'Owner encryption failed' });
          accessoryData.owner_name = JSON.stringify({ encryptedData: encOwner.encryptedData, iv: encOwner.iv, authTag: encOwner.authTag });
        }
      } catch (e) {
        const encOwner = encryptAES(String(accessoryData.owner_name));
        if (!encOwner) return res.status(400).json({ error: 'Owner encryption failed' });
        accessoryData.owner_name = JSON.stringify({ encryptedData: encOwner.encryptedData, iv: encOwner.iv, authTag: encOwner.authTag });
      }
    }

    if (accessoryData.email) {
      const enc = encryptAES(String(accessoryData.email));
      if (!enc) return res.status(400).json({ error: 'Email encryption failed' });
      accessoryData.email = JSON.stringify({ encryptedData: enc.encryptedData, iv: enc.iv, authTag: enc.authTag });
    }

    // Ensure seller_id is set to token user
    accessoryData.seller_id = userId;

    // Keep accessory role/type consistent with phone listings and never trust a client role.
    const userRole = req.user?.role || 'free_user';
    accessoryData.role = userRole;
    accessoryData.type = ['silver_business', 'gold_business', 'silver_user', 'gold_user'].includes(userRole)
      ? 'promotions'
      : 'normal';

    // Insert
    let inserted;
    try {
      const insertRes = await supabase
        .from('accessories')
        .insert([accessoryData])
        .select()
        .maybeSingle();

      if (insertRes.error) {
        console.error('/api/create-accessory supabase insert error:', insertRes.error);
        throw insertRes.error;
      }

      inserted = insertRes.data;
    } catch (dbErr) {
      console.error('/api/create-accessory DB insert exception:', dbErr && (dbErr.stack || dbErr.message || dbErr));
      return sendError(res, 500, 'Database insert failed', process.env.NODE_ENV !== 'production' ? dbErr : undefined);
    }

    // Audit
    try {
      await logAudit({ userId, action: 'create_accessory', resourceType: 'accessory', resourceId: inserted?.id, ip: req.ip, userAgent: req.headers['user-agent'] });
    } catch (e) {
      console.error('Audit log failed for create-accessory:', e);
    }

    return res.json({ success: true, accessory: inserted });
  } catch (err) {
    console.error('/api/create-accessory error:', err);
    return sendError(res, 500, 'Server error', err);
  }
});

// Add an accessory image after the accessory has been created.
app.post('/api/insert-accessory-image', verifyJwtToken, async (req, res) => {
  const userId = req.user?.id;
  const { accessoryId, imageUrl, main_image, order } = req.body || {};

  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  if (!accessoryId || !imageUrl) {
    return res.status(400).json({ error: 'accessoryId and imageUrl are required' });
  }

  try {
    const { data: accessory, error: accessoryError } = await supabase
      .from('accessories')
      .select('id, seller_id')
      .eq('id', accessoryId)
      .maybeSingle();

    if (accessoryError) throw accessoryError;
    if (!accessory) return res.status(404).json({ error: 'Accessory not found' });
    if (accessory.seller_id !== userId) return res.status(403).json({ error: 'Not authorized' });

    const { data, error } = await supabase
      .from('accessory_images')
      .insert({
        accessory_id: accessoryId,
        image_path: String(imageUrl).trim(),
        main_image: Boolean(main_image),
        order: Number.isFinite(Number(order)) ? Number(order) : 0
      })
      .select()
      .single();

    if (error) throw error;
    return res.json({ success: true, image: data });
  } catch (error) {
    console.error('/api/insert-accessory-image error:', error);
    return sendError(res, 500, 'Failed to insert accessory image', error);
  }
});

// Remove a partially-created accessory when its image upload fails.
app.post('/api/delete-accessory-if-failed', verifyJwtToken, async (req, res) => {
  const userId = req.user?.id;
  const { accessoryId } = req.body || {};

  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  if (!accessoryId) return res.status(400).json({ error: 'accessoryId is required' });

  try {
    const { data: accessory, error: accessoryError } = await supabase
      .from('accessories')
      .select('id, seller_id')
      .eq('id', accessoryId)
      .maybeSingle();

    if (accessoryError) throw accessoryError;
    if (!accessory) return res.status(404).json({ error: 'Accessory not found' });
    if (accessory.seller_id !== userId) return res.status(403).json({ error: 'Not authorized' });

    const { error: deleteError } = await supabase
      .from('accessories')
      .delete()
      .eq('id', accessoryId)
      .eq('seller_id', userId);

    if (deleteError) throw deleteError;
    return res.json({ success: true });
  } catch (error) {
    console.error('/api/delete-accessory-if-failed error:', error);
    return sendError(res, 500, 'Failed to delete accessory', error);
  }
});

registerAdRoutes({
  app,
  supabase,
  verifyJwtToken,
  sendError,
  decryptField,
  normalizeTextForCompare,
  normalizeDigitsOnly,
});

// IMEI ownership, reveal, and transfer-related routes.
registerOwnershipRoutes({
  app,
  supabase,
  verifyJwtToken,
  verifyOwnerLimiter,
  sendError,
  decryptField,
  normalizeDigitsOnly,
  maskName,
  maskPhoneNumber,
  maskIdLast6,
  encryptAES,
  hashPasswordForStorage,
  logAudit,
  checkAuthBlocked,
  recordAuthFailure,
  clearAuthFailures,
  sendFCMNotificationV1
});

registerQrRoutes({
  app,
  supabase,
  verifyJwtToken,
  sendError,
  decryptField,
  normalizeDigitsOnly,
  encryptAES,
  logAudit,
  sendFCMNotificationV1
});

registerReferralRoutes({
  app,
  supabase,
  supabaseUrl: SUPABASE_URL,
  verifyJwtToken,
  csrfProtection,
  paymentLimiter,
  rateLimitMiddleware,
  encryptFieldForStorage,
  sendError
});

// مسار للحصول على بيانات المشتري
registerBuyerInfoRoutes({
  app,
  supabase,
  verifyJwtToken,
  sendError,
  decryptField
});

async function checkUserLimit(userId, userEmail, type, consumeBonusOnLimit = false, userRole = '') {
  try {
    if (String(userRole || '').trim().toLowerCase().includes('admin')) {
      return {
        allowed: true,
        limit: null,
        currentUsage: 0,
        isLastUsage: false,
        unlimited: true
      };
    }

    // 1. جلب أحدث دفع من جدول ads_payment
    const { data: latestPayment, error: paymentError } = await supabase
      .from('ads_payment')
      .select('type, is_paid, user_id, payment_date')
      .eq('user_id', userId)
      .eq('is_paid', true)
      .in('type', ['gold_business', 'silver_business'])
      .not('payment_date', 'is', null)
      .or('transaction.is.null,transaction.neq.package_publish')
      .gt('expires_at', new Date().toISOString())
      .order('payment_date', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (paymentError && paymentError.code !== 'PGRST116') {
      console.error('Payment query error:', paymentError);
      throw paymentError;
    }

    // Default to free_user, but prefer latest payment if present.
    let userType = 'free_user';
    if (latestPayment && latestPayment.type) {
      userType = latestPayment.type;
    } else {
      // No payment found -> infer from users.role: consider business if role contains 'business', otherwise user is free_user
      try {
        const { data: userRec, error: userErr } = await supabase.from('users').select('role').eq('id', userId).maybeSingle();
        if (
          !userErr &&
          userRec &&
          typeof userRec.role === 'string'
        ) {
          userType = userRec.role;
        }
      } catch (e) {
        console.warn('check-limit: failed to read user role, defaulting to free_user', e);
      }
    }

    // 2. جلب تفاصيل الخطة بناءً على type
    const { data: planData, error: planError } = await supabase
      .from('plans')
      .select('*')
      .eq('type', userType)
      .single();

    if (planError || !planData) {
      console.error('Plan query error:', planError, planData);
      throw new Error('Plan details not found');
    }

    await refreshPromoQuotaCycle(userId, userType, userEmail);
    if (type === 'search_imei') {
      await refreshFreeSearchQuota(userId, userType);
    }

    // 3. جلب الاستخدام الحالي
    const { data: usageData, error: usageError } = await supabase
      .from('users_plans')
      .select('*')
      .eq('user_id', userId)
      .single();

    if (usageError) {
      if (usageError.code === 'PGRST116') {
        // إنشاء سجل جديد إذا لم يكن موجوداً
        const { data: insertData, error: insertError } = await supabase
          .from('users_plans')
          .insert({
            id: userId,
            user_id: userId,
            email: userEmail,
            role: userType,
            used_search_imei: 0,
            used_register_phone: 0,
            used_search_history: 0,
            used_print_history: 0,
            used_game: 0,
            search_imei_usage_date: type === 'search_imei' && FREE_SEARCH_QUOTA_ROLES.has(String(userType).trim().toLowerCase())
              ? new Date().toISOString().slice(0, 10)
              : null
          })
          .select()
          .single();

        if (insertError) {
          console.error('Insert usage error:', insertError);
          throw insertError;
        }

        const limitKey = `${type}_limit`;
        const limit = parseInt(planData[limitKey]);
        return {
          allowed: true,
          limit,
          currentUsage: 0,
          isLastUsage: false
        };
      }
      throw usageError;
    }

    const usageKey = `used_${type}`;
    const limitKey = `${type}_limit`;

    // التحقق من وجود المفاتيح
    if (usageData[usageKey] === undefined || planData[limitKey] === undefined) {
      return res.status(400).json({ error: `Invalid limit type: ${type}` });
    }

    const currentUsage = usageData[usageKey] || 0;
    const limit = parseInt(planData[limitKey]);
    const isLastUsage = currentUsage >= limit - 1;

    if (currentUsage >= limit) {
      // خيار إضافي: عند بلوغ الحد، اسمح بالاستخدام عبر خصم cost من bonus (price_offer من plan)
      const offerCost = Number(planData.price_offer || 0);
      let bonusAvailable = false;
      let remainingBonus = 0;

      if (offerCost > 0) {
        const { data: lastBonus, error: bonusError } = await supabase
          .from('ads_payment')
          .select('id, bonus_offer, payment_status, is_paid')
          .eq('user_id', userId)
          .eq('transaction', 'bonus_add')
          .eq('is_paid', true)
          .order('payment_date', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (!bonusError && lastBonus) {
          remainingBonus = Number(lastBonus.bonus_offer || 0);
          bonusAvailable = remainingBonus >= offerCost;
        }
      }

      if (consumeBonusOnLimit && offerCost > 0 && bonusAvailable) {
        const { data: lastBonus, error: bonusError } = await supabase
          .from('ads_payment')
          .select('id, bonus_offer')
          .eq('user_id', userId)
          .eq('transaction', 'bonus_add')
          .eq('is_paid', true)
          .order('payment_date', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (!bonusError && lastBonus && Number(lastBonus.bonus_offer || 0) >= offerCost) {
          const newBonusValue = Number(lastBonus.bonus_offer) - offerCost;
          const { error: updateErr } = await supabase
            .from('ads_payment')
            .update({
              bonus_offer: newBonusValue,
              payment_date: new Date().toISOString(),
              is_paid: true,
              payment_status: 'paid',
              transaction: 'bonus_add',
              Actual_bonus: lastBonus.bonus_offer
            })
            .eq('id', lastBonus.id);

          if (!updateErr) {
            return res.json({
              allowed: true,
              limit,
              currentUsage,
              isLastUsage: false,
              usedBonus: true,
              deductedAmount: offerCost,
              remainingBonus: newBonusValue
            });
          }
          console.error('check-limit: failed to deduct bonus:', updateErr);
        }
      }

      return {
        allowed: false,
        limit,
        currentUsage,
        isLastUsage: false,
        message: 'Limit exceeded',
        bonusAvailable,
        offerCost,
        remainingBonus
      };
    }

    return ({
      allowed: true,
      limit,
      currentUsage,
      isLastUsage
    });

  } catch (error) {
    console.error('Error checking limit:', error);
    throw error;
  }
}
// نقطة نهاية للتحقق من حدود الاستخدام
app.post('/api/check-limit', verifyJwtToken, async (req, res) => {
  const { type, consumeBonusOnLimit = false } = req.body;

  const userId = req.user.id;
  const userEmail = req.user.email;

  if (String(req.user?.role || '').trim().toLowerCase().includes('admin')) {
    return res.json({ allowed: true, limit: null, currentUsage: 0, isLastUsage: false, unlimited: true });
  }

  try {
    const result = await checkUserLimit(
      userId,
      userEmail,
      type,
      consumeBonusOnLimit,
      req.user?.role
    );

    return res.json(result);

  } catch (error) {
    console.error('Error checking limit:', error);

    return res.status(500).json({
      error: error.message || 'Internal server error'
    });
  }
});

// نقطة نهاية لزيادة الاستخدام
app.post('/api/increment-usage', verifyJwtToken, async (req, res) => {
  const { type } = req.body;
  const userId = req.user.id;

  if (!type) return res.status(400).json({ error: 'Type required' });
  if (String(req.user?.role || '').trim().toLowerCase().includes('admin')) {
    return res.json({ success: true, usageSkipped: true, unlimited: true });
  }

  try {
    let rpcName = '';
    if (type === 'search_imei') rpcName = 'increment_search_usage';
    else if (type === 'register_phone') rpcName = 'increment_register_usage';
    else if (type === 'search_history') rpcName = 'increment_search_history';
    else if (type === 'print_history') rpcName = 'increment_print_history';
    else if (type === 'game') rpcName = 'increment_used_game';
    else return res.status(400).json({ error: 'Invalid type' });

    if (type === 'search_imei') {
      await checkUserLimit(userId, req.user?.email, type);
    }

    await refreshPromoQuotaCycle(userId, req.user?.role, req.user?.email);

    const { error } = await supabase.rpc(rpcName, { p_user_id: userId });

    if (error) throw error;

    res.json({ success: true });
  } catch (error) {
    console.error('Error incrementing usage:', error);
    return sendError(res, 500, 'حدث خطأ في الخادم', error);
  }
});

// =================================================================
// 6. تشغيل الخادم
// =================================================================

// نقطة نهاية لإرسال إشعار بريدي للمالك

// نقطة نهاية للبحث عن الهواتف غير المطالب بها الخاصة بالمستخدم (Check Unclaimed Phones)
app.get('/api/check-unclaimed-phones', verifyJwtToken, async (req, res) => {
  try {
    const userEmail = req.user.email;
    console.log(`[Check Unclaimed] Checking for user: ${userEmail}`);

    // جلب الهواتف التي ليس لها user_id
    const { data: phones, error } = await supabase
      .from('registered_phones')
      .select('id, imei, phone_type, email')
      .is('user_id', null);

    if (error) throw error;

    const myPhones = [];

    if (phones && phones.length > 0) {
      console.log(`[Check Unclaimed] Found ${phones.length} phones with null user_id`);
      for (const phone of phones) {
        let decryptedEmail = decryptField(phone.email);

        // تحسين المقارنة: تجاهل حالة الأحرف والمسافات
        if (decryptedEmail && userEmail &&
          decryptedEmail.trim().toLowerCase() === userEmail.trim().toLowerCase()) {
          // فك تشفير البيانات الأخرى للعرض
          let decryptedImei = decryptField(phone.imei);

          myPhones.push({
            id: phone.id,
            imei: decryptedImei,
            phone_type: phone.phone_type
          });
        }
      }
    } else {
      console.log('[Check Unclaimed] No phones found with null user_id');
    }

    res.json({ success: true, phones: myPhones });

  } catch (error) {
    console.error('Error checking unclaimed phones:', error);
    return sendError(res, 500, 'حدث خطأ في الخادم', error);
  }
});

// نقطة نهاية لربط الهاتف بالمستخدم عن طريق البريد الإلكتروني (Claim Phone)
app.post('/api/claim-phone-by-email', verifyJwtToken, async (req, res) => {
  const { imei } = req.body;
  const user = req.user;

  // ✅ Ownership verification: فقط المستخدم نفسه يمكنه المطالبة بهاتفه
  if (!user || !user.id) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!imei) {
    return res.status(400).json({ error: 'IMEI is required' });
  }

  try {
    // 1. التحقق من أن الهاتف موجود وليس له user_id
    // بما أن IMEI مشفر، نحتاج للبحث عنه. 
    // ملاحظة: البحث عن IMEI المشفر يتطلب أن يكون التشفير حتمي (Deterministic) أو البحث في الكل.
    // هنا سنفترض أننا سنبحث في الكل ونطابق (أو إذا كان العميل أرسل الـ IMEI الأصلي، سنبحث عنه في القائمة التي جلبناها سابقاً أو نعيد البحث).
    // للأمان، سنعيد البحث في الهواتف غير المطالب بها.

    const { data: phones, error: fetchError } = await supabase
      .from('registered_phones')
      .select('id, email, user_id, imei, registration_date, created_at')
      .is('user_id', null)
      .order('registration_date', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false, nullsFirst: false })
      .order('id', { ascending: false });

    if (fetchError) throw fetchError;

    const matchingPhones = (phones || []).filter(p => (
      normalizeDigitsOnly(decryptField(p.imei)) === normalizeDigitsOnly(imei) &&
      normalizeTextForCompare(decryptField(p.email)) === normalizeTextForCompare(user.email)
    ));
    matchingPhones.sort((left, right) => {
      const leftDate = Date.parse(left.registration_date || left.created_at || '') || 0;
      const rightDate = Date.parse(right.registration_date || right.created_at || '') || 0;
      return rightDate - leftDate || Number(right.id || 0) - Number(left.id || 0);
    });
    const targetPhone = matchingPhones[0] || null;

    if (!targetPhone) {
      return res.status(404).json({ error: 'Phone not found or email mismatch' });
    }

    // 2. تحديث user_id
    const { error: updateError } = await supabase
      .from('registered_phones')
      .update({ user_id: user.id })
      .eq('id', targetPhone.id);

    if (updateError) throw updateError;

    // 📝 Audit Log: Record phone claim
    await logAudit({
      userId: user.id,
      action: 'claim_phone_by_email',
      resourceType: 'registered_phone',
      resourceId: targetPhone.id,
      oldValues: { user_id: null },
      newValues: { user_id: user.id },
      details: { imei_last_4: imei.slice(-4) },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.json({ success: true, message: 'Phone claimed successfully' });

  } catch (error) {
    console.error('Error claiming phone:', error);
    return sendError(res, 500, 'حدث خطأ في الخادم', error);
  }
});

// Polling worker: periodically query Supabase Admin users and process newly-confirmed users
const ENABLE_POLLING = String(process.env.ENABLE_POLLING || 'false').toLowerCase() === 'true';
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 60 * 1000; // default 60s
const POLL_BATCH_LIMIT = Number(process.env.POLL_BATCH_LIMIT) || 50;

// Poller backoff: if we see repeated 403s, stop polling to avoid noisy logs.
let poller403Count = 0;
const POLLER_403_THRESHOLD = 5; // after 5 consecutive 403s, disable poller in-memory

async function pollConfirmedUsersOnce() {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.warn('[poller] SUPABASE_URL or SUPABASE_SERVICE_KEY missing, skipping poll');
    return;
  }

  try {
    const url = `${SUPABASE_URL.replace(/\/+$/, '')}/admin/v1/users?limit=${POLL_BATCH_LIMIT}`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'apikey': SUPABASE_KEY,
        'Content-Type': 'application/json'
      }
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '<no-body>');
      console.warn('[poller] admin users fetch failed', resp.status, text);
      if (resp.status === 403) {
        poller403Count += 1;
        if (poller403Count >= POLLER_403_THRESHOLD) {
          console.error('[poller] too many 403 responses, disabling poller in-memory to prevent noise');
          // prevent further polling in this process
          return;
        }
      } else {
        // reset counter on non-403
        poller403Count = 0;
      }
      return;
    }

    const users = await resp.json();
    if (!Array.isArray(users) || users.length === 0) return;

    for (const user of users) {
      try {
        if (!user || !user.id) continue;
        if (!user.email_confirmed_at) continue; // only process confirmed users

        // Idempotency: skip if we've already created an application user
        const { data: existingUser, error: existingErr } = await supabase.from('users').select('id').eq('id', user.id).maybeSingle();
        if (existingErr) {
          console.warn('[poller] existing user check error', existingErr);
          continue;
        }
        if (existingUser) continue;

        const email = user.email || user.email_address || '';
        const metadata = user.user_metadata || {};
        // Prevent bringing `username` from auth metadata into application `users` rows
        try { if (metadata && typeof metadata === 'object') { delete metadata.username; } } catch (e) { }

        const owner_name = metadata.full_name || metadata.owner_name || '';
        const store_name = metadata.store_name || '';
        const phone = metadata.phone || '';
        const address = metadata.address || '';
        const business_type = metadata.business_type || '';
        const id_last6 = metadata.id_last6 || '';
        const language = String(metadata.language || 'EN').trim().toUpperCase();

        const encPhone = encryptObject(phone);
        const encFullName = encryptObject(owner_name);
        const encIdLast6 = encryptObject(id_last6);
        const encOwnerName = encryptObject(owner_name);
        const encAddress = encryptObject(address);

        const trialExpiresAt = new Date();
        trialExpiresAt.setDate(trialExpiresAt.getDate() + 30);

        const initialRole = (store_name || business_type) ? 'gold_business' : 'gold_user';

        const userRow = {
          id: user.id,
          email,
          full_name: encFullName,
          phone: encPhone,
          id_last6: encIdLast6,
          language,
          role: initialRole,
          expires_at: trialExpiresAt.toISOString(),
          trial_used: true
        };

        const { data: insertedUser, error: userInsertError } = await supabase.from('users')
          .insert(userRow)
          .select('fcm_token')
          .single();
        if (userInsertError) {
          console.error('[poller] users insert error:', userInsertError);
          continue;
        }

        const businessRow = {
          email,
          store_name,
          owner_name: encOwnerName,
          phone: encPhone,
          address: encAddress,
          business_type,
          id_last6: encIdLast6 ? JSON.stringify(encIdLast6) : null,
          user_id: user.id,
          status: 'pending',
          reason: null,
        };

        const { error: businessInsertError } = await supabase.from('businesses').insert(businessRow);
        if (businessInsertError) {
          console.error('[poller] businesses insert error:', businessInsertError);
          // don't rollback user insert; log and continue
        } else {
          if (insertedUser && insertedUser.fcm_token) {
            try {
              const messaging = getMessaging();
              await messaging.send({
                token: insertedUser.fcm_token,
                notification: {
                  title: '🎉 مرحباً بك في IMEI Safe',
                  body: 'لقد حصلت على باقة Gold مجاناً لمدة 30 يوماً. استمتع بجميع المميزات الآن.',
                },
                data: {
                  type: 'welcome_trial',
                  plan: 'gold',
                },
              });

              await logAudit({
                userId: user.id,
                action: 'welcome_gold_notification_sent',
                resourceType: 'users',
                resourceId: user.id,
                details: {
                  type: 'welcome_trial',
                  plan: 'gold'
                },
                ip: null,
                userAgent: null
              });
            } catch (notificationError) {
              console.error('[poller] welcome_gold_notification_failed:', notificationError);
            }
          }
          // ✅ SECURITY: طباعة البريد الإلكتروني تقتصر على وضع التطوير فقط
          if (process.env.NODE_ENV !== 'production') {
            console.log('[poller] processed confirmed user', user.id, email);
          } else {
            console.log('[poller] processed confirmed user id:', user.id);
          }
        }

      } catch (inner) {
        console.error('[poller] error processing user', inner);
      }
    }

  } catch (e) {
    console.error('[poller] unexpected error', e);
  }
}

// Start the poller if enabled
if (ENABLE_POLLING) {
  console.log('[poller] ENABLE_POLLING=true -> starting Supabase confirmed-user poller, interval(ms)=', POLL_INTERVAL_MS);
  // run immediately then interval
  pollConfirmedUsersOnce().catch(e => console.error('[poller] initial run failed', e));
  setInterval(() => pollConfirmedUsersOnce().catch(e => console.error('[poller] run failed', e)), POLL_INTERVAL_MS);
} else {
  console.log('[poller] ENABLE_POLLING not enabled. To enable set ENABLE_POLLING=true in .env');
}

const EXPIRE_TRIAL_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

async function expireTrialPlans() {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.warn('[expireTrialPlans] SUPABASE_URL or SUPABASE_SERVICE_KEY missing, skipping trial expiry check');
    return;
  }

  try {
    const nowIso = new Date().toISOString();
    const { data: expiredUsers, error: selectErr } = await supabase
      .from('users')
      .select('id, role, expires_at')
      .in('role', ['gold_user', 'gold_business'])
      .eq('trial_used', true)
      .lt('expires_at', nowIso);

    if (selectErr) {
      console.error('[expireTrialPlans] select error:', selectErr);
      return;
    }

    if (!expiredUsers || expiredUsers.length === 0) {
      return;
    }

    for (const user of expiredUsers) {
      try {
        const newRole = user.role === 'gold_business' ? 'free_business' : 'free_user';
        const { error: updateErr } = await supabase
          .from('users')
          .update({ role: newRole, expires_at: null })
          .eq('id', user.id);

        if (updateErr) {
          console.error('[expireTrialPlans] update error for user', user.id, updateErr);
          continue;
        }

        await logAudit({
          userId: user.id,
          action: 'gold_trial_expired',
          resourceType: 'users',
          resourceId: user.id,
          oldValues: { role: user.role, expires_at: user.expires_at || null },
          newValues: { role: newRole, expires_at: null },
          details: { reason: 'trial expired' },
          ip: null,
          userAgent: null
        });
      } catch (userErr) {
        console.error('[expireTrialPlans] error processing expired user', user && user.id, userErr);
      }
    }
  } catch (err) {
    console.error('[expireTrialPlans] unexpected error:', err);
  }
}

expireTrialPlans().catch((e) => console.error('[expireTrialPlans] initial run failed', e));
setInterval(() => expireTrialPlans().catch((e) => console.error('[expireTrialPlans] run failed', e)), EXPIRE_TRIAL_INTERVAL_MS);

app.post('/api/internal/quick-report-expiry-notifications', async (req, res) => {
  const expectedSecret = process.env.QUICK_REPORT_EXPIRY_WEBHOOK_SECRET;
  const receivedSecret = req.get('x-quick-report-expiry-secret') || '';

  if (!expectedSecret) {
    console.error('[quickReportExpiryPush] webhook secret is not configured.');
    return res.status(503).json({ success: false, error: 'webhook_not_configured' });
  }

  const expectedSecretBuffer = Buffer.from(expectedSecret, 'utf8');
  const receivedSecretBuffer = Buffer.from(receivedSecret, 'utf8');
  if (
    expectedSecretBuffer.length !== receivedSecretBuffer.length ||
    !crypto.timingSafeEqual(expectedSecretBuffer, receivedSecretBuffer)
  ) {
    return res.status(401).json({ success: false, error: 'unauthorized' });
  }

  const notificationIds = req.body?.notification_ids;
  if (!Array.isArray(notificationIds) || notificationIds.length > 100) {
    return res.status(400).json({ success: false, error: 'invalid_notification_ids' });
  }

  const ids = [...new Set(notificationIds.filter((id) => typeof id === 'string' && id.length <= 100))];
  if (ids.length === 0) return res.json({ success: true, sent: 0, skipped: 0, failed: 0 });

  try {
    const { data: notifications, error: notificationsError } = await supabase
      .from('notifications')
      .select('id, user_id, title, body, metadata')
      .eq('notification_type', 'quick_report_expired')
      .in('id', ids);

    if (notificationsError) throw notificationsError;

    const pendingNotifications = (notifications || []).map((notification) => {
      let metadata = notification.metadata;
      if (typeof metadata === 'string') {
        try {
          metadata = JSON.parse(metadata);
        } catch (error) {
          throw new Error(`Invalid notification metadata for ${notification.id}: ${error.message}`);
        }
      }

      return {
        ...notification,
        metadata: metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {},
      };
    }).filter((notification) => (
      notification.metadata.source === 'quick_report_expiry' &&
      notification.metadata.push_sent !== true
    ));
    const userIds = [...new Set(pendingNotifications.map((notification) => notification.user_id).filter(Boolean))];
    let usersById = new Map();

    if (userIds.length > 0) {
      const { data: users, error: usersError } = await supabase
        .from('users')
        .select('id, fcm_token')
        .in('id', userIds);

      if (usersError) throw usersError;
      usersById = new Map((users || []).map((user) => [String(user.id), user]));
    }

    let sent = 0;
    let skipped = 0;
    let failed = 0;

    for (const notification of pendingNotifications) {
      const metadata = notification.metadata || {};
      const previousAttempts = Number(metadata.push_attempts) || 0;
      const nextAttempts = previousAttempts + 1;
      const user = usersById.get(String(notification.user_id));

      if (!user?.fcm_token) {
        const { error: updateError } = await supabase
          .from('notifications')
          .update({
            metadata: JSON.stringify({
              ...metadata,
              push_attempts: nextAttempts,
              push_sent: true,
              push_skipped: 'no_fcm_token',
            }),
          })
          .eq('id', notification.id);

        if (updateError) {
          console.error('[quickReportExpiryPush] could not mark notification without token:', updateError);
          failed += 1;
        } else {
          skipped += 1;
        }
        continue;
      }

      try {
        await sendFCMNotificationV1({
          token: user.fcm_token,
          title: notification.title,
          body: notification.body,
          data: {
            type: 'quick_report_expired',
            notification_id: String(notification.id),
            report_id: String(metadata.report_id || ''),
          },
        });

        const { error: updateError } = await supabase
          .from('notifications')
          .update({
            metadata: JSON.stringify({
              ...metadata,
              push_attempts: nextAttempts,
              push_sent: true,
              push_sent_at: new Date().toISOString(),
              last_push_error: null,
            }),
          })
          .eq('id', notification.id);

        if (updateError) throw updateError;
        sent += 1;
      } catch (pushError) {
        const errorMessage = String(pushError?.message || pushError).slice(0, 500);
        const { error: updateError } = await supabase
          .from('notifications')
          .update({
            metadata: JSON.stringify({
              ...metadata,
              push_attempts: nextAttempts,
              push_sent: nextAttempts >= 10,
              last_push_error: errorMessage,
            }),
          })
          .eq('id', notification.id);

        console.error('[quickReportExpiryPush] FCM delivery failed:', pushError);
        if (updateError) console.error('[quickReportExpiryPush] could not record FCM failure:', updateError);
        failed += 1;
      }
    }

    return res.json({ success: true, sent, skipped, failed });
  } catch (error) {
    console.error('[quickReportExpiryPush] notification dispatch failed:', error);
    return res.status(500).json({ success: false, error: 'notification_dispatch_failed' });
  }
});

const PORT = process.env.PORT || 3000;

// Start server and attach robust error handlers to avoid unhandled 'error' events
const server = app.listen(PORT, () => console.log('Server listening on port', PORT));

server.on('error', (err) => {
  try {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Another process may be running.`);
      console.error('If you expect to run only one instance, stop the other process or change PORT.');
      // do not exit abruptly here; surface the error and keep process alive for debugging
    } else {
      console.error('Server error event:', err && err.stack ? err.stack : err);
    }
  } catch (e) {
    console.error('Error while handling server error event', e);
  }
});

// Global handlers to log uncaught exceptions and unhandled rejections. Do not force-exit
process.on('uncaughtException', (err) => {
  try {
    console.error('Uncaught exception (logged, process will NOT exit):', err && err.stack ? err.stack : err);
    // attempt graceful shutdown of server sockets so existing connections close
    try { server && server.close(); } catch (closeErr) { console.error('Error closing server after uncaughtException', closeErr); }
  } catch (e) {
    console.error('Error in uncaughtException handler', e);
  }
});

process.on('unhandledRejection', (reason, promise) => {
  try {
    console.error('Unhandled rejection (logged, process will NOT exit). Promise:', promise, 'reason:', reason);
    try { server && server.close(); } catch (closeErr) { console.error('Error closing server after unhandledRejection', closeErr); }
  } catch (e) {
    console.error('Error in unhandledRejection handler', e);
  }
});

// Graceful shutdown on SIGINT/SIGTERM
['SIGINT', 'SIGTERM'].forEach(sig => {
  process.on(sig, () => {
    console.log(`Received ${sig}, shutting down server gracefully...`);
    try {
      server && server.close(() => {
        console.log('Server closed');
        process.exit(0);
      });
      // Force exit if not closed within timeout
      setTimeout(() => {
        console.warn('Force exiting after timeout');
        process.exit(1);
      }, 5000).unref();
    } catch (e) {
      console.error('Error during shutdown', e);
      process.exit(1);
    }
  });
});

// periodic heartbeat log to help detect silent exits
setInterval(() => {
  process.stdout.write('.');
}, 60 * 1000).unref();
