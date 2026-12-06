import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import axiosInstance from '@/services/axiosInterceptor';
import PageContainer from '@/components/PageContainer';
import { Store } from 'lucide-react';

const GOOGLE_PLAY_URL = 'https://play.google.com/store/apps/details?id=com.imeisafe.app';

const StoreReferralLanding: React.FC = () => {
  const { code } = useParams<{ code: string }>();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [storeName, setStoreName] = useState('');

  useEffect(() => {
    let active = true;
    const referralCode = String(code || '').trim();
    if (!referralCode) {
      setError('رمز إحالة غير صالح');
      setLoading(false);
      return;
    }

    localStorage.setItem('imei_safe_store_referral', referralCode);

    const load = async () => {
      try {
        const { data } = await axiosInstance.get(`/api/referral/resolve/${encodeURIComponent(referralCode)}`);
        if (!active) return;
        setStoreName(data?.business?.name || '');

        if (Capacitor.isNativePlatform()) {
          navigate('/register-phone', { replace: true });
          return;
        }

        const playUrl = `${GOOGLE_PLAY_URL}&referrer=${encodeURIComponent(`store_code=${referralCode}`)}`;
        window.location.replace(playUrl);
      } catch (requestError: any) {
        if (!active) return;
        setError(requestError?.response?.data?.error === 'referral_not_available'
          ? 'رمز الإحالة غير متاح حاليًا'
          : 'تعذر التحقق من رمز الإحالة');
      } finally {
        if (active) setLoading(false);
      }
    };

    void load();
    return () => { active = false; };
  }, [code, navigate]);

  return (
    <PageContainer>
      <main className="mx-auto flex min-h-[70vh] w-full max-w-md items-center justify-center px-4">
        <div className="w-full rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm">
          <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-teal-50 text-teal-700">
            <Store className="h-7 w-7" />
          </span>
          <h1 className="mt-4 text-xl font-black text-slate-900">
            {loading ? 'جارٍ فتح تطبيق IMEI SAFE' : error ? 'تعذر فتح الإحالة' : storeName || 'متجر IMEI SAFE'}
          </h1>
          {error && <p className="mt-2 text-sm font-bold text-rose-700">{error}</p>}
          {!loading && !error && (
            <a
              href={`${GOOGLE_PLAY_URL}&referrer=${encodeURIComponent(`store_code=${code || ''}`)}`}
              className="mt-5 inline-flex rounded-xl bg-teal-700 px-5 py-3 text-sm font-bold text-white"
            >
              فتح Google Play
            </a>
          )}
        </div>
      </main>
    </PageContainer>
  );
};

export default StoreReferralLanding;
