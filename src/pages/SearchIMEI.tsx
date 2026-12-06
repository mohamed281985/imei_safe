import React, { useState, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLanguage } from '../contexts/LanguageContext';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { AlertTriangle, Search, Smartphone, FileText, CheckCircle, XCircle, ShieldCheck, MapPin, Clock, Calendar, Hash, Lock, Zap, Database, Target, MessageCircle, ArrowLeftRight, ClipboardPlus } from 'lucide-react';
import PageContainer from '@/components/PageContainer';
import AppNavbar from '@/components/AppNavbar';
import BackButton from '@/components/BackButton';
import PageAdvertisement from '@/components/advertisements/PageAdvertisement';
import { useScrollToTop } from '../hooks/useScrollToTop';
import { supabase } from '../lib/supabase';
import AdsOfferSlider from '@/components/AdsOfferSlider';
import axiosInstance from '@/services/axiosInterceptor';
import arTranslations from '../translations/ar';
import ImeiInput from '@/components/ImeiInput';
import { useAppUserRole } from '@/hooks/useAppUserRole';

const WelcomeSearch: React.FC = () => {
  useScrollToTop();
  const [isSearching, setIsSearching] = useState(false);
  const { t } = useLanguage();
  const { i18n } = useTranslation();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { user, isLoading: authLoading } = useAuth();
  const userRole = useAppUserRole(user?.id);
  const [isNotifying, setIsNotifying] = useState(false);

  const [imei, setImei] = useState('');
  const [searchResult, setSearchResult] = useState<'found' | 'not_found' | null>(null);
  const [phoneId, setPhoneId] = useState<string | null>(null);
  const [registeredPhoneDetails, setRegisteredPhoneDetails] = useState<any | null>(null);
  const [foundReportStatus, setFoundReportStatus] = useState<string | null>(null);
  const [foundReportDate, setFoundReportDate] = useState<string | null>(null);
  const [whatsappNumberFromReport, setWhatsappNumberFromReport] = useState<string | null>(null);
  const [lossLocation, setLossLocation] = useState<string | null>(null);
  const [lossTime, setLossTime] = useState<string | null>(null);
  const [hasReachedSearchLimit, setHasReachedSearchLimit] = useState(false);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [userId, setUserId] = useState<string>('');
  const [whatsappEnabled, setWhatsappEnabled] = useState<boolean>(false);
  const [guestToken, setGuestToken] = useState<string | null>(null);
  const [guestSearchRemaining, setGuestSearchRemaining] = useState<number | null>(null);
  const [guestPhoneRegistered, setGuestPhoneRegistered] = useState<boolean | null>(null);

  useEffect(() => {
    if (authLoading || user) return;
    let active = true;
    const initializeGuestSession = async () => {
      try {
        const storedToken = localStorage.getItem('imei_guest_session') || sessionStorage.getItem('imei_guest_session');
        const response = await axiosInstance.post('/api/guest-session', storedToken ? { token: storedToken } : {});
        if (!active) return;
        const token = response.data?.token;
        if (token) {
          localStorage.setItem('imei_guest_session', token);
          sessionStorage.setItem('imei_guest_session', token);
          setGuestToken(token);
          setGuestSearchRemaining(Number(response.data?.remaining ?? response.data?.dailyLimit ?? 3));
        }
      } catch {
        if (active) setGuestToken(null);
      }
    };

    void initializeGuestSession();
    return () => { active = false; };
  }, [authLoading, user]);
  
  // متغيرات جديدة للتعامل مع ميزة الواتساب
  const [ownerRole, setOwnerRole] = useState<string | null>(null);
  const [ownerWhatsAppEnabled, setOwnerWhatsAppEnabled] = useState<boolean>(false);
  const [ownerWhatsAppNumber, setOwnerWhatsAppNumber] = useState<string | null>(null);
  const [isCheckingWhatsApp, setIsCheckingWhatsApp] = useState(false);
  const [hasNotifiedOwner, setHasNotifiedOwner] = useState<boolean>(false);

  // إعادة عرض نتيجة البحث من أعلى الصفحة على الهاتف بعد انتهاء تحديث الواجهة.
  useEffect(() => {
    if (searchResult === null || typeof window === 'undefined') return;

    const scrollToResults = () => {
      window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
      document.scrollingElement?.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    };

    const frame = window.requestAnimationFrame(scrollToResults);
    return () => window.cancelAnimationFrame(frame);
  }, [searchResult]);

  // التحقق من حد البحث للمستخدم بناءً على أحدث دفع في ads_payment
  const checkSearchLimit = async (userId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;

      const response = await axiosInstance.post('/api/check-limit',
        { type: 'search_imei', consumeBonusOnLimit: true },
        {
          headers: {
            'Authorization': `Bearer ${token}`
          }
        }
      );

      const result = response.data;

      if (result?.usedBonus) {
        toast({
          title: t('alert'),
          description: t('bonus_deducted_can_continue', { amount: result.deductedAmount }),
          variant: 'default'
        });
      }

      if (!result.allowed) {
        toast({
          title: t('alert'),
          description: t('search_limit_exceeded'),
          variant: 'destructive'
        });
        setHasReachedSearchLimit(true);
        setShowUpgradeModal(true);
        return false;
      }

      if (result.isLastUsage) {
        toast({
          title: t('alert'),
          description: t('last_search_allowed'),
          variant: 'default'
        });
      }

      setHasReachedSearchLimit(false);
      return true;
    } catch (error) {
      toast({
        title: t('error'),
        description: t('search_limit_check_error'),
        variant: 'destructive'
      });
      return false;
    }
  };

  const handleResetSearch = () => {
    setSearchResult(null);
    setImei('');
    setPhoneId(null);
    setRegisteredPhoneDetails(null);
    setFoundReportStatus(null);
    setFoundReportDate(null);
    setLossLocation(null);
    setLossTime(null);
    setWhatsappNumberFromReport(null);
    setWhatsappEnabled(false);
    // إعادة تعيين متغيرات الواتساب
    setOwnerRole(null);
    setOwnerWhatsAppEnabled(false);
    setOwnerWhatsAppNumber(null);
    setHasNotifiedOwner(false);
  };

  const handleImeiChange = useCallback((value: string) => setImei(value), []);

  // دالة جديدة للتحقق من إعدادات الواتساب للمالك
  const checkOwnerWhatsAppSettings = async (imeiParam?: string) => {
    const idToUse = imeiParam || phoneId;
    if (!idToUse) return;

    setIsCheckingWhatsApp(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;

      // جلب بيانات المالك من جدول phone_reports
      const response = await axiosInstance.post('/api/get-owner-details-by-imei',
        { imei: idToUse },
        {
          headers: {
            'Authorization': `Bearer ${token}`
          }
        }
      );

      const result = response.data;

      // التحقق من دور المستخدم وإعدادات الواتساب
      if (result) {
        setOwnerRole(result.role || null);
        setOwnerWhatsAppEnabled(result.whatsapp_enabled || false);

        // إذا كان الدور مناسباً والواتساب مفعلاً، جلب رقم الواتساب
        if ((result.role === 'gold_business' || result.role === 'gold_user') && result.whatsapp_enabled) {
          // الخادم يجب أن يعيد الرقم مفكوك التشفير. لا نفك التشفير في الواجهة الأمامية.
          setOwnerWhatsAppNumber(result.whatsapp_number || null);
        }
      }
    } catch (error) {
      console.error('Error checking owner WhatsApp settings:', error);
      toast({
        title: t('error'),
        description: t('error_checking_whatsapp_settings'),
        variant: 'destructive'
      });
    } finally {
      setIsCheckingWhatsApp(false);
    }
  };

  const handleNotifyOwner = async () => {
    // Debug: تحقق من القيم قبل التحقق
    console.debug('handleNotifyOwner: user =', user, 'phoneId =', phoneId);
    if (!phoneId || !user || !user.id) {
      toast({ title: t('error'), description: t('must_login_to_contact_owner'), variant: 'destructive' });
      return;
    }

    setIsNotifying(true);
    let notificationSent = false;
    let emailSent = false;

    try {
      // 1. جلب رقم هاتف المستخدم الحالي (الواجد)
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;

      const response = await axiosInstance.post('/api/get-finder-phone',
        { userId: user.id },
        {
          headers: {
            'Authorization': `Bearer ${token}`
          }
        }
      );
      const { finderPhone, error } = response.data;

      if (error || !finderPhone) {
        throw new Error(error || t('finder_phone_fetch_failed'));
      }

      // 2. تحديث جدول phone_reports بوضع رقم هاتف الواجد المشفر في عمود finder_phone باستخدام IMEI
      const updateResponse = await axiosInstance.post('/api/update-finder-phone-by-imei',
        {
          imei: phoneId,
          finderPhone: finderPhone
        },
        {
          headers: {
            'Authorization': `Bearer ${token}`
          }
        }
      );
      const updateResult = updateResponse.data;

      if (!updateResponse.status || !updateResult.success) {
        toast({ title: t('alert_warning'), description: t('phone_found_but_not_saved'), variant: 'destructive' });
      } else {
        notificationSent = updateResult.success || updateResult.ok;
        emailSent = updateResult.success || updateResult.ok;

        if (notificationSent || emailSent) {
          toast({ title: t('notification_sent'), description: t('owner_notified_success') });
          // بعد نجاح الإبلاغ، تحقق من إعدادات الواتساب وأظهر الزر
          setHasNotifiedOwner(true);
          checkOwnerWhatsAppSettings(phoneId);
        } else {
          toast({ title: t('cannot_send_alert'), description: t('no_valid_owner_contact'), variant: 'destructive' });
        }
      }
    } catch (error) {
      toast({ title: t('error'), description: error.message || t('error_notifying_owner'), variant: 'destructive' });
    } finally {
      setIsNotifying(false);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!imei) {
      toast({
        title: t('error'),
        description: t('please_enter_imei'),
        variant: 'destructive'
      });
      return;
    }

    if (!/^\d{15}$/.test(imei)) {
      toast({
        title: t('error'),
        description: t('invalid_imei'),
        variant: 'destructive'
      });
      return;
    }

    // ملاحظة أمنية: التحقق من صحة الـ IMEI يتم هنا في الواجهة الأمامية لتحسين تجربة المستخدم
    // ولكن يجب أيضاً التحقق من صحة الـ IMEI في الخادم لضمان أمان البيانات
    // الخادم يجب أن يرفض أي IMEI لا يطابق النمط المطلوب

    if (user) {
      setUserId(user.id);
    }
    if (!user && !guestToken) {
      toast({
        title: t('error'),
        description: 'تعذر بدء جلسة الزائر. أعد فتح الصفحة أو سجّل الدخول.',
        variant: 'destructive'
      });
      return;
    }

    if (user) {
      const canSearch = await checkSearchLimit(user.id);
      if (!canSearch) return;
    } else if (guestSearchRemaining === 0) {
      toast({ title: t('alert'), description: 'انتهت عمليات البحث اليومية للزائر.', variant: 'destructive' });
      return;
    }

    setIsSearching(true);

    try {
      setSearchResult(null);
      setRegisteredPhoneDetails(null);
      setGuestPhoneRegistered(null);
      setPhoneId(null);
      setFoundReportStatus(null);
      setFoundReportDate(null);
      
      // إعادة تعيين متغيرات الواتساب
      setOwnerRole(null);
      setOwnerWhatsAppEnabled(false);
      setOwnerWhatsAppNumber(null);
      setHasNotifiedOwner(false);

      // مخاطبة السيرفر عبر API
      // ملاحظة: استخدم https://imeisafe.me للإنتاج أو http://10.0.2.2:3000 للمحاكي
      // ملاحظة أمنية: لا نرسل userId في جسم الطلب لتجنب ثغرة IDOR
      // الخادم سيستخرج userId من التوكن المرسل في الترويسة
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;

      const response = await axiosInstance.post('/api/search-imei',
        { imei: imei },
        {
          headers: {
            'Authorization': user ? `Bearer ${token}` : `Guest ${guestToken}`
          }
        }
      );
      const result = response.data;

      if (!user) setGuestSearchRemaining(Number(result.guestSearchRemaining ?? Math.max(guestSearchRemaining - 1, 0)));

      // معالجة النتائج حسب ما يرجعه السيرفر فقط
      if (result.found) {
        setPhoneId(result.imei || imei); // عيّن phoneId دائماً
        setSearchResult('found');
        // تخزين فقط الحالة والتاريخ الضروريين للعرض
        setFoundReportStatus(result.status || (user ? '' : 'active'));
        setFoundReportDate(result.report_date || '');
        setLossLocation(result.loss_location || '');
        setLossTime(result.loss_time || '');
        // جلب رقم الواتساب المخزن (anther_number) من البلاغ
        if (result.whatsapp_number) {
          setWhatsappNumberFromReport(result.whatsapp_number);
        }
        // تعيين حالة الواتساب من البلاغ
        setWhatsappEnabled(result.whatsapp || false);
        if (result.registeredPhone) {
          setRegisteredPhoneDetails({
            imei: result.imei || imei,
            registration_date: result.registeredPhone.registration_date,
            status: result.registeredPhone.status,
            phone_image_url: result.registeredPhone.phone_image_url || result.phone_image_url,
            phone_type: result.registeredPhone.phone_type || result.phone_type,
          });
        }
        
        // لا نتحقق من الواتساب عند البحث - يظهر فقط بعد إبلاغ المالك
      } else if (result.registeredPhone || result.registered || result.isRegistered) {
        if (!user) {
          setPhoneId(imei);
          setSearchResult('not_found');
          setGuestPhoneRegistered(Boolean(result.isRegistered || result.registered));
          setRegisteredPhoneDetails(null);
          return;
        }

        // Normalize registered phone data: the API may return different shapes
        const rp = result.registeredPhone
          ? result.registeredPhone
          : {
            imei: result.imei || imei,
            registration_date: result.registration_date || result.registered_at || null,
            status: result.status || 'registered',
          };

        setPhoneId(rp.imei || imei); // عيّن phoneId دائماً
        setRegisteredPhoneDetails({
          imei: rp.imei,
          registration_date: rp.registration_date,
          status: rp.status,
          phone_image_url: rp.phone_image_url || result.phone_image_url,
          phone_type: rp.phone_type || result.phone_type,
        });
        setSearchResult('not_found');
        setGuestPhoneRegistered(!user && Boolean(result.isRegistered || result.registered));
      } else {
        setPhoneId(imei); // حتى لو لم يوجد، عيّن IMEI المدخل
        setSearchResult('not_found');
        setGuestPhoneRegistered(false);
        setRegisteredPhoneDetails(null);
        toast({
          title: t('info'),
          description: t('phone_not_found'),
        });
      }
    } catch (error) {
      const remainingSearches = (error as any)?.response?.data?.guestSearchRemaining;
      if (!user && remainingSearches !== undefined && Number.isFinite(Number(remainingSearches))) {
        setGuestSearchRemaining(Number(remainingSearches));
      }
      const invalidImei = (error as any)?.response?.data?.error === 'invalid_imei';
      const limitReached = (error as any)?.response?.data?.error === 'guest_daily_limit_reached';
      if (limitReached) setGuestSearchRemaining(0);
      toast({
        title: t('error'),
        description: limitReached ? 'انتهت عمليات البحث اليومية للزائر.' : invalidImei ? t('invalid_imei') : t('error_searching'),
        variant: 'destructive'
      });
    } finally {
      setIsSearching(false);
    }
  };

  // Safe date formatter: returns formatted string or null when invalid
  const formatDateTime = (val: any) => {
    if (val === null || val === undefined || val === '') return null;
    try {
      const d = typeof val === 'number' ? new Date(val) : new Date(String(val));
      if (isNaN(d.getTime())) return null;
      return d.toLocaleString(i18n.language === 'ar' ? 'ar-EG' : 'en-US');
    } catch (e) {
      return null;
    }
  };

  // دالة للتواصل عبر الواتساب - تفك التشفير من الخادم فقط عند الضغط
  const handleWhatsAppContact = async () => {
    if (!phoneId) {
      toast({ title: t('error'), description: t('imei_not_available'), variant: 'destructive' });
      return;
    }

    setIsCheckingWhatsApp(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      // Use our owner-details endpoint to get decrypted whatsapp number from anther_number
      const response = await axiosInstance.post(
        '/api/get-owner-details-by-imei',
        { imei: phoneId },
        { headers: { Authorization: `Bearer ${token}` } }
      );

      const result = response.data || {};
      const number = result.whatsapp_number || whatsappNumberFromReport || ownerWhatsAppNumber;
      if (number) {
        const cleanNumber = String(number).replace(/\D/g, '');
        const whatsappUrl = `https://wa.me/${cleanNumber}`;
        window.open(whatsappUrl, '_blank');
      } else {
        toast({ title: t('error'), description: t('whatsapp_number_not_available'), variant: 'destructive' });
      }
    } catch (error: any) {
      const errorMsg = error?.response?.data?.error || t('error_opening_whatsapp');
      toast({ title: t('error'), description: errorMsg, variant: 'destructive' });
    } finally {
      setIsCheckingWhatsApp(false);
    }
  };

  const isKnownRegisteredPhone = Boolean(registeredPhoneDetails || guestPhoneRegistered);
  const isPhoneRegistrationPending = registeredPhoneDetails?.status === 'pending';
  const isPhoneRegistrationRejected = registeredPhoneDetails?.status === 'rejected';
  const noReportCardTone = !isKnownRegisteredPhone
    ? 'unregistered'
    : isPhoneRegistrationPending
      ? 'pending'
      : isPhoneRegistrationRejected
        ? 'rejected'
        : 'safe';

  return (
    <PageContainer fullWidth={searchResult !== null} clearBackground={searchResult !== null}>
      <AppNavbar />
      {searchResult === null && <PageAdvertisement pageName="welcomesearch" />}

      <div className={`min-h-screen pb-6 ${searchResult !== null ? 'bg-[#eef6ff]' : 'bg-slate-50'} ${searchResult !== null ? 'w-full' : ''}`}>
        <div className={`container mx-auto px-2 py-6 ${searchResult !== null ? 'max-w-none' : 'max-w-4xl'}`}>
          {/* Header Section */}
          {searchResult !== null ? (
            <section className="relative mx-auto mb-8 max-w-4xl px-12 pt-5 text-center" dir="rtl">
              <BackButton to="/dashboard" className="absolute left-0 top-5 shadow-md" />
              <h1 className="text-3xl font-black leading-tight text-slate-900 sm:text-5xl">
                {t('search_result_safety_title')}
              </h1>
              <p className="mt-3 text-base leading-relaxed text-slate-500 sm:text-2xl">
                {t('search_result_safety_subtitle')}
              </p>
            </section>
          ) : (
            <div
              className="mb-4 flex items-center pt-3"
              style={{
                background: 'linear-gradient(to top, #053060 0%, #0a4d8c 100%)',
                padding: '0.3rem',
                borderRadius: '1rem',
                marginTop: '1rem',
              }}
            >
              <BackButton to="/dashboard" className="mr-4" />
              <div className="flex-1 text-center">
                <h1 className="text-2xl font-bold text-white">
                  {t('search_imei')}
                </h1>
              </div>
            </div>
          )}

          {!user && guestSearchRemaining !== null && (
            <div className="mb-4 rounded-md border border-orange-200 bg-orange-50 px-4 py-3 text-center text-sm font-medium text-orange-900" role="status">
              البحث كزائر: متبقٍ {guestSearchRemaining} من 3 عمليات اليوم.
            </div>
          )}

          {/* Search Card */}
          {searchResult === null && (
            <div className="rounded-[28px] border-2 border-blue-300 bg-gradient-to-br from-blue-100 via-white to-cyan-100 p-5 shadow-lg mb-8">
              <div className="mb-6 text-center">
                <h2 className="text-2xl font-bold text-blue-600 mb-2">
                  {t('search_imei_title')}
                </h2>
                <p className="text-blue-600">
                  {t('search_imei_description')}
                </p>
              </div>


              <form onSubmit={handleSearch} className="space-y-6">
                <ImeiInput
                  value={imei}
                  userRole={userRole}
                  onValueChange={handleImeiChange}
                  placeholder={t('enter_imei_placeholder')}
                  className="w-full py-4 bg-slate-50 border-2 border-slate-200 rounded-xl text-blue-600 focus:border-orange-500 focus:ring-4 focus:ring-orange-500/10 transition-all duration-300"
                />

                <Button
                  type="submit"
                  className="flex h-14 w-full items-center justify-center gap-2 rounded-xl bg-[#f97316] text-lg font-bold text-white shadow-lg shadow-orange-500/30 transition-colors hover:bg-[#ea580c] active:bg-[#c2410c] disabled:bg-[#f97316] disabled:opacity-100"
                  disabled={isSearching || !imei}
                  aria-busy={isSearching}
                >

                  {isSearching ? (
                    <>
                      <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white"></div>
                      <span>{t('searching')}</span>
                    </>
                  ) : (
                    <>
                      <Search className="w-5 h-5" />
                      <span>{t('search')}</span>
                    </>
                  )}
                </Button>
              </form>
            </div>
          )}

          {/* Empty State - تم إزالة هذا القسم بالكامل */}

          {/* Features Grid - تم تعديل هذا القسم ليظهر فقط قبل البحث */}
          {searchResult === null && (
            <div className="grid grid-cols-2 gap-4 mt-8 w-full">
              {[
                { icon: Lock, title: t('data_protection'), desc: t('data_protection_desc') },
                { icon: Zap, title: t('instant_results'), desc: t('instant_results_desc') },
                { icon: Database, title: t('trusted_database'), desc: t('reliable_database_desc') },
                { icon: Target, title: t('high_accuracy'), desc: t('high_accuracy_desc') }
              ].map((feature, index) => (
                <div key={index} className="bg-gradient-to-br from-white to-slate-50 rounded-xl p-6 shadow-xl border border-slate-100 hover:shadow-lg hover:border-orange-200 transition-all duration-300">
                  <div className="bg-gradient-to-br from-orange-500 to-orange-600 w-14 h-14 rounded-xl flex items-center justify-center mb-4 shadow-md">
                    <feature.icon size={24} className="text-white" />
                  </div>
                  <h4 className="font-bold text-blue-600 mb-2 text-lg">{feature.title}</h4>
                  <p className="text-sm text-blue-600 leading-relaxed">{feature.desc}</p>
                </div>
              ))}
            </div>
          )}

          {/* Search Results Section */}
          {searchResult !== null && (
            <div className="space-y-6">

              {searchResult === 'found' && foundReportStatus === 'active' && (
                <section className="mx-auto flex w-full max-w-3xl flex-col items-center rounded-[2rem] border-2 border-rose-200 bg-[#fff6f1] px-6 py-10 text-center shadow-[0_18px_40px_rgba(15,23,42,0.12)] sm:px-12 sm:py-14" dir="rtl" aria-live="polite">
                  <div className="mb-7 flex size-28 items-center justify-center rounded-[1.75rem] bg-rose-100 text-red-600 shadow-[0_10px_24px_rgba(127,29,29,0.12)]">
                    <AlertTriangle size={52} strokeWidth={2.5} aria-hidden="true" />
                  </div>
                  <h2 className="max-w-2xl text-3xl font-black leading-tight text-red-700 sm:text-5xl">
                    {t('search_result_reported_lost_title')}
                  </h2>
                  <p className="mt-7 max-w-xl text-lg leading-relaxed text-slate-600 sm:text-2xl">
                    {t('search_result_contact_owner_now')}
                  </p>
                </section>
              )}

              {/* Found Phone Card */}
              {searchResult === 'found' && foundReportStatus && (
                <div className={`mx-auto w-full max-w-3xl overflow-hidden rounded-2xl border bg-white shadow-lg ${foundReportStatus === 'resolved' ? 'border-green-100' : 'border-slate-200'}`}>
                  {foundReportStatus === 'resolved' && (
                    <div className="flex flex-col items-center bg-green-600 px-6 pb-4 pt-6">
                      <div className="mb-3 rounded-full bg-green-400 p-4">
                        <CheckCircle size={32} className="text-green-600" />
                      </div>
                      <h3 className="mb-1 text-2xl font-bold text-white">{t('phone_found')}</h3>
                    </div>
                  )}

                  {/* Details */}
                  <div className="p-4 bg-white">
                    <div className="flex flex-col gap-4">
                      {/* صف رقم IMEI */}
                      <div className="flex items-center gap-4">
                        <div className="w-12 h-12 rounded-full bg-slate-50 flex items-center justify-center flex-shrink-0">
                          <Hash size={24} className="text-slate-600" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-lg text-slate-500 font-bold mb-1">IMEI</p>
                          <p className="text-xl font-bold text-blue-600 truncate">
                            {phoneId ? phoneId : 'N/A'}
                          </p>
                        </div>
                      </div>

                      {/* صف حالة البلاغ */}
                      <div className="flex items-center gap-3">
                        <div className="w-12 h-12 rounded-full bg-slate-50 flex items-center justify-center flex-shrink-0">
                          <AlertTriangle size={24} className="text-slate-600" />
                        </div>
                        <div className="flex-1">
                          <p className="text-lg text-slate-500 font-bold mb-1">{t('report_status')}</p>
                          <p className={`text-xl font-bold ${foundReportStatus === 'resolved' ? 'text-green-600' : 'text-red-600'}`}>
                            {foundReportStatus === 'resolved' ? t('resolved') : t('active')}
                          </p>
                        </div>
                      </div>

                      {/* صف بعمودين: وقت الفقد ووقت البلاغ */}
                      <div className="grid grid-cols-2 gap-4">
                        {/* وقت الفقد */}
                        {user && lossTime ? (
                          <div className="flex items-center gap-3">
                            <div className="w-12 h-12 rounded-full bg-slate-50 flex items-center justify-center flex-shrink-0">
                              <Clock size={24} className="text-slate-600" />
                            </div>
                            <div className="flex-1">
                              <p className="text-lg text-slate-500 font-bold mb-1">{t('loss_time')}</p>
                              <p className="text-xl font-bold text-blue-600">
                                {new Date(lossTime).toLocaleTimeString(i18n.language === 'ar' ? 'ar-EG' : 'en-US', { hour: '2-digit', minute: '2-digit', hour12: true })}
                              </p>
                            </div>
                          </div>
                        ) : null}

                        {/* وقت البلاغ */}
                        {user && foundReportDate ? (
                          <div className="flex items-center gap-3">
                            <div className="w-12 h-12 rounded-full bg-slate-50 flex items-center justify-center flex-shrink-0">
                              <Clock size={24} className="text-slate-600" />
                            </div>
                            <div className="flex-1">
                              <p className="text-lg text-slate-500 font-bold mb-1">{t('report_time')}</p>
                              <p className="text-xl font-bold text-blue-600">
                                {new Date(foundReportDate).toLocaleTimeString(i18n.language === 'ar' ? 'ar-EG' : 'en-US', { hour: '2-digit', minute: '2-digit', hour12: true })}
                              </p>
                            </div>
                          </div>
                        ) : null}
                      </div>

                      {/* صف بعمودين: تاريخ الفقد وتاريخ البلاغ */}
                      <div className="grid grid-cols-2 gap-4">
                        {/* تاريخ الفقد */}
                        {user && lossTime ? (
                          <div className="flex items-center gap-3">
                            <div className="w-12 h-12 rounded-full bg-slate-50 flex items-center justify-center flex-shrink-0">
                              <Calendar size={24} className="text-slate-600" />
                            </div>
                            <div className="flex-1">
                              <p className="text-lg text-slate-500 font-bold mb-1">{t('loss_date')}</p>
                              <p className="text-xl font-bold text-blue-600">
                                {new Date(lossTime).toLocaleDateString(i18n.language === 'ar' ? 'ar-EG' : 'en-US')}
                              </p>
                            </div>
                          </div>
                        ) : null}

                        {/* تاريخ البلاغ */}
                        {user && foundReportDate ? (
                          <div className="flex items-center gap-3">
                            <div className="w-12 h-12 rounded-full bg-slate-50 flex items-center justify-center flex-shrink-0">
                              <Calendar size={24} className="text-slate-600" />
                            </div>
                            <div className="flex-1">
                              <p className="text-lg text-slate-500 font-bold mb-1">{t('report_date')}</p>
                              <p className="text-xl font-bold text-blue-600">
                                {new Date(foundReportDate).toLocaleDateString(i18n.language === 'ar' ? 'ar-EG' : 'en-US')}
                              </p>
                            </div>
                          </div>
                        ) : null}
                      </div>

                      {/* صف مكان الفقد */}
                      {user && lossLocation ? (
                        <div className="flex items-center gap-3 bg-white/60 p-3 rounded-xl border border-red-100 shadow-sm">
                          <div className="w-12 h-12 rounded-full bg-slate-50 flex items-center justify-center flex-shrink-0">
                            <MapPin size={24} className="text-slate-600" />
                          </div>
                          <div className="flex-1">
                            <p className="text-lg text-slate-500 font-bold mb-1">{t('loss_location')}</p>
                            <p className="text-xl font-bold text-blue-600">{lossLocation}</p>
                          </div>
                        </div>
                      ) : null}

                    </div>
                  </div>
                </div>
              )}

              {/* Registered Phone Card */}
              {searchResult === 'not_found' && registeredPhoneDetails && (
                <section
                  className={`mx-auto flex w-full max-w-3xl flex-col items-center overflow-hidden rounded-[2rem] border-2 text-center shadow-[0_18px_40px_rgba(15,23,42,0.12)] ${
                    noReportCardTone === 'safe'
                      ? 'border-emerald-200 bg-[#effcf4]'
                      : noReportCardTone === 'pending'
                        ? 'border-amber-200 bg-[#fffaf0]'
                        : 'border-rose-200 bg-[#fff6f1]'
                  }`}
                  dir="rtl"
                  aria-live="polite"
                >
                  <div className="flex w-full flex-col items-center px-6 py-10 sm:px-12 sm:py-14">
                    <div className={`mb-7 flex size-28 items-center justify-center rounded-[1.75rem] shadow-[0_10px_24px_rgba(15,23,42,0.1)] ${
                      noReportCardTone === 'safe'
                        ? 'bg-emerald-100 text-emerald-700'
                        : noReportCardTone === 'pending'
                          ? 'bg-amber-100 text-amber-700'
                          : 'bg-rose-100 text-rose-700'
                    }`}>
                      {noReportCardTone === 'safe' ? (
                        <ShieldCheck size={52} strokeWidth={2.5} aria-hidden="true" />
                      ) : noReportCardTone === 'pending' ? (
                        <AlertTriangle size={52} strokeWidth={2.5} aria-hidden="true" />
                      ) : (
                        <XCircle size={52} strokeWidth={2.5} aria-hidden="true" />
                      )}
                    </div>
                    <h2 className={`max-w-2xl text-3xl font-black leading-tight sm:text-5xl ${
                      noReportCardTone === 'safe'
                        ? 'text-emerald-700'
                        : noReportCardTone === 'pending'
                          ? 'text-amber-800'
                          : 'text-rose-700'
                    }`}>
                      {noReportCardTone === 'pending'
                        ? t('and_it_is_under_review_please_check_purchase_invoice')
                        : noReportCardTone === 'rejected'
                          ? t('this_phone_registration_has_been_rejected_due_to_incorrect_data')
                          : t('search_result_no_report_title')}
                    </h2>
                    {noReportCardTone === 'safe' && (
                      <>
                        <p className="mt-7 max-w-xl text-lg leading-relaxed text-slate-600 sm:text-2xl">
                          {t('search_result_no_report_message')}
                        </p>
                        {registeredPhoneDetails.registration_date && (
                          <p className="mt-4 text-lg font-bold leading-relaxed text-black sm:text-xl">
                            {t('this_phone_is_registered_in_our_system_since')}{' '}
                            {formatDateTime(registeredPhoneDetails.registration_date)}
                          </p>
                        )}
                      </>
                    )}
                    {noReportCardTone === 'pending' && registeredPhoneDetails.registration_date && (
                      <p className="mt-4 text-lg font-bold leading-relaxed text-black sm:text-xl">
                        {t('this_phone_is_registered_in_our_system_since')}{' '}
                        {formatDateTime(registeredPhoneDetails.registration_date)}
                      </p>
                    )}
                    {noReportCardTone === 'unregistered' && (
                      <p className="mt-7 max-w-xl text-lg leading-relaxed text-slate-600 sm:text-2xl">
                        {t('search_result_not_registered_message')}
                      </p>
                    )}
                    <div className={`mt-7 flex max-w-xl items-start gap-3 rounded-2xl border px-4 py-4 text-right text-base font-bold leading-relaxed sm:text-lg ${
                      noReportCardTone === 'safe'
                        ? 'border-emerald-200 bg-white/70 text-slate-700'
                        : 'border-amber-200 bg-white/75 text-amber-950'
                    }`}>
                      <AlertTriangle className="mt-1 size-5 shrink-0 text-amber-600" aria-hidden="true" />
                      <p>{t('search_result_check_other_imei')}</p>
                    </div>
                  </div>

                  {registeredPhoneDetails.phone_image_url && (
                    <div className={`w-full border-t p-4 ${noReportCardTone === 'safe' ? 'border-emerald-100' : noReportCardTone === 'pending' ? 'border-amber-100' : 'border-rose-100'}`}>
                      <p className="mb-2 text-center font-bold text-slate-700">{t('phone_image_label')}</p>
                      <img
                        src={registeredPhoneDetails.phone_image_url}
                        alt={t('phone_image_label')}
                        className="mx-auto h-32 w-full max-w-xs rounded-xl border-2 border-slate-200 object-contain shadow-sm"
                        onError={(e) => {
                          (e.target as HTMLImageElement).src = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22%3E%3Crect fill=%22%23ddd%22 width=%22100%22 height=%22100%22/%3E%3Crect x=%225%22 y=%225%22 width=%2290%22 height=%2290%22 fill=%22%23eee%22/%3E%3Ctext x=%2250%22 y=%2250%22 text-anchor=%22middle%22 dy=%22.3em%22 font-family=%22sans-serif%22 font-size=%2214%22 fill=%22%23999%22%3ENo Image%3C/text%3E%3C/svg%3E';
                        }}
                      />
                    </div>
                  )}
                  {registeredPhoneDetails.phone_type && (
                    <div className={`w-full border-t px-6 py-4 text-center ${noReportCardTone === 'safe' ? 'border-emerald-100' : noReportCardTone === 'pending' ? 'border-amber-100' : 'border-rose-100'}`}>
                      <p className="font-bold text-slate-700">
                        {t('phone_type_label')}: <span className="font-normal">{registeredPhoneDetails.phone_type}</span>
                      </p>
                    </div>
                  )}
                </section>
              )}

              {/* Report Image for Active Status */}
              {user && searchResult === 'found' && foundReportStatus === 'active' && (
                <div className="bg-white rounded-xl p-4 shadow-xl border border-slate-100">
                  <h3 className="text-lg font-bold text-blue-600 mb-2">{t('report_and_box_image')}</h3>
                  <div className="relative">
                    <div className="w-full h-auto rounded-lg bg-slate-50 flex items-center justify-center" style={{ minHeight: '100px' }}>
                      <p className="text-slate-600 text-center p-2 text-sm font-bold">
                        {t('privacy_notice_search')}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* Notify Owner Button - تم تعديله لإظهار خيارات متعددة */}
              {user && searchResult === 'found' && foundReportStatus === 'active' && (
                <div className="flex flex-col sm:flex-row gap-3 w-full">
                  {/* زر إرسال إشعار للمالك */}
                  <Button
                    onClick={handleNotifyOwner}
                    className="flex-1 h-14 bg-gradient-to-r from-orange-500 to-orange-600 hover:from-orange-600 hover:to-orange-700 text-white transition-all duration-300 text-lg font-bold shadow-lg shadow-orange-500/30 rounded-xl flex items-center justify-center gap-2"
                    disabled={isNotifying}
                  >
                    {isNotifying ? (
                      <>
                        <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white"></div>
                        <span>{t('processing')}</span>
                      </>
                    ) : (
                      t('notify_owner')
                    )}
                  </Button>
                  
                  {/* زر الواتساب - يظهر فقط بعد إبلاغ المالك بنجاح وإذا كان الواتساب مفعّلاً */}
                  {hasNotifiedOwner && ownerWhatsAppEnabled && (ownerRole === 'gold_business' || ownerRole === 'gold_user') && (
                    <Button
                      onClick={handleWhatsAppContact}
                      className="flex-1 h-14 bg-gradient-to-r from-green-500 to-green-600 hover:from-green-600 hover:to-green-700 text-white transition-all duration-300 text-lg font-bold shadow-lg shadow-green-500/30 rounded-xl flex items-center justify-center gap-2"
                      disabled={isCheckingWhatsApp}
                    >
                      {isCheckingWhatsApp ? (
                        <>
                          <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white"></div>
                          <span>{t('processing')}</span>
                        </>
                      ) : (
                        <>
                          <div className="w-6 h-6 rounded-full bg-white flex items-center justify-center mr-2">
                            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" className="lucide lucide-message-circle text-green-600"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"></path></svg>
                          </div>
                          <span>تواصل مع صاحب الهاتف</span>
                        </>
                      )}
                    </Button>
                  )}
                </div>
              )}

              {/* Not Registered Phone */}
              {searchResult === 'not_found' && !registeredPhoneDetails && (
                <section
                  className={`mx-auto flex w-full max-w-3xl flex-col items-center rounded-[2rem] border-2 px-6 py-10 text-center shadow-[0_18px_40px_rgba(15,23,42,0.12)] sm:px-12 sm:py-14 ${
                    isKnownRegisteredPhone
                      ? 'border-emerald-200 bg-[#effcf4]'
                      : 'border-amber-200 bg-[#fffaf0]'
                  }`}
                  dir="rtl"
                  aria-live="polite"
                >
                  <div className={`mb-7 flex size-28 items-center justify-center rounded-[1.75rem] shadow-[0_10px_24px_rgba(15,23,42,0.1)] ${
                    isKnownRegisteredPhone
                      ? 'bg-emerald-100 text-emerald-700'
                      : 'bg-amber-100 text-amber-700'
                  }`}>
                    {isKnownRegisteredPhone
                      ? <ShieldCheck size={52} strokeWidth={2.5} aria-hidden="true" />
                      : <Smartphone size={52} strokeWidth={2.5} aria-hidden="true" />}
                  </div>
                  <h2 className={`max-w-2xl text-3xl font-black leading-tight sm:text-5xl ${
                    isKnownRegisteredPhone ? 'text-emerald-700' : 'text-amber-800'
                  }`}>
                    {isKnownRegisteredPhone
                      ? t('search_result_no_report_title')
                      : t('search_result_not_registered_title')}
                  </h2>
                  <p className="mt-7 max-w-xl text-lg leading-relaxed text-slate-600 sm:text-2xl">
                    {isKnownRegisteredPhone
                      ? t('search_result_no_report_message')
                      : t('search_result_not_registered_message')}
                  </p>
                  {!user && isKnownRegisteredPhone && (
                    <p className="mt-3 max-w-xl text-base leading-relaxed text-slate-600 sm:text-lg">
                      {t('search_result_guest_registered_message')}
                    </p>
                  )}
                  <div className={`mt-7 flex max-w-xl items-start gap-3 rounded-2xl border px-4 py-4 text-right text-base font-bold leading-relaxed sm:text-lg ${
                    isKnownRegisteredPhone
                      ? 'border-emerald-200 bg-white/70 text-slate-700'
                      : 'border-amber-200 bg-white/75 text-amber-950'
                  }`}>
                    <AlertTriangle className="mt-1 size-5 shrink-0 text-amber-600" aria-hidden="true" />
                    <p>{t('search_result_check_other_imei')}</p>
                  </div>
                  {phoneId && (
                    <div className={`mt-7 flex w-full max-w-xl items-center justify-between gap-4 rounded-xl border px-5 py-3 text-sm sm:text-base ${
                      isKnownRegisteredPhone
                        ? 'border-emerald-200 bg-white/60'
                        : 'border-amber-200 bg-white/60'
                    }`} dir="rtl">
                      <span className="font-bold text-slate-600">IMEI</span>
                      <span className="font-mono font-bold tracking-normal text-slate-800" dir="ltr">{phoneId}</span>
                    </div>
                  )}
                </section>
              )}

              {!user && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" dir="rtl">
                  <Button className="h-12 justify-start gap-3 rounded-lg bg-[#176b91] px-4 text-right text-[15px] font-semibold text-white shadow-sm transition-colors hover:bg-[#125777] sm:col-span-2" onClick={() => navigate('/account-required', { state: { returnTo: '/register-phone', returnState: { imei: phoneId || imei } } })}>
                    <Smartphone className="size-5" aria-hidden="true" />
                    <span>تسجيل الهاتف</span>
                  </Button>
                  <Button variant="outline" className="h-11 justify-start gap-3 rounded-lg border-[#d9e4eb] bg-white px-4 text-right text-sm font-medium text-[#344b5c] shadow-none hover:border-[#afc8d6] hover:bg-[#f5f9fb] hover:text-[#17324a]" onClick={() => navigate('/account-required', { state: { returnTo: '/report', returnState: { imei: phoneId || imei } } })}>
                    <ClipboardPlus className="size-4 text-slate-500" aria-hidden="true" />
                    <span>الإبلاغ عن الهاتف</span>
                  </Button>
                  <Button variant="outline" className="h-11 justify-start gap-3 rounded-lg border-[#d9e4eb] bg-white px-4 text-right text-sm font-medium text-[#344b5c] shadow-none hover:border-[#afc8d6] hover:bg-[#f5f9fb] hover:text-[#17324a]" onClick={() => navigate('/account-required', { state: { returnTo: '/ownership-transfer', returnState: { imei: phoneId || imei } } })}>
                    <ArrowLeftRight className="size-4 text-slate-500" aria-hidden="true" />
                    <span>نقل الملكية</span>
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Upgrade Modal */}
      {showUpgradeModal && (
        <AdsOfferSlider onClose={() => setShowUpgradeModal(false)} userId={userId} isUpgradePrompt={true} />
      )}
    </PageContainer>
  );
};

export default WelcomeSearch;
