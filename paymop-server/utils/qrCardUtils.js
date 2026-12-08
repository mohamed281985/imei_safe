import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import sharp from 'sharp';
import qrcode from 'qrcode';

const QR_BUCKET = 'registerphone';
const BUSINESS_LOGO_BUCKET = 'business-store-logos';
const RECOVERY_BASE_URL = 'https://app.imeisafe.me';
const CARD_WIDTH = 1200;
const CARD_HEIGHT = 1800;
const RECOVERY_CARD_LOGO_SCALE = 1.69;
const RECOVERY_CARD_LAYOUT_VERSION = 3;
const TEMPLATE_BASE_WIDTH = 704;
const TEMPLATE_BASE_HEIGHT = 1493;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMPLATE_PATH = path.resolve(__dirname, '../card-template.png');

export const generateQrToken = () => {
  return crypto.randomBytes(18).toString('base64url');
};

export const generateDeviceCode = () => {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 10; i += 1) {
    const idx = crypto.randomInt(0, alphabet.length);
    code += alphabet[idx];
  }
  return code;
};

export const normalizeStoragePath = (value) => {
  if (!value) return null;
  let input = String(value).trim();
  if (input.startsWith('http')) {
    try {
      const url = new URL(input);
      const fullPath = url.pathname;
      const registerphoneSegment = '/registerphone/';
      const idx = fullPath.indexOf(registerphoneSegment);
      if (idx !== -1) {
        return fullPath.slice(idx + registerphoneSegment.length);
      }
      return fullPath.replace(/^\/+/, '');
    } catch (e) {
      input = input.replace(/^https?:\/\//, '');
    }
  }
  input = input.replace(/^\/+/, '');
  if (input.startsWith('registerphone/')) {
    return input.slice('registerphone/'.length);
  }
  return input;
};

export const generateQrImage = async (qrUrl) => {
  return qrcode.toBuffer(qrUrl, {
    type: 'png',
    width: 640,
    margin: 1,
    errorCorrectionLevel: 'H'
  });
};

export const getActiveStoreReferralBusinessId = async (supabase, phoneRegistrationId) => {
  if (!phoneRegistrationId) return null;

  const { data, error } = await supabase
    .from('store_referral_rewards')
    .select('business_id')
    .eq('phone_registration_id', phoneRegistrationId)
    .eq('status', 'active')
    .maybeSingle();
  if (error) throw error;
  return data?.business_id || null;
};

const getApprovedStoreLogoBuffer = async (supabase, businessId) => {
  if (!businessId) return null;

  const { data: business, error: businessError } = await supabase
    .from('businesses')
    .select('id, store_logo_path, store_logo_review_status')
    .eq('id', businessId)
    .maybeSingle();
  if (businessError) throw businessError;
  if (!business || business.store_logo_review_status !== 'approved' || !business.store_logo_path) return null;

  const logoPath = String(business.store_logo_path);
  if (!logoPath.startsWith(`${business.id}/`) || logoPath.includes('..') || logoPath.split('/').length !== 2) {
    throw new Error('Approved business logo path is invalid.');
  }

  const { data: logoFile, error: downloadError } = await supabase.storage
    .from(BUSINESS_LOGO_BUCKET)
    .download(logoPath);
  if (downloadError) throw downloadError;
  if (!logoFile) throw new Error('Approved business logo was not found.');

  return {
    buffer: Buffer.from(await logoFile.arrayBuffer()),
    fingerprint: crypto
      .createHash('sha256')
      .update(`${logoPath}|${RECOVERY_CARD_LOGO_SCALE}|${RECOVERY_CARD_LAYOUT_VERSION}`)
      .digest('hex')
      .slice(0, 12)
  };
};

export const generateRecoveryCard = async ({ qrUrl, deviceCode, storeLogoBuffer = null }) => {
  const qrBuffer = await generateQrImage(qrUrl);
  const background = fs.existsSync(TEMPLATE_PATH)
    ? await sharp(TEMPLATE_PATH).png().toBuffer()
    : await sharp({
        create: {
          width: CARD_WIDTH,
          height: CARD_HEIGHT,
          channels: 4,
          background: '#f8fafc'
        }
      }).png().toBuffer();
  const backgroundMetadata = await sharp(background).metadata();
  if (!backgroundMetadata.width || !backgroundMetadata.height) {
    throw new Error('Recovery card template dimensions are unavailable.');
  }
  const scaleX = backgroundMetadata.width / TEMPLATE_BASE_WIDTH;
  const scaleY = backgroundMetadata.height / TEMPLATE_BASE_HEIGHT;
  const elementScale = Math.min(scaleX, scaleY);

  // تحديد مكان وضع رمز QR في القالب (في المكان المخصص له)
  const qrPosition = {
    left: Math.round(149 * scaleX),
    top: Math.round(532 * scaleY)
  };

  // إنشاء صورة لمعرف الجهاز كنص واضح باستخدام SVG
  const deviceCodeWidth = Math.round(400 * scaleX);
  const deviceCodeHeight = Math.round(100 * scaleY);
  const svgText = `
    <svg width="${deviceCodeWidth}" height="${deviceCodeHeight}" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="rgba(255,255,255,0)" />
      <text x="50%" y="50%" font-family="Arial, sans-serif" font-size="${Math.round(25 * scaleY)}" font-weight="bold" fill="#000000" text-anchor="middle" dominant-baseline="middle">
        ${deviceCode}
      </text>
    </svg>
  `;
  const deviceCodeImage = Buffer.from(svgText, 'utf-8');

  // تحديد مكان وضع رمز الجهاز في القالب (أسفل المنتصف)
  const deviceCodePosition = {
    left: Math.round(300 * scaleX),
    top: Math.round(1180 * scaleY)
  };
  const qrSize = Math.round(405 * elementScale);
  const resizedQr = await sharp(qrBuffer)
    .resize(qrSize, qrSize)
    .png()
    .toBuffer();
  const composites = [
    {
      input: resizedQr,
      left: qrPosition.left,
      top: qrPosition.top
    },
    {
      input: deviceCodeImage,
      left: deviceCodePosition.left,
      top: deviceCodePosition.top
    }
  ];

  if (storeLogoBuffer) {
    const maxLogoWidth = Math.round(backgroundMetadata.width * 0.28 * RECOVERY_CARD_LOGO_SCALE);
    const maxLogoHeight = Math.round(backgroundMetadata.height * 0.08 * RECOVERY_CARD_LOGO_SCALE);
    const resizedLogo = await sharp(storeLogoBuffer, { limitInputPixels: 16000000 })
      .resize(maxLogoWidth, maxLogoHeight, { fit: 'inside' })
      .png()
      .toBuffer();
    const logoMetadata = await sharp(resizedLogo).metadata();
    if (!logoMetadata.width || !logoMetadata.height) {
      throw new Error('Approved business logo dimensions are unavailable.');
    }

    const logoTop = Math.min(
      Math.round(backgroundMetadata.height * 0.86),
      backgroundMetadata.height - logoMetadata.height - Math.round(backgroundMetadata.height * 0.03)
    );
    composites.push({
      input: resizedLogo,
      left: Math.round((backgroundMetadata.width - logoMetadata.width) / 2),
      top: Math.max(0, logoTop)
    });
  }

  // دمج جميع العناصر معًا
  return await sharp(background)
    .composite(composites)
    .png()
    .toBuffer();
};


export const uploadCard = async (supabase, storagePath, buffer) => {
  const { error } = await supabase.storage.from(QR_BUCKET).upload(storagePath, buffer, {
    contentType: 'image/png',
    upsert: true
  });
  if (error) {
    throw error;
  }
  return storagePath;
};

export const deleteOldCard = async (supabase, rawPath) => {
  const storagePath = normalizeStoragePath(rawPath);
  if (!storagePath) return;

  const { error } = await supabase.storage.from(QR_BUCKET).remove([storagePath]);
  if (error && !String(error.message || '').toLowerCase().includes('not found')) {
    console.warn('deleteOldCard error:', error);
  }
};

export const signStorageUrl = async (supabase, rawPath, expiresIn = 300) => {
  const storagePath = normalizeStoragePath(rawPath);
  if (!storagePath) return null;
  const { data, error } = await supabase.storage.from(QR_BUCKET).createSignedUrl(storagePath, expiresIn);
  if (error) {
    console.error('signStorageUrl error:', error);
    return null;
  }
  return data?.signedUrl || null;
};

export const createOrRefreshRecoveryCard = async (
  supabase,
  registeredPhone,
  { forceRefresh = false, storeLogoBusinessId = null, lookupStoreReferral = false } = {}
) => {
  const shouldRotateQr = forceRefresh || !registeredPhone.qr_token || !registeredPhone.device_code;

  const token = shouldRotateQr ? generateQrToken() : registeredPhone.qr_token;
  const deviceCode = shouldRotateQr ? generateDeviceCode() : registeredPhone.device_code;
  const qrUrl = `${RECOVERY_BASE_URL}/found/${token}`;

  let businessId = storeLogoBusinessId;
  if (!businessId && lookupStoreReferral) {
    businessId = await getActiveStoreReferralBusinessId(supabase, registeredPhone.id);
  }
  const approvedStoreLogo = businessId
    ? await getApprovedStoreLogoBuffer(supabase, businessId)
    : null;
  const filePath = approvedStoreLogo
    ? `qr-cards/${token}-logo-${approvedStoreLogo.fingerprint}.png`
    : `qr-cards/${token}.png`;
  const previousPath = normalizeStoragePath(registeredPhone.qr_card_url);

  if (
    !shouldRotateQr
    && previousPath === filePath
    && registeredPhone.qr_card_url
  ) {
    return registeredPhone;
  }

  const cardBuffer = await generateRecoveryCard({
    qrUrl,
    deviceCode,
    storeLogoBuffer: approvedStoreLogo?.buffer || null
  });
  await uploadCard(supabase, filePath, cardBuffer);

  const { data, error } = await supabase
    .from('registered_phones')
    .update({
      qr_token: token,
      device_code: deviceCode,
      qr_card_url: filePath,
      qr_created_at: new Date().toISOString()
    })
    .eq('id', registeredPhone.id)
    .select()
    .maybeSingle();

  if (error) {
    throw error;
  }

  if (previousPath && previousPath !== filePath) {
    await deleteOldCard(supabase, previousPath);
  }

  return data;
};

export const reissueRecoveryCardImage = async (supabase, registeredPhone) => {
  if (!registeredPhone?.id || !registeredPhone.qr_token || !registeredPhone.device_code || !registeredPhone.qr_card_url) {
    throw new Error('Registered phone is missing recovery card data.');
  }

  const storagePath = normalizeStoragePath(registeredPhone.qr_card_url);
  if (!storagePath || !storagePath.startsWith('qr-cards/')) {
    throw new Error('Registered phone has an invalid recovery card storage path.');
  }

  const updatedPhone = await createOrRefreshRecoveryCard(supabase, registeredPhone, {
    lookupStoreReferral: true
  });
  return updatedPhone?.qr_card_url || storagePath;
};

export const getRecoveryCard = async (supabase, registeredPhone) => {
  if (!registeredPhone.qr_token || !registeredPhone.device_code || !registeredPhone.qr_card_url) {
    return await createOrRefreshRecoveryCard(supabase, registeredPhone, { forceRefresh: false });
  }

  const signedUrl = await signStorageUrl(supabase, registeredPhone.qr_card_url);
  return {
    ...registeredPhone,
    qr_card_signed_url: signedUrl
  };
}
