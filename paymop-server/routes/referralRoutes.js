import crypto from 'crypto';
import express from 'express';
import sharp from 'sharp';
import { fileTypeFromBuffer } from 'file-type';

const LOGO_BUCKET = 'business-store-logos';
const MAX_LOGO_BYTES = 5 * 1024 * 1024;

const getLogoUrl = (supabase, business, value) => {
  const path = String(value || '');
  if (!path.startsWith(`${business.id}/`) || path.includes('..') || path.split('/').length !== 2) return null;
  return supabase.storage.from(LOGO_BUCKET).getPublicUrl(path).data.publicUrl || null;
};

const getStoreLogoUrl = (supabase, business) => {
  if (business.store_logo_review_status && business.store_logo_review_status !== 'approved') return null;
  return getLogoUrl(supabase, business, business.store_logo_path);
};

const getPendingStoreLogoUrl = (supabase, business) => {
  if (business.store_logo_review_status !== 'pending') return null;
  return getLogoUrl(supabase, business, business.pending_store_logo_path);
};

const getStoreReferralPhonePoints = async (supabase) => {
  const { data, error } = await supabase
    .from('store_referral_settings')
    .select('phone_registration_points')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('Store referral phone points setting is missing');
  return Number(data.phone_registration_points);
};

export function registerReferralRoutes({ app, supabase, supabaseUrl, verifyJwtToken, csrfProtection, paymentLimiter, rateLimitMiddleware, encryptFieldForStorage, sendError }) {
  app.get('/api/business/store-logo', verifyJwtToken, async (req, res) => {
    try {
      const { data: business, error } = await supabase
        .from('businesses')
        .select('id, store_logo_path, pending_store_logo_path, store_logo_review_status')
        .eq('user_id', req.user.id)
        .maybeSingle();
      if (error) throw error;
      if (!business) return res.status(404).json({ success: false, error: 'business_not_found' });

      return res.json({
        success: true,
        storeLogoPath: business.store_logo_review_status === 'approved' ? business.store_logo_path || null : null,
        logoUrl: getStoreLogoUrl(supabase, business),
        pendingStoreLogoPath: business.pending_store_logo_path || null,
        pendingLogoUrl: getPendingStoreLogoUrl(supabase, business),
        logoReviewStatus: business.store_logo_review_status || 'approved',
      });
    } catch (error) {
      console.error('/api/business/store-logo GET error:', error);
      return sendError(res, 500, 'تعذر تحميل شعار المحل', error);
    }
  });

  app.put(
    '/api/business/store-logo',
    verifyJwtToken,
    express.raw({ type: 'application/octet-stream', limit: MAX_LOGO_BYTES }),
    async (req, res) => {
      let uploadedPath = '';
      try {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          return res.status(400).json({ success: false, error: 'logo_file_required' });
        }

        const detectedType = await fileTypeFromBuffer(req.body);
        if (!detectedType?.mime.startsWith('image/')) {
          return res.status(415).json({ success: false, error: 'unsupported_logo_type' });
        }

        let normalizedLogo;
        try {
          normalizedLogo = await sharp(req.body, { limitInputPixels: 16000000 })
            .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
            .png({ compressionLevel: 9 })
            .toBuffer();
        } catch (imageError) {
          console.warn('Invalid or unsupported business logo image:', imageError);
          return res.status(400).json({ success: false, error: 'invalid_logo_image' });
        }
        if (normalizedLogo.length > MAX_LOGO_BYTES) {
          return res.status(413).json({ success: false, error: 'logo_file_too_large' });
        }

        const { data: business, error: businessError } = await supabase
          .from('businesses')
          .select('id, user_id, store_logo_path, pending_store_logo_path')
          .eq('user_id', req.user.id)
          .maybeSingle();
        if (businessError) throw businessError;
        if (!business) return res.status(404).json({ success: false, error: 'business_not_found' });

        uploadedPath = `${business.id}/${crypto.randomUUID()}.png`;
        const { error: uploadError } = await supabase.storage
          .from(LOGO_BUCKET)
          .upload(uploadedPath, normalizedLogo, {
            contentType: 'image/png',
            cacheControl: '86400',
            upsert: false,
          });
        if (uploadError) throw uploadError;

        const { data: updatedBusiness, error: updateError } = await supabase
          .from('businesses')
          .update({
            pending_store_logo_path: uploadedPath,
            store_logo_review_status: 'pending',
            store_logo_submitted_at: new Date().toISOString(),
            store_logo_reviewed_at: null,
            store_logo_reviewed_by: null,
          })
          .eq('id', business.id)
          .eq('user_id', req.user.id)
          .select('pending_store_logo_path')
          .maybeSingle();
        if (updateError) throw updateError;
        if (!updatedBusiness) throw new Error('Business logo submission affected no rows');

        const oldPath = String(business.pending_store_logo_path || '');
        if (oldPath && oldPath !== uploadedPath && oldPath.startsWith(`${business.id}/`) && !oldPath.includes('..')) {
          const { error: removeError } = await supabase.storage.from(LOGO_BUCKET).remove([oldPath]);
          if (removeError) console.warn('Could not remove previous pending business logo:', removeError.message);
        }

        const pendingLogoUrl = getPendingStoreLogoUrl(supabase, {
          ...business,
          pending_store_logo_path: uploadedPath,
          store_logo_review_status: 'pending',
        });
        return res.json({
          success: true,
          storeLogoPath: null,
          pendingStoreLogoPath: uploadedPath,
          logoUrl: null,
          pendingLogoUrl,
          logoReviewStatus: 'pending',
        });
      } catch (error) {
        if (uploadedPath) {
          const { error: cleanupError } = await supabase.storage.from(LOGO_BUCKET).remove([uploadedPath]);
          if (cleanupError) console.warn('Could not clean up failed business logo upload:', cleanupError.message);
        }
        console.error('/api/business/store-logo error:', error);
        return sendError(res, 500, 'تعذر حفظ شعار المحل', error);
      }
    }
  );

  app.get('/api/referral/resolve/:code', async (req, res) => {
    try {
      const code = String(req.params.code || '').trim();
      if (!code || code.length > 128) {
        return res.status(400).json({ success: false, error: 'invalid_referral_code' });
      }

      const { data: business, error } = await supabase
        .from('businesses')
        .select('id, store_name, store_logo_path, store_logo_review_status, website_url, referral_enabled, status')
        .eq('referral_code', code)
        .maybeSingle();

      if (error) throw error;
      if (!business || business.status !== 'approved' || business.referral_enabled !== true) {
        return res.status(404).json({ success: false, error: 'referral_not_available' });
      }
      const phoneRegistrationPoints = await getStoreReferralPhonePoints(supabase);

      return res.json({
        success: true,
        business: {
          id: business.id,
          name: business.store_name || '',
          logoUrl: getStoreLogoUrl(supabase, business),
          websiteUrl: business.website_url || null,
          phoneRegistrationPoints
        }
      });
    } catch (error) {
      console.error('/api/referral/resolve error:', error);
      return sendError(res, 500, 'تعذر التحقق من رمز الإحالة', error);
    }
  });

  app.get('/api/business/referral-info', verifyJwtToken, async (req, res) => {
    try {
      const { data: business, error: businessError } = await supabase
        .from('businesses')
        .select('id, store_name, store_logo_path, store_logo_review_status, website_url, status, referral_code, referral_enabled')
        .eq('user_id', req.user.id)
        .maybeSingle();

      if (businessError) throw businessError;
      if (!business) return res.status(404).json({ success: false, error: 'business_not_found' });
      const phoneRegistrationPoints = await getStoreReferralPhonePoints(supabase);

      const { data: code } = await supabase.rpc('ensure_store_referral_code', {
        p_business_id: business.id
      });

      const referralCode = code || business.referral_code;
      if (!referralCode) throw new Error('Referral code could not be generated');

      const [{ data: points }, { data: rewards }] = await Promise.all([
        supabase
          .from('business_points')
          .select('points, updated_at')
          .eq('business_id', business.id)
          .maybeSingle(),
        supabase
          .from('store_referral_rewards')
          .select('id, points, status, created_at, reversed_at')
          .eq('business_id', business.id)
          .order('created_at', { ascending: false })
          .limit(50)
      ]);

      return res.json({
        success: true,
        referralCode,
        referralEnabled: business.referral_enabled !== false,
        phoneRegistrationPoints,
        points: Number(points?.points) || 0,
        rewards: rewards || [],
        business: {
          id: business.id,
          name: business.store_name || '',
          logoUrl: getStoreLogoUrl(supabase, business),
          websiteUrl: business.website_url || null,
          status: business.status || null
        }
      });
    } catch (error) {
      console.error('/api/business/referral-info error:', error);
      return sendError(res, 500, 'تعذر تحميل بيانات إحالة المحل', error);
    }
  });

  app.get('/api/business/referral-ad-prices', verifyJwtToken, async (req, res) => {
    try {
      if (!String(req.user?.role || '').toLowerCase().includes('business')) {
        return res.status(403).json({ success: false, error: 'business_account_required' });
      }

      const { data: business, error: businessError } = await supabase
        .from('businesses')
        .select('id')
        .eq('user_id', req.user.id)
        .maybeSingle();
      if (businessError) throw businessError;
      if (!business) return res.status(404).json({ success: false, error: 'business_not_found' });

      const [{ data: prices, error: pricesError }, { data: balance, error: balanceError }] = await Promise.all([
        supabase
          .from('business_referral_ad_prices')
          .select('duration_days, points_cost, is_active')
          .order('duration_days', { ascending: true }),
        supabase
          .from('business_points')
          .select('points')
          .eq('business_id', business.id)
          .maybeSingle(),
      ]);
      if (pricesError) throw pricesError;
      if (balanceError) throw balanceError;

      return res.json({
        success: true,
        points: Number(balance?.points) || 0,
        prices: prices || [],
      });
    } catch (error) {
      console.error('/api/business/referral-ad-prices error:', error);
      return sendError(res, 500, 'تعذر تحميل أسعار إعلان النقاط', error);
    }
  });

  app.post(
    '/api/business/referral-ad-publish',
    verifyJwtToken,
    paymentLimiter,
    rateLimitMiddleware({ windowMs: 15 * 60 * 1000, max: 5 }),
    csrfProtection,
    async (req, res) => {
      try {
        const userId = req.user?.id;
        if (!userId || !String(req.user?.role || '').toLowerCase().includes('business')) {
          return res.status(403).json({ success: false, error: 'business_account_required' });
        }

        const requestId = String(req.body?.requestId || '');
        const durationDays = Number(req.body?.durationDays);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
          return res.status(400).json({ success: false, error: 'invalid_request_id' });
        }
        if (![3, 7, 15].includes(durationDays)) {
          return res.status(400).json({ success: false, error: 'invalid_ad_duration' });
        }

        const imageUrl = String(req.body?.imageUrl || '');
        let parsedImageUrl;
        try {
          parsedImageUrl = new URL(imageUrl);
        } catch {
          return res.status(400).json({ success: false, error: 'invalid_ad_image' });
        }

        const supabaseOrigin = new URL(supabaseUrl).origin;
        let imagePath;
        try {
          imagePath = decodeURIComponent(parsedImageUrl.pathname);
        } catch {
          return res.status(400).json({ success: false, error: 'invalid_ad_image' });
        }
        const ownedImagePrefix = `/storage/v1/object/public/advertisements/ads/${userId}/`;
        if (parsedImageUrl.origin !== supabaseOrigin || !imagePath.startsWith(ownedImagePrefix) || imagePath.includes('..')) {
          return res.status(400).json({ success: false, error: 'invalid_ad_image' });
        }

        const phone = String(req.body?.phone || '').replace(/[^\d+]/g, '');
        if (!/^\+?\d{7,16}$/.test(phone)) {
          return res.status(400).json({ success: false, error: 'invalid_phone' });
        }
        const countryCode = String(req.body?.countryCode || '').replace(/[^\d+]/g, '').slice(0, 5);
        const latitude = req.body?.latitude == null ? null : Number(req.body.latitude);
        const longitude = req.body?.longitude == null ? null : Number(req.body.longitude);
        if ((latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90))
          || (longitude !== null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180))) {
          return res.status(400).json({ success: false, error: 'invalid_ad_location' });
        }

        const { data: business, error: businessError } = await supabase
          .from('businesses')
          .select('id, status')
          .eq('user_id', userId)
          .maybeSingle();
        if (businessError) throw businessError;
        if (!business || business.status !== 'approved') {
          return res.status(403).json({ success: false, error: 'approved_business_required' });
        }

        const { data: result, error: redemptionError } = await supabase.rpc('publish_business_ad_with_referral_points', {
          p_user_id: userId,
          p_business_id: business.id,
          p_request_id: requestId,
          p_ad_data: {
            duration_days: durationDays,
            image_url: imageUrl,
            whatsapp: req.body?.whatsapp === true,
            latitude,
            longitude,
            phone: encryptFieldForStorage(phone),
            country_code: countryCode,
          },
        });
        if (redemptionError) throw redemptionError;

        if (!result?.success) {
          const status = result?.reason === 'insufficient_points' || result?.reason === 'duration_unavailable' ? 409 : 400;
          const message = result?.reason === 'insufficient_points'
            ? 'رصيد نقاط الإحالات غير كافٍ لهذه المدة'
            : result?.reason === 'duration_unavailable'
              ? 'الاستبدال بهذه المدة غير متاح حالياً'
              : 'مدة الإعلان غير صالحة';
          return res.status(status).json({ success: false, error: message, ...result });
        }

        return res.json({ success: true, ...result });
      } catch (error) {
        console.error('/api/business/referral-ad-publish error:', error);
        return sendError(res, 500, 'تعذر نشر الإعلان بالنقاط', error);
      }
    }
  );

  app.get('/api/admin/referral-ad-prices', verifyJwtToken, async (req, res) => {
    if (!String(req.user?.role || '').toLowerCase().includes('admin')) {
      return res.status(403).json({ success: false, error: 'admin_required' });
    }

    try {
      const [{ data: prices, error: pricesError }, phoneRegistrationPoints] = await Promise.all([
        supabase
          .from('business_referral_ad_prices')
          .select('duration_days, points_cost, is_active, updated_at, updated_by')
          .order('duration_days', { ascending: true }),
        getStoreReferralPhonePoints(supabase),
      ]);
      if (pricesError) throw pricesError;
      return res.json({ success: true, prices: prices || [], phoneRegistrationPoints });
    } catch (error) {
      console.error('/api/admin/referral-ad-prices GET error:', error);
      return sendError(res, 500, 'تعذر تحميل أسعار إعلانات النقاط', error);
    }
  });

  app.patch('/api/admin/referral-ad-prices/phone-registration', verifyJwtToken, csrfProtection, async (req, res) => {
    if (!String(req.user?.role || '').toLowerCase().includes('admin')) {
      return res.status(403).json({ success: false, error: 'admin_required' });
    }

    const phoneRegistrationPoints = Number(req.body?.phoneRegistrationPoints);
    if (!Number.isSafeInteger(phoneRegistrationPoints)
      || phoneRegistrationPoints < 0
      || phoneRegistrationPoints > 1000000) {
      return res.status(400).json({ success: false, error: 'invalid_referral_phone_points' });
    }

    try {
      const { data, error } = await supabase
        .from('store_referral_settings')
        .update({
          phone_registration_points: phoneRegistrationPoints,
          updated_at: new Date().toISOString(),
          updated_by: req.user.id,
        })
        .eq('id', 1)
        .select('phone_registration_points')
        .maybeSingle();
      if (error) throw error;
      if (!data) return res.status(404).json({ success: false, error: 'referral_phone_points_not_found' });
      return res.json({ success: true, phoneRegistrationPoints: Number(data.phone_registration_points) });
    } catch (error) {
      console.error('/api/admin/referral-ad-prices/phone-registration PATCH error:', error);
      return sendError(res, 500, 'تعذر تحديث نقاط الإحالة لكل هاتف', error);
    }
  });

  app.patch('/api/admin/referral-ad-prices/:durationDays', verifyJwtToken, csrfProtection, async (req, res) => {
    if (!String(req.user?.role || '').toLowerCase().includes('admin')) {
      return res.status(403).json({ success: false, error: 'admin_required' });
    }

    const durationDays = Number(req.params.durationDays);
    const pointsCost = Number(req.body?.pointsCost);
    const isActive = req.body?.isActive;
    if (![3, 7, 15].includes(durationDays)
      || !Number.isSafeInteger(pointsCost)
      || pointsCost < 1
      || pointsCost > 1000000
      || typeof isActive !== 'boolean') {
      return res.status(400).json({ success: false, error: 'invalid_referral_ad_price' });
    }

    try {
      const { data, error } = await supabase
        .from('business_referral_ad_prices')
        .update({ points_cost: pointsCost, is_active: isActive, updated_at: new Date().toISOString(), updated_by: req.user.id })
        .eq('duration_days', durationDays)
        .select('duration_days, points_cost, is_active, updated_at, updated_by')
        .maybeSingle();
      if (error) throw error;
      if (!data) return res.status(404).json({ success: false, error: 'referral_ad_price_not_found' });
      return res.json({ success: true, price: data });
    } catch (error) {
      console.error('/api/admin/referral-ad-prices PATCH error:', error);
      return sendError(res, 500, 'تعذر تحديث سعر إعلان النقاط', error);
    }
  });

  app.post('/api/business/referral/regenerate-code', verifyJwtToken, async (req, res) => {
    try {
      const { data: business, error } = await supabase
        .from('businesses')
        .select('id')
        .eq('user_id', req.user.id)
        .maybeSingle();

      if (error) throw error;
      if (!business) return res.status(404).json({ success: false, error: 'business_not_found' });

      const code = `STORE-${crypto.randomBytes(12).toString('base64url').toUpperCase()}`;
      const { error: updateError } = await supabase
        .from('businesses')
        .update({ referral_code: code })
        .eq('id', business.id);
      if (updateError) throw updateError;

      return res.json({ success: true, referralCode: code });
    } catch (error) {
      console.error('/api/business/referral/regenerate-code error:', error);
      return sendError(res, 500, 'تعذر تجديد رمز الإحالة', error);
    }
  });
}
