import React, { useState, useEffect } from 'react';
import { useNavigate, Link, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useLanguage } from '../contexts/LanguageContext';
import Logo from './Logo';
import { X, Search, Plus, LogOut, User, Settings, Key, Gift, MessageCircle, Coins, QrCode, Award, Download } from 'lucide-react';
import Notifications from './Notifications';
import NotificationBell from './NotificationBell';
import { useRewardBalance } from '@/hooks/useRewardBalance';
import { dailyRewardSchedule } from '@/data/rewards';
import { supabase } from '../lib/supabase';
import { useToast } from '@/hooks/use-toast';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import axiosInstance from '@/services/axiosInterceptor';
import QRCode from 'qrcode';
import { jsPDF } from 'jspdf';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { loadArabicFontSafe, processArabicTextWithEncoding } from '@/utils/pdf/arabic-final-solution';

const imageUrlToDataUrl = async (url: string): Promise<string> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`تعذر تحميل صورة الشعار (${response.status}).`);

  const blob = await response.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string'
      ? resolve(reader.result)
      : reject(new Error('تعذر قراءة صورة الشعار.'));
    reader.onerror = () => reject(new Error('تعذر قراءة صورة الشعار.'));
    reader.readAsDataURL(blob);
  });
};

const addContainedPdfImage = (doc: jsPDF, dataUrl: string, x: number, y: number, width: number, height: number) => {
  const image = doc.getImageProperties(dataUrl);
  const scale = Math.min(width / image.width, height / image.height);
  const fittedWidth = image.width * scale;
  const fittedHeight = image.height * scale;
  doc.addImage(dataUrl, x + (width - fittedWidth) / 2, y + (height - fittedHeight) / 2, fittedWidth, fittedHeight);
};

const AppNavbar: React.FC = () => {
  const { user, logout, isAdmin } = useAuth();
  const { t } = useLanguage();
  const navigate = useNavigate();
  const location = useLocation();
  const { toast } = useToast();
  // تم إزالة حالة menuOpen
  const [showForgotPasswordModal, setShowForgotPasswordModal] = useState(false);
  const [forgotPasswordData, setForgotPasswordData] = useState({
    imei: '',
    newPassword: ''
  });
  const [isProcessing, setIsProcessing] = useState(false);
  const [supportNumber, setSupportNumber] = useState('');
  const [countryCode, setCountryCode] = useState('');
  const { balance: coinBalance } = useRewardBalance();
  const userId = user?.id;
  const isBusinessUser = String(user?.role || '').toLowerCase().includes('business');
  const [dailyRewardStatus, setDailyRewardStatus] = useState({
    claimedToday: false,
    amount: dailyRewardSchedule[0].amount,
  });
  const [showStoreReferralDialog, setShowStoreReferralDialog] = useState(false);
  const [storeReferralLoading, setStoreReferralLoading] = useState(false);
  const [storeReferralError, setStoreReferralError] = useState('');
  const [storeReferralCode, setStoreReferralCode] = useState('');
  const [storeReferralQr, setStoreReferralQr] = useState('');
  const [storeReferralPoints, setStoreReferralPoints] = useState(0);
  const [storeReferralBalance, setStoreReferralBalance] = useState(0);
  const [storeName, setStoreName] = useState('');
  const [storeLogoUrl, setStoreLogoUrl] = useState('');
  const [downloadingReferralPdf, setDownloadingReferralPdf] = useState(false);

  useEffect(() => {
    let active = true;
    const syncDailyRewardStatus = async () => {
      if (isBusinessUser) return;
      if (!userId) {
        if (active) setDailyRewardStatus({ claimedToday: false, amount: dailyRewardSchedule[0].amount });
        return;
      }

      const { data, error } = await supabase.rpc('get_daily_reward_status');
      if (error) {
        console.warn('Could not sync daily reward status:', error.message);
        return;
      }
      if (!active || !data) return;

      const status = data as { claimed_today?: boolean; amount?: number };
      setDailyRewardStatus({
        claimedToday: Boolean(status.claimed_today),
        amount: Number(status.amount) || dailyRewardSchedule[0].amount,
      });
    };

    void syncDailyRewardStatus();
    window.addEventListener('imei-safe-daily-reward-updated', syncDailyRewardStatus);
    window.addEventListener('focus', syncDailyRewardStatus);
    return () => {
      active = false;
      window.removeEventListener('imei-safe-daily-reward-updated', syncDailyRewardStatus);
      window.removeEventListener('focus', syncDailyRewardStatus);
    };
  }, [userId, isBusinessUser]);

  useEffect(() => {
    if (!isBusinessUser || !userId) return;
    let active = true;

    const syncStoreReferralBalance = async () => {
      try {
        const { data } = await axiosInstance.get('/api/business/referral-info');
        if (!active || !data?.success) return;
        setStoreReferralPoints(Number(data.phoneRegistrationPoints) || 0);
        setStoreReferralBalance(Number(data.points) || 0);
        setStoreName(String(data.business?.name || '').trim());
        setStoreLogoUrl(String(data.business?.logoUrl || '').trim());
        if (data.referralCode) setStoreReferralCode(String(data.referralCode).trim());
      } catch (error) {
        console.warn('Could not load store referral balance:', error);
      }
    };

    void syncStoreReferralBalance();
    window.addEventListener('focus', syncStoreReferralBalance);
    window.addEventListener('imei-safe-store-logo-updated', syncStoreReferralBalance);
    return () => {
      active = false;
      window.removeEventListener('focus', syncStoreReferralBalance);
      window.removeEventListener('imei-safe-store-logo-updated', syncStoreReferralBalance);
    };
  }, [isBusinessUser, userId]);

  const openStoreReferral = async () => {
    setShowStoreReferralDialog(true);
    if (storeReferralLoading) return;

    setStoreReferralLoading(true);
    setStoreReferralError('');
    try {
      const { data } = await axiosInstance.get('/api/business/referral-info');
      const code = String(data?.referralCode || '').trim();
      if (!data?.success || !code) throw new Error('تعذر تحميل رمز إحالة المتجر.');

      const referralUrl = new URL('https://app.imeisafe.me/');
      referralUrl.searchParams.set('ref', code);
      const qrDataUrl = await QRCode.toDataURL(referralUrl.toString(), {
        errorCorrectionLevel: 'H',
        width: 900,
        margin: 4,
        color: { dark: '#0c1f39', light: '#ffffff' },
      });

      setStoreReferralCode(code);
      setStoreReferralQr(qrDataUrl);
      setStoreReferralPoints(Number(data.phoneRegistrationPoints) || 0);
      setStoreReferralBalance(Number(data.points) || 0);
      setStoreName(String(data.business?.name || '').trim());
      setStoreLogoUrl(String(data.business?.logoUrl || '').trim());
    } catch (error: any) {
      console.error('Could not load store referral QR:', error);
      setStoreReferralError(error?.response?.data?.error || error?.message || 'تعذر تحميل باركود الإحالة.');
    } finally {
      setStoreReferralLoading(false);
    }
  };

  const downloadStoreReferralPdf = async () => {
    if (!storeReferralQr || !storeReferralCode) return;
    setDownloadingReferralPdf(true);

    try {
      const pageWidth = 108;
      const pageHeight = 160;
      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: [pageWidth, pageHeight] });
      await loadArabicFontSafe(doc);

      const appLogoDataUrl = await imageUrlToDataUrl('/images/imei-logo.png');
      let storeLogoDataUrl: string | null = null;
      try {
        if (storeLogoUrl) storeLogoDataUrl = await imageUrlToDataUrl(storeLogoUrl);
      } catch (error) {
        console.warn('Could not load store logo for referral card:', error);
      }

      const navy = [12, 31, 57] as const;
      const blue = [25, 126, 190] as const;
      const cyan = [31, 190, 225] as const;
      const orange = [239, 112, 24] as const;
      const center = pageWidth / 2;

      doc.setFillColor(244, 249, 255);
      doc.rect(0, 0, pageWidth, pageHeight, 'F');
      doc.setFillColor(225, 243, 255);
      doc.ellipse(6, 1, 25, 13, 'F');
      doc.setFillColor(255, 238, 219);
      doc.ellipse(102, 3, 12, 15, 'F');
      addContainedPdfImage(doc, appLogoDataUrl, 34, 3, 40, 17);

      doc.setTextColor(...navy);
      doc.setFontSize(17);
      doc.text(processArabicTextWithEncoding('سجّل موبايلك الآن'), center, 29, { align: 'center' });
      doc.setTextColor(...blue);
      doc.setFontSize(10.5);
      doc.text(processArabicTextWithEncoding('لحماية هاتفك وإثبات ملكيته'), center, 37, { align: 'center' });
      doc.setDrawColor(...orange);
      doc.setLineWidth(0.7);
      doc.line(15, 36, 24, 36);
      doc.line(84, 36, 93, 36);

      doc.setFillColor(255, 255, 255);
      doc.setDrawColor(...cyan);
      doc.setLineWidth(1);
      doc.roundedRect(20, 41, 68, 18, 9, 9, 'FD');
      if (storeLogoDataUrl) {
        addContainedPdfImage(doc, storeLogoDataUrl, 26, 42.5, 56, 15);
      } else {
        doc.setTextColor(...navy);
        doc.setFontSize(10);
        doc.text(processArabicTextWithEncoding(storeName || 'متجر IMEI SAFE'), center, 52, { align: 'center', maxWidth: 60 });
      }

      doc.setFillColor(237, 246, 255);
      doc.setDrawColor(216, 231, 247);
      doc.setLineWidth(0.45);
      doc.roundedRect(13, 60, 82, 47, 7, 7, 'FD');
      doc.setFillColor(255, 255, 255);
      doc.roundedRect(32, 60, 44, 44, 3, 3, 'F');
      doc.addImage(storeReferralQr, 'PNG', 35, 63, 38, 38);
      doc.setLineWidth(1.7);
      doc.setDrawColor(...cyan);
      doc.line(30, 68, 30, 60);
      doc.line(30, 60, 39, 60);
      doc.line(69, 60, 78, 60);
      doc.line(78, 60, 78, 68);
      doc.line(30, 96, 30, 104);
      doc.line(30, 104, 39, 104);
      doc.setDrawColor(...orange);
      doc.line(69, 104, 78, 104);
      doc.line(78, 96, 78, 104);

      doc.setFillColor(255, 255, 255);
      doc.setDrawColor(207, 226, 245);
      doc.roundedRect(20, 109, 68, 11, 5, 5, 'FD');
      doc.setDrawColor(...orange);
      doc.setLineWidth(1.1);
      doc.roundedRect(24, 112, 5, 5, 1, 1, 'S');
      doc.setTextColor(...navy);
      doc.setFontSize(8);
      doc.text(processArabicTextWithEncoding('امسح الرمز'), 80, 113.8, { align: 'right' });
      doc.setTextColor(...blue);
      doc.setFontSize(6.5);
      doc.text(processArabicTextWithEncoding('لتحميل التطبيق والتسجيل'), 80, 118, { align: 'right' });

      doc.setDrawColor(153, 191, 224);
      doc.setLineWidth(0.3);
      doc.line(36, 133, 36, 146);
      doc.line(72, 133, 72, 146);

      doc.setDrawColor(...blue);
      doc.setLineWidth(0.8);
      doc.roundedRect(83, 133, 5, 8, 1, 1, 'S');
      doc.line(85, 139.5, 86, 139.5);
      doc.setTextColor(...navy);
      doc.setFontSize(7.5);
      doc.text(processArabicTextWithEncoding('تسجيل الهاتف'), 85.5, 146, { align: 'center' });

      doc.setDrawColor(...blue);
      doc.line(52, 136, 60, 136);
      doc.line(60, 136, 58, 134);
      doc.line(60, 136, 58, 138);
      doc.setDrawColor(...orange);
      doc.line(60, 140, 52, 140);
      doc.line(52, 140, 54, 138);
      doc.line(52, 140, 54, 142);
      doc.setTextColor(...navy);
      doc.setFontSize(7.5);
      doc.text(processArabicTextWithEncoding('نقل الملكية'), 56, 146, { align: 'center' });

      doc.setDrawColor(...orange);
      doc.setLineWidth(0.8);
      doc.line(16, 134, 20, 132);
      doc.line(20, 132, 24, 134);
      doc.line(24, 134, 23, 139);
      doc.line(23, 139, 20, 142);
      doc.line(20, 142, 17, 139);
      doc.line(17, 139, 16, 134);
      doc.setDrawColor(255, 255, 255);
      doc.line(18, 137, 19.5, 138.5);
      doc.line(19.5, 138.5, 22, 135.5);
      doc.setTextColor(...navy);
      doc.setFontSize(7.5);
      doc.text(processArabicTextWithEncoding('بلاغ فقد'), 20, 146, { align: 'center' });

      doc.setTextColor(...navy);
      doc.setFontSize(6);
      doc.text(processArabicTextWithEncoding('رمز الإحالة'), center, 123, { align: 'center' });
      doc.setFillColor(237, 246, 255);
      doc.setDrawColor(216, 231, 247);
      doc.roundedRect(8, 124.5, 92, 7, 2, 2, 'FD');
      doc.setTextColor(...navy);
      doc.setFontSize(7);
      doc.text(storeReferralCode, center, 129.2, { align: 'center', maxWidth: 88 });

      doc.setFillColor(...navy);
      doc.rect(2.5, 149, pageWidth - 5, 8.5, 'F');
      doc.setFillColor(...blue);
      doc.rect(2.5, 149, 51, 0.8, 'F');
      doc.setFillColor(...orange);
      doc.rect(54, 149, 51.5, 0.8, 'F');
      doc.setTextColor(255, 255, 255);
      doc.setFontSize(8.5);
      doc.text('app.imeisafe.me', center, 153.7, { align: 'center' });
      doc.setTextColor(203, 213, 225);
      doc.setFontSize(5.5);
      doc.text(processArabicTextWithEncoding('تطبيق مجتمعي وليس جهة رسمية'), center, 156.5, { align: 'center' });

      const fileName = `imei-safe-referral-${storeReferralCode}.pdf`;
      if (Capacitor.isNativePlatform()) {
        const pdfData = doc.output('datauristring').split(',')[1];
        if (!pdfData) throw new Error('تعذر تجهيز ملف PDF.');
        const file = await Filesystem.writeFile({
          path: fileName,
          data: pdfData,
          directory: Directory.Cache,
        });
        await Share.share({
          title: 'باركود إحالة المحل',
          text: 'باركود إحالة المحل لتسجيل الهواتف الجديدة',
          url: file.uri,
          dialogTitle: 'مشاركة بطاقة الإحالة',
        });
      } else {
        doc.save(fileName);
      }
    } catch (error) {
      console.error('Could not create store referral PDF:', error);
      toast({
        title: t('error'),
        description: error instanceof Error ? error.message : 'تعذر إنشاء بطاقة الإحالة PDF.',
        variant: 'destructive',
      });
    } finally {
      setDownloadingReferralPdf(false);
    }
  };

  const handleLogout = () => {
    logout();
    navigate('/login');
  
  };

  const handleForgotPassword = async () => {
    if (!forgotPasswordData.imei || !forgotPasswordData.newPassword) {
      toast({
        title: t('error'),
        description: t('dashboard_all_fields_required'),
        variant: 'destructive'
      });
      return;
    }

    setIsProcessing(true);

    try {
      const resp = await fetch('/api/reset-registered-phone-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imei: forgotPasswordData.imei, newPassword: forgotPasswordData.newPassword })
      });

      if (!resp.ok) {
        const errText = await resp.text();
        toast({ title: t('error'), description: errText || t('dashboard_password_update_error'), variant: 'destructive' });
        setIsProcessing(false);
        return;
      }

      toast({ title: t('success'), description: t('dashboard_password_updated') });
      setShowForgotPasswordModal(false);
      setForgotPasswordData({ imei: '', newPassword: '' });
    } catch (error) {
      console.error('Error updating password:', error);
      toast({ title: t('error'), description: t('dashboard_password_update_error'), variant: 'destructive' });
    } finally {
      setIsProcessing(false);
    }
  };

  // جلب معلومات الدعم الفني من قاعدة البيانات
  useEffect(() => {
    const fetchSupportInfo = async () => {
      try {
        console.log('جاري جلب بيانات الدعم الفني...');
        
        // جلب رقم الهاتف ورمز الدولة فقط
        const { data, error } = await supabase
          .from('support')
          .select('phone, cun');

        if (error) {
          console.error('خطأ في جلب بيانات الدعم الفني:', error);
          return;
        }

        // طباعة البيانات المسترجعة للتصحيح
        console.log('بيانات الدعم الفني المسترجعة:', data);
        
        // إذا كانت هناك بيانات، خذ السجل الأول
        if (data && data.length > 0) {
          const firstRecord = data[0];
          console.log('السجل الأول:', firstRecord);
          
          setSupportNumber(firstRecord.phone || '');
          setCountryCode(firstRecord.cun || '');
          
          console.log('تم تحديث معلومات الدعم الفني:', {
            phone: firstRecord.phone,
            cun: firstRecord.cun
          });
        } else {
          console.log('لا توجد بيانات في جدول الدعم الفني');
          // جرب استخدام قيم افتراضية للتصحيح
          setSupportNumber('1234567890');
          setCountryCode('20');
        }
      } catch (err) {
        console.error('خطأ في جلب بيانات الدعم الفني:', err);
      }
    };

    fetchSupportInfo();
  }, []);

  // دالة للتعامل مع الضغط على زر الدعم الفني
  const handleSupportClick = () => {
    if (!supportNumber) {
      toast({
        title: 'خطأ',
        description: 'رقم الدالفني غير متاح حالياً، يرجى المحاولة لاحقاً',
        variant: 'destructive'
      });
      return;
    }

    // فتح رابط واتساب مع رقم الدعم الفني مع رمز الدولة
    const fullNumber = countryCode ? `${countryCode}${supportNumber}` : supportNumber;
    const cleanPhone = fullNumber.replace(/\D/g, '');
    const whatsappDeepLink = `whatsapp://send?phone=${cleanPhone}`;
    const whatsappWebLink = `https://wa.me/${cleanPhone}`;

    const capacitor = (window as any)?.Capacitor;
    if (capacitor) {
      try {
        capacitor.Plugins.Browser.open({ url: whatsappDeepLink });
      } catch (e) {
        capacitor.Plugins.Browser.open({ url: whatsappWebLink });
      }
    } else {
      window.location.href = whatsappDeepLink;
      setTimeout(() => {
        window.open(whatsappWebLink, '_blank');
      }, 500);
    }
  };

  // bonus system removed: package/role will govern privileges

  return (
    <div className="relative">
      {/* تم تعديل الكلاسات لتكون متجاوبة مع مختلف أحجام الشاشات */}
      <div className="flex justify-between items-center pt-3 pb-2 px-4">
        <div className="flex items-center h-14 min-h-[3.5rem]">
          {/* تصغير حجم الشعار على الشاشات الصغيرة */}
          <Logo size="md" className="scale-110" />
        </div>

        <div className="flex items-center gap-2 h-14 min-h-[3.5rem]">
          <div className="relative">
            <button
              type="button"
              onClick={() => isBusinessUser ? void openStoreReferral() : navigate('/daily-reward')}
              className={`group inline-flex min-h-11 min-w-0 max-w-[min(260px,calc(100vw-2rem))] items-center gap-2 rounded-2xl border px-2.5 py-1 text-right shadow-[0_6px_16px_rgba(2,6,23,0.12)] backdrop-blur-md transition hover:-translate-y-0.5 ${isBusinessUser ? 'border-teal-200/90 bg-white/90 hover:bg-teal-50' : 'border-amber-200/80 bg-white/80 hover:bg-amber-50'}`}
              aria-label={isBusinessUser ? `نقاط إحالة المحل: ${storeReferralBalance}. عرض باركود الإحالة` : dailyRewardStatus.claimedToday ? t('dashboard_daily_reward_claimed') : t('dashboard_daily_reward', { amount: String(dailyRewardStatus.amount) })}
            >
              <span className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white shadow-inner ${isBusinessUser ? 'bg-gradient-to-br from-teal-500 to-emerald-600 shadow-teal-700/30' : 'bg-gradient-to-br from-amber-300 to-orange-400 shadow-amber-600/30'}`}>
                {isBusinessUser ? <Award className="h-3.5 w-3.5 drop-shadow-sm" /> : <Coins className="h-3.5 w-3.5 drop-shadow-sm" />}
                {!isBusinessUser && !dailyRewardStatus.claimedToday && userId && <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-rose-500 ring-2 ring-white"><span className="absolute inset-0 animate-ping rounded-full bg-rose-400 opacity-60" /></span>}
              </span>
              <span className="flex min-w-0 flex-col items-center gap-0 text-center leading-none">
                <span className="text-xs font-extrabold leading-none text-slate-700">{isBusinessUser ? 'نقاط المحل' : t('dashboard_tap_collect')}</span>
                <span className="max-w-full text-sm font-black leading-none text-slate-900 [overflow-wrap:anywhere]">{new Intl.NumberFormat('en-US').format(isBusinessUser ? storeReferralBalance : coinBalance)}</span>
                {isBusinessUser ? (
                  <span className="max-w-full whitespace-nowrap rounded-full bg-teal-100 px-1 py-0.5 text-[10px] font-black leading-none text-teal-800">عرض باركود الإحالة</span>
                ) : dailyRewardStatus.claimedToday ? null : userId ? (
                  <span className="animate-pulse max-w-full whitespace-normal rounded-full bg-amber-100 px-1 py-0.5 text-[10px] font-black leading-none text-amber-800">🎁 +{dailyRewardStatus.amount}</span>
                ) : (
                  <span className="whitespace-nowrap text-[9px] font-black leading-none text-amber-700">{t('dashboard_login_reward')}</span>
                )}
              </span>
            </button>
          </div>
          {/* تم إزالة زر القائمة المنسدلة */}
        </div>
      </div>

      {/* Modal لنسيت كلمة المرور */}
      {showForgotPasswordModal && (
        <Dialog open={showForgotPasswordModal} onOpenChange={setShowForgotPasswordModal}>
          <DialogContent className="bg-imei-darker border-imei-cyan/30">
            <DialogHeader className="text-center">
              <DialogTitle className="text-white text-center">{t('dashboard_reset_password_title')}</DialogTitle>
              <DialogDescription className="text-gray-300 text-center">
                {t('dashboard_reset_password_description')}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4">
              <div>
                <label className="block text-white mb-2">IMEI</label>
                <input
                  type="text"
                  value={forgotPasswordData.imei}
                  onChange={(e) => setForgotPasswordData(prev => ({
                    ...prev,
                    imei: e.target.value.replace(/\D/g, '')
                  }))}
                  className="input-field w-full"
                  maxLength={15}
                  placeholder={t('dashboard_enter_imei')}
                />
              </div>

              <div>
                <label className="block text-white mb-2">{t('dashboard_new_password')}</label>
                <input
                  type="password"
                  value={forgotPasswordData.newPassword}
                  onChange={(e) => setForgotPasswordData(prev => ({
                    ...prev,
                    newPassword: e.target.value
                  }))}
                  className="input-field w-full"
                  placeholder={t('dashboard_enter_new_password')}
                />
              </div>
            </div>

            <DialogFooter className="gap-3">
              <Button
                onClick={() => setShowForgotPasswordModal(false)}
                variant="outline"
                className="border-imei-cyan/30 text-white"
              >
                {t('cancel')}
              </Button>
              <Button
                onClick={handleForgotPassword}
                disabled={isProcessing}
                className="bg-orange-500 hover:bg-orange-600 text-white border-orange-500"
              >
                {isProcessing ? t('dashboard_updating') : t('dashboard_update_password')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {isBusinessUser && (
        <Dialog open={showStoreReferralDialog} onOpenChange={setShowStoreReferralDialog}>
          <DialogContent dir="rtl" className="w-[calc(100%-2rem)] max-w-sm overflow-hidden rounded-3xl border-0 bg-white p-0 text-right shadow-2xl">
            <div className="bg-gradient-to-l from-teal-700 via-emerald-700 to-cyan-800 p-5 text-white">
              <DialogHeader className="text-right">
                <DialogTitle className="flex items-center gap-2 text-xl font-black text-white">
                  <QrCode className="h-5 w-5" />
                  باركود إحالة المحل
                </DialogTitle>
                <DialogDescription className="mt-1 text-sm leading-6 text-teal-50">
                  {storeName ? `شارك رمز ${storeName} ليكسب المحل نقاطًا عند تسجيل هاتف جديد.` : 'شارك هذا الرمز ليكسب المحل نقاطًا عند تسجيل هاتف جديد.'}
                </DialogDescription>
              </DialogHeader>
            </div>
            <div className="space-y-4 p-5">
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-2xl bg-teal-50 p-3 text-center">
                  <p className="text-xs font-bold text-slate-600">رصيد نقاط المحل</p>
                  <p className="mt-1 text-2xl font-black text-teal-800">{new Intl.NumberFormat('en-US').format(storeReferralBalance)}</p>
                </div>
                <div className="rounded-2xl bg-sky-50 p-3 text-center">
                  <p className="text-xs font-bold text-slate-600">نقاط لكل هاتف</p>
                  <p className="mt-1 text-2xl font-black text-sky-800">{new Intl.NumberFormat('en-US').format(storeReferralPoints)}</p>
                </div>
              </div>
              <div className="mx-auto flex aspect-square w-56 items-center justify-center rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
                {storeReferralLoading ? (
                  <span className="text-sm font-bold text-slate-500">جارٍ تحميل باركود الإحالة...</span>
                ) : storeReferralError ? (
                  <span role="alert" className="text-center text-sm font-bold text-rose-700">{storeReferralError}</span>
                ) : storeReferralQr ? (
                  <img src={storeReferralQr} alt="باركود إحالة المحل" className="h-full w-full object-contain" />
                ) : (
                  <span className="text-sm font-bold text-slate-500">باركود الإحالة غير متاح.</span>
                )}
              </div>
              {storeReferralCode && <p className="break-all text-center text-xs font-bold text-slate-500">رمز الإحالة: {storeReferralCode}</p>}
              <Button
                type="button"
                onClick={() => void downloadStoreReferralPdf()}
                disabled={!storeReferralQr || downloadingReferralPdf}
                className="w-full rounded-xl bg-teal-700 font-bold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download className="ml-2 h-4 w-4" />
                {downloadingReferralPdf ? 'جارٍ تجهيز البطاقة...' : 'تحميل بطاقة الإحالة PDF'}
              </Button>
              {storeReferralError && <Button type="button" onClick={() => void openStoreReferral()} className="w-full rounded-xl bg-teal-700 font-bold text-white hover:bg-teal-800">إعادة المحاولة</Button>}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
};

export default AppNavbar;
