import crypto from 'crypto';

export function registerReferralRoutes({ app, supabase, verifyJwtToken, sendError }) {
  app.get('/api/referral/resolve/:code', async (req, res) => {
    try {
      const code = String(req.params.code || '').trim();
      if (!code || code.length > 128) {
        return res.status(400).json({ success: false, error: 'invalid_referral_code' });
      }

      const { data: business, error } = await supabase
        .from('businesses')
        .select('id, store_name, store_image_url, website_url, referral_enabled, referral_phone_points, status')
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
          logoUrl: business.store_image_url || null,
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
        .select('id, store_name, store_image_url, website_url, status, referral_code, referral_enabled, referral_phone_points')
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
          logoUrl: business.store_image_url || null,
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
