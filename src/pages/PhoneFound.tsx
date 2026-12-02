import React, { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import { useNavigate, useParams, useLocation } from 'react-router-dom';
import Confetti from 'react-confetti';
import { useWindowSize } from 'react-use';
import { useLanguage } from '../contexts/LanguageContext';
import PageContainer from '../components/PageContainer';
import AppNavbar from '../components/AppNavbar';
import { FaWhatsapp } from 'react-icons/fa';
import { Smartphone, PartyPopper, Home } from 'lucide-react';
import { AppLauncher } from '@capacitor/app-launcher'; // 1. استيراد المكتبة
import '../styles/animations.css';

const PhoneFound: React.FC = () => {
  const { t } = useLanguage();
  const navigate = useNavigate();
  const { imei: routeImei } = useParams<{ imei?: string }>();
  const location = useLocation();
  const { width, height } = useWindowSize();
  const [showCelebration, setShowCelebration] = useState(false);
  const [finderPhone, setFinderPhone] = useState<string | null>(null);
  const [imei, setImei] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchPhoneData = async () => {
      const state = location.state as { finderPhone?: unknown } | null;
      const fallbackFinderPhone = typeof state?.finderPhone === 'string' ? state.finderPhone : null;

      try {
        setLoading(true);
        setError(null);
        
        // الحصول على رقم IMEI من المسار، ثم من query string، ثم من التخزين المحلي
        let imeiToUse = routeImei;
        if (!imeiToUse) {
          // جلب من query string
          const params = new URLSearchParams(location.search);
          imeiToUse = params.get('imei') || undefined;
        }
        if (!imeiToUse) {
          imeiToUse = localStorage.getItem('imei') || undefined;
        }

        console.log('قيمة IMEI من المسار:', routeImei);
        console.log('قيمة IMEI من query:', (new URLSearchParams(location.search)).get('imei'));
        console.log('قيمة IMEI من التخزين المحلي:', localStorage.getItem('imei'));
        console.log('قيمة IMEI التي سيتم استخدامها:', imeiToUse);

        if (!imeiToUse) {
          console.log('لم يتم العثور على رقم IMEI');
          setError('لم يتم العثور على رقم IMEI. يرجى التحقق من إعدادات التطبيق.');
          setLoading(false);
          return;
        }

        console.log('جلب بيانات الهاتف باستخدام رقم IMEI:', imeiToUse);
        
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;
        const response = await fetch(`https://imei-safe.me/api/get-contact-info?phoneId=${encodeURIComponent(imeiToUse)}`, {
          headers: {
            'Authorization': `Bearer ${token}`
          }
        });
        const result = await response.json();

        console.log('رد السيرفر:', result);

        if (!response.ok) {
          setImei(imeiToUse);
          setFinderPhone(fallbackFinderPhone);
          if (!fallbackFinderPhone) {
            setError(result?.error || 'حدث خطأ في جلب بيانات الهاتف');
          }
        } else {
          setImei(result?.imei || imeiToUse);
          setFinderPhone(result?.phone || fallbackFinderPhone);
          console.log('تم تعيين بيانات الهاتف من السيرفر:', { imei: result?.imei || imeiToUse, finderPhone: result?.phone });
        }
      } catch (err) {
        console.error('خطأ في جلب بيانات الهاتف:', err);
        const state = location.state as { finderPhone?: unknown } | null;
        const fallbackFinderPhone = typeof state?.finderPhone === 'string' ? state.finderPhone : null;
        setFinderPhone(fallbackFinderPhone);
        if (!fallbackFinderPhone) {
          setError('حدث خطأ غير متوقع: ' + (err instanceof Error ? err.message : String(err)));
        }
      } finally {
        setLoading(false);
      }
    };

    fetchPhoneData();

    // بدء الرسوم المتحركة للاحتفال
    setShowCelebration(true);

    // إيقاف القصاصات بعد 15 ثانية
    const timer = setTimeout(() => {
      setShowCelebration(false);
    }, 15000);
    
    return () => clearTimeout(timer);
  }, [routeImei, location.search, location.state]);

  // تعديل دالة فتح واتساب
  const handleWhatsAppClick = async () => {
    if (!finderPhone) {
      alert('لم يتم العثور على رقم هاتف من عثر على الهاتف.');
      return;
    }

    const cleanPhone = finderPhone.replace(/\D/g, '');
    console.log('محاولة فتح واتساب مع الرقم:', cleanPhone);
    
    // رابط تطبيق واتساب
    const whatsappDeepLink = `whatsapp://send?phone=${cleanPhone}`;
    // رابط نسخة الويب (للاحتياط)
    const whatsappWebLink = `https://wa.me/${cleanPhone}`;

    // التحقق مما إذا كنا داخل بيئة Capacitor
    const capacitor = (window as any)?.Capacitor;
    
    if (capacitor) {
      try {
        // محاولة فتح التطبيق باستخدام AppLauncher
        const { value } = await AppLauncher.canOpenUrl({ url: whatsappDeepLink });
        
        if (value) {
          await AppLauncher.openUrl({ url: whatsappDeepLink });
        } else {
          // إذا لم يكن التطبيق مثبتاً، نفتح رابط الويب
          console.log('تطبيق واتساب غير مثبت، جاري فتح المتصفح...');
          await AppLauncher.openUrl({ url: whatsappWebLink });
        }
      } catch (e) {
        console.error('خطأ في فتح واتساب:', e);
        // في حالة حدوث خطأ، نحاول فتح رابط الويب مباشرة
        window.open(whatsappWebLink, '_blank');
      }
    } else {
      // إذا كنا في المتصفح (بيئة التطوير)
      window.location.href = whatsappDeepLink;
      setTimeout(() => {
        window.open(whatsappWebLink, '_blank', 'noopener,noreferrer');
      }, 500);
    }
  };

  return (
    <PageContainer>
      {showCelebration && (
        <>
          <Confetti width={width} height={height} recycle={false} numberOfPieces={600} />
          <div className="pyro">
            <div className="before"></div>
            <div className="after"></div>
          </div>
        </>
      )}
      <AppNavbar />
      
      <div className="flex-1 flex flex-col items-center justify-center text-center text-white p-4 h-screen">
        <PartyPopper className="w-24 h-24 text-yellow-400 mb-6 animate-bounce" />
        
        <h1 className="text-4xl font-bold mb-4 text-imei-cyan">
          {t('congratulations_phone_found_title')}
        </h1>
        
        <p className="text-lg text-black mb-8 max-w-lg">
          {t('congratulations_phone_found_desc')}
        </p>

        {/* عرض رقم الايمي */}
        <div className="bg-imei-darker/50 backdrop-blur-sm rounded-xl p-6 shadow-lg border border-imei-cyan/20 w-full max-w-md mb-6">
          <div className="flex items-center justify-center gap-4">
            <Smartphone className="w-8 h-8 text-imei-cyan" />
            <div>
              <p className="text-sm text-white">{t('lost_phone_imei_label')}</p>
              <p className="text-3xl font-mono tracking-widest text-imei-cyan text-center w-full">
                {loading ? 'جاري التحميل...' : (imei ? imei : 'غير متوفر')}
              </p>
            </div>
          </div>
        </div>

        {/* رسالة الخطأ */}
        {error && (
          <div className="w-full max-w-md bg-red-500/20 text-red-200 p-4 rounded-lg mb-6">
            {error}
          </div>
        )}

        {/* حاوية لأزرار الإجراءات */}
        <div className="mt-12 flex flex-col items-center gap-6 w-full max-w-md">
          {/* رسالة التحميل */}
          {loading && (
            <div className="text-gray-300">
              {t('loading_contact_info')}
            </div>
          )}
          
          {/* زر واتساب */}
          {!loading && finderPhone && (
            <div className="w-full max-w-md mb-4">
                <div className="bg-red-500/20 border-2 border-red-500 rounded-lg p-3 text-center font-bold text-red-500 text-lg animate-pulse">
                  {t('finder_contact_warning')}
                </div>
              <button
                onClick={handleWhatsAppClick}
                className="w-full bg-green-500 hover:bg-green-600 text-white font-bold text-xl py-4 px-4 rounded-xl flex items-center justify-center transition-transform transform hover:scale-105 shadow-lg mt-4"
              >
                <FaWhatsapp size={30} className="mr-4" />
                {t('contact_finder_whatsapp')}
              </button>
            </div>
          )}

          {/* رسالة عند عدم العثور على رقم الهاتف */}
          {!loading && !finderPhone && !error && (
            <div className="w-full bg-gray-500 text-white font-bold text-xl py-4 px-4 rounded-xl flex items-center justify-center">
              {t('finder_phone_not_found')}
            </div>
          )}

          {/* زر العودة للوحة التحكم */}
          <button onClick={() => navigate('/dashboard')} className="glowing-button inline-flex items-center">
            <Home size={18} className="mr-2" />
            {t('go_to_dashboard')}
          </button>
        </div>
      </div>
    </PageContainer>
  );
};

export default PhoneFound;
