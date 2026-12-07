import crypto from 'crypto';
import express from 'express';
import sharp from 'sharp';
import { fileTypeFromBuffer } from 'file-type';

const LOGO_BUCKET = 'business-store-logos';
const MAX_LOGO_BYTES = 5 * 1024 * 1024;

const getStoreLogoUrl = (supabase, business) => {
  const path = String(business.store_logo_path || '');
  if (!path.startsWith(`${business.id}/`) || path.includes('..') || path.split('/').length !== 2) return null;
  return supabase.storage.from(LOGO_BUCKET).getPublicUrl(path).data.publicUrl || null;
};

export function registerReferralRoutes({ app, supabase, verifyJwtToken, sendError }) {
  app.get('/api/business/store-logo', verifyJwtToken, async (req, res) => {
    try {
      const { data: business, error } = await supabase
        .from('businesses')
        .select('id, store_logo_path')
        .eq('user_id', req.user.id)
        .maybeSingle();
      if (error) throw error;
      if (!business) return res.status(404).json({ success: false, error: 'business_not_found' });

      return res.json({
        success: true,
        storeLogoPath: business.store_logo_path || null,
        logoUrl: getStoreLogoUrl(supabase, business),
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
          .select('id, user_id, store_logo_path')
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
          .update({ store_logo_path: uploadedPath })
          .eq('id', business.id)
          .eq('user_id', req.user.id)
          .select('store_logo_path')
          .maybeSingle();
        if (updateError) throw updateError;
        if (!updatedBusiness) throw new Error('Business logo update affected no rows');

        const oldPath = String(business.store_logo_path || '');
        if (oldPath && oldPath !== uploadedPath && oldPath.startsWith(`${business.id}/`) && !oldPath.includes('..')) {
          const { error: removeError } = await supabase.storage.from(LOGO_BUCKET).remove([oldPath]);
          if (removeError) console.warn('Could not remove previous business logo:', removeError.message);
        }

        const logoUrl = getStoreLogoUrl(supabase, { ...business, store_logo_path: uploadedPath });
        return res.json({ success: true, storeLogoPath: uploadedPath, logoUrl });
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
        .select('id, store_name, store_logo_path, website_url, referral_enabled, referral_phone_points, status')
        .eq('referral_code', code)
        .maybeSingle();

      if (error) throw error;
      if (!business || business.status !== 'approved' || business.referral_enabled !== true) {
        return res.status(404).json({ success: false, error: 'referral_not_available' });
      }

      return res.json({
        success: true,
        business: {
          id: business.id,
          name: business.store_name || '',
          logoUrl: getStoreLogoUrl(supabase, business),
          websiteUrl: business.website_url || null,
          phoneRegistrationPoints: Number(business.referral_phone_points) || 0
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
        .select('id, store_name, store_logo_path, website_url, status, referral_code, referral_enabled, referral_phone_points')
        .eq('user_id', req.user.id)
        .maybeSingle();

      if (businessError) throw businessError;
      if (!business) return res.status(404).json({ success: false, error: 'business_not_found' });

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
        phoneRegistrationPoints: Number(business.referral_phone_points) || 0,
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
