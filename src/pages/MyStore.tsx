import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowUpRight, Award, BadgeCheck, BadgeX, Building2, Camera, CheckCircle2, ChevronLeft, ChevronRight, Clock3, Crown, Coins, Download, Gift, Megaphone, PackagePlus, QrCode, Store, Tags, Upload } from 'lucide-react';
import QRCode from 'qrcode';
import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import axiosInstance from '@/services/axiosInterceptor';
import AppNavbar from '@/components/AppNavbar';
import PageContainer from '@/components/PageContainer';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/lib/supabase';
import { useLanguage } from '@/contexts/LanguageContext';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { useToast } from '@/hooks/use-toast';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

const canvasToPngBlob = (canvas: HTMLCanvasElement): Promise<Blob> => new Promise((resolve, reject) => {
  canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('تعذر تجهيز صورة الشعار.')), 'image/png');
});

const prepareStoreLogo = async (file: File): Promise<Blob> => {
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  const isSvg = file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg');
  if (!isPdf && !isSvg) return file;

  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('المتصفح لا يدعم تجهيز صورة الشعار.');

  if (isPdf) {
    const pdf = await pdfjsLib.getDocument({
      data: await file.arrayBuffer(),
      isEvalSupported: false,
      maxImageSize: 4000000,
    }).promise;
    try {
      if (pdf.numPages < 1) throw new Error('ملف PDF لا يحتوي على صفحات.');
      const page = await pdf.getPage(1);
      const firstViewport = page.getViewport({ scale: 1 });
      const scale = Math.min(1.5, 1024 / Math.max(firstViewport.width, firstViewport.height));
      const viewport = page.getViewport({ scale });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, canvasContext: context, viewport }).promise;
    } finally {
      await pdf.destroy();
    }
  } else {
    const image = await createImageBitmap(file);
    try {
      const scale = Math.min(1, 1024 / Math.max(image.width, image.height));
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
    } finally {
      image.close();
    }
  }

  return canvasToPngBlob(canvas);
};

type StoreProfile = {
  id: string;
  store_name: string | null;
  business_type: string | null;
  status: string | null;
  store_image_url: string | null;
};

type PackageInfo = {
  planType: string;
  expiresAt: string;
  daysRemaining: number;
  publishAdsCount: number;
  publishedAdsCount: number;
  remainingAds: number;
  monthlyQuotaRenewsAt: string | null;
};

type StoreRedemption = {
  id: string;
  product_name: string;
  business_name?: string | null;
  coins_used: number;
  original_price: number;
  offer_price: number;
  currency_symbol: string;
  status: string;
  redeemed_at: string;
};

const actionItems = [
  {
    titleKey: 'store_sell_now',
    descriptionKey: 'store_sell_now_description',
    to: '/seller-dashboard',
    Icon: PackagePlus,
    iconClass: 'bg-orange-100 text-orange-700',
    arrowClass: 'text-orange-600',
  },
  {
    titleKey: 'store_create_ad',
    descriptionKey: 'store_create_ad_description',
    to: '/create-advertisement',
    Icon: Megaphone,
    iconClass: 'bg-blue-100 text-blue-700',
    arrowClass: 'text-blue-600',
  },
  {
    titleKey: 'store_offers',
    descriptionKey: 'store_offers_description',
    to: '/business-offers',
    Icon: Tags,
    iconClass: 'bg-emerald-100 text-emerald-700',
    arrowClass: 'text-emerald-600',
  },
];

const MyStore: React.FC = () => {
  const { user } = useAuth();
  const { t, language } = useLanguage();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [profile, setProfile] = useState<StoreProfile | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [imageFailed, setImageFailed] = useState(false);
  const [businessLogoUrl, setBusinessLogoUrl] = useState<string | null>(null);
  const [businessLogoReviewStatus, setBusinessLogoReviewStatus] = useState<string | null>(null);
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const [packageInfo, setPackageInfo] = useState<PackageInfo | null>(null);
  const [storeRedemptionQr, setStoreRedemptionQr] = useState<string | null>(null);
  const [downloadingStoreQr, setDownloadingStoreQr] = useState(false);
  const [redemptions, setRedemptions] = useState<StoreRedemption[]>([]);
  const [redemptionCount, setRedemptionCount] = useState(0);

  useEffect(() => {
    if (!profile?.id) {
      setStoreRedemptionQr(null);
      return;
    }

    let active = true;
    QRCode.toDataURL(`IMEI-SAFE:STORE:${profile.id}`, {
      errorCorrectionLevel: 'H',
      width: 1024,
      margin: 4,
      color: { dark: '#0f172a', light: '#ffffff' },
    }).then((dataUrl) => {
      if (active) setStoreRedemptionQr(dataUrl);
    }).catch((error) => {
      console.error('Failed to generate store redemption QR code:', error);
      if (active) setStoreRedemptionQr(null);
    });

    return () => { active = false; };
  }, [profile?.id]);

  useEffect(() => {
    let active = true;

    const loadStore = async () => {
      if (!user?.id) {
        setLoading(false);
        return;
      }

      try {
        const [{ data: business }, { data: userData }] = await Promise.all([
          supabase
            .from('businesses')
            .select('id, store_name, business_type, status, store_image_url')
            .eq('user_id', user.id)
            .maybeSingle(),
          supabase
            .from('users')
            .select('role, expires_at')
            .eq('id', user.id)
            .maybeSingle(),
        ]);

        if (!active) return;
        const storeProfile = business as StoreProfile | null;
        setProfile(storeProfile);
        setBusinessLogoUrl(null);
        setBusinessLogoReviewStatus(null);
        if (storeProfile) {
          try {
            const { data: logoData } = await axiosInstance.get('/api/business/store-logo');
            if (active && logoData?.success) {
              setBusinessLogoUrl(logoData.pendingLogoUrl || logoData.logoUrl || null);
              setBusinessLogoReviewStatus(logoData.logoReviewStatus || 'approved');
            }
          } catch (error) {
            console.warn('Could not load business logo:', error);
          }
        }

        const rawRole = String(userData?.role || user.role || 'free').toLowerCase();
        const normalizedRole = rawRole.trim().replace(/[\s-]+/g, '_');
        const basePlan = normalizedRole.split('_')[0];
        const expiryTime = userData?.expires_at ? new Date(userData.expires_at).getTime() : 0;
        const daysRemaining = expiryTime ? Math.max(0, Math.ceil((expiryTime - Date.now()) / 86400000)) : 0;
        try {
          const { data: packageStats } = await axiosInstance.get('/api/ads/package-remaining');
          if (active && packageStats?.ok) {
            setPackageInfo({
              planType: String(packageStats.planType || basePlan).toUpperCase(),
              expiresAt: userData?.expires_at || '',
              daysRemaining,
              publishAdsCount: Number(packageStats.publishAdsCount) || 0,
              publishedAdsCount: Number(packageStats.actualPublishedAdsCount) || 0,
              remainingAds: Number(packageStats.remainingAds) || 0,
              monthlyQuotaRenewsAt: packageStats.monthlyQuotaRenewsAt || null,
            });
          }
        } catch (error) {
          console.warn('Could not load store package ad counts:', error);
        }

        const storedUrl = storeProfile?.store_image_url || null;
        if (storedUrl) {
          let refreshedUrl = storedUrl;
          const marker = '/storage/v1/object/';
          const markerIndex = storedUrl.indexOf(marker);
          if (markerIndex >= 0) {
            const storagePath = storedUrl.slice(markerIndex + marker.length).replace(/^(public|sign)\//, '');
            const bucketPrefix = 'business-assets/';
            const bucketIndex = storagePath.indexOf(bucketPrefix);
            const filePath = bucketIndex >= 0 ? decodeURIComponent(storagePath.slice(bucketIndex + bucketPrefix.length).split('?')[0]) : '';
            if (filePath) {
              const { data: signedUrlData } = await supabase.storage.from('business-assets').createSignedUrl(filePath, 60 * 60);
              refreshedUrl = signedUrlData?.signedUrl || storedUrl;
            }
          }
          if (active) setImageUrl(refreshedUrl);
        }
      } catch (error) {
        console.error('Failed to load store profile:', error);
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadStore();
    return () => { active = false; };
  }, [user?.id, user?.role]);

  useEffect(() => {
    if (!user?.id) return;
    let active = true;
    const refreshPackageCounts = async () => {
      try {
        const { data } = await axiosInstance.get('/api/ads/package-remaining');
        if (!active || !data?.ok) return;
        setPackageInfo((current) => current ? {
          ...current,
          planType: String(data.planType || current.planType).toUpperCase(),
          daysRemaining: Math.max(0, Number(data.daysRemaining) || 0),
          publishAdsCount: Number(data.publishAdsCount) || 0,
          publishedAdsCount: Number(data.actualPublishedAdsCount) || 0,
          remainingAds: Number(data.remainingAds) || 0,
          monthlyQuotaRenewsAt: data.monthlyQuotaRenewsAt || null,
        } : current);
      } catch (error) {
        console.warn('Could not refresh store package ad counts:', error);
      }
    };
    const interval = window.setInterval(() => void refreshPackageCounts(), 30000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [user?.id]);

  useEffect(() => {
    let active = true;
    const loadRedemptions = async () => {
      if (!user?.id) return;
      try {
        const { data } = await axiosInstance.get('/api/business/reward-redemptions');
        if (!active) return;
        setRedemptions(data?.redemptions || []);
        setRedemptionCount(Number(data?.total_count) || 0);
      } catch (error) {
        console.warn('Could not load store reward redemptions:', error);
      }
    };
    void loadRedemptions();
    return () => { active = false; };
  }, [user?.id]);

  const storeName = profile?.store_name?.trim() || t('my_store');
  const statusLabel = profile?.status === 'approved' ? t('store_verified') : profile?.status === 'rejected' ? t('store_needs_update') : t('store_under_review');
  const initials = storeName.slice(0, 2).toUpperCase();
  const downloadStoreQr = async (qrData: string | null) => {
    if (!qrData || !profile?.id) return;
    const fileName = `imei-safe-store-redemption-${profile.id.slice(0, 8)}.png`;
    setDownloadingStoreQr(true);

    try {
      const base64Data = qrData.split(',')[1];
      if (!base64Data) throw new Error(t('store_qr_download_error'));

      if (Capacitor.isNativePlatform()) {
        const result = await Filesystem.writeFile({
          path: fileName,
          data: base64Data,
          directory: Directory.Cache,
        });
        await Share.share({
          title: t('store_qr_share_title'),
          text: t('store_qr_share_text'),
          url: result.uri,
          dialogTitle: t('store_qr_share_title'),
        });
        return;
      }

      const response = await fetch(qrData);
      const blob = await response.blob();
      const file = new File([blob], fileName, { type: 'image/png' });
      if (navigator.canShare?.({ files: [file] }) && navigator.share) {
        await navigator.share({ files: [file], title: t('store_qr_share_title') });
        return;
      }

      const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
      if (isMobile) {
        window.open(URL.createObjectURL(blob), '_blank', 'noopener,noreferrer');
        toast({ title: t('store_qr_opened_title'), description: t('store_qr_opened_description') });
        return;
      }

      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      console.error('Failed to export store QR code:', error);
      toast({ title: t('store_qr_download_error_title'), description: t('store_qr_download_error'), variant: 'destructive' });
    } finally {
      setDownloadingStoreQr(false);
    }
  };

  const handleStoreLogoUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !profile?.id || !user?.id) return;

    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    const isImage = file.type.startsWith('image/');
    if (!isPdf && !isImage) {
      toast({ title: t('error'), description: 'اختر ملف صورة أو PDF صالحًا.', variant: 'destructive' });
      return;
    }
    const fileSizeLimit = isPdf ? 10 * 1024 * 1024 : 5 * 1024 * 1024;
    if (file.size > fileSizeLimit) {
      toast({ title: t('error'), description: `حجم الملف يتجاوز الحد المسموح (${isPdf ? '10' : '5'} ميجابايت).`, variant: 'destructive' });
      return;
    }

    setUploadingLogo(true);
    try {
      const pngLogo = await prepareStoreLogo(file);
      const { data } = await axiosInstance.put('/api/business/store-logo', pngLogo, {
        headers: { 'Content-Type': 'application/octet-stream' },
      });
      if (!data?.success || !data.pendingLogoUrl || !data.pendingStoreLogoPath) {
        throw new Error(data?.error || 'تعذر حفظ شعار المحل.');
      }

      setBusinessLogoUrl(String(data.pendingLogoUrl));
      setBusinessLogoReviewStatus('pending');
      window.dispatchEvent(new Event('imei-safe-store-logo-updated'));
      toast({ title: t('success'), description: 'تم إرسال الشعار لمراجعة الإدارة، وسيظل مخفياً حتى الموافقة عليه.' });
    } catch (error) {
      console.error('Failed to upload business logo:', error);
      const errorCode = (error as { response?: { data?: { error?: string; message?: string } } })?.response?.data?.error;
      const errorMessage = errorCode === 'unsupported_logo_type'
        ? 'صيغة الملف غير مدعومة. استخدم صورة أو PDF.'
        : errorCode === 'invalid_logo_image'
          ? 'تعذر قراءة الصورة. جرّب ملف صورة آخر.'
          : errorCode === 'logo_file_too_large'
            ? 'حجم الشعار بعد المعالجة أكبر من المسموح.'
            : (error as { response?: { data?: { message?: string } } })?.response?.data?.message
              || (error instanceof Error ? error.message : 'تعذر رفع شعار المحل.');
      toast({
        title: t('error'),
        description: errorMessage,
        variant: 'destructive',
      });
    } finally {
      setUploadingLogo(false);
    }
  };

  return (
    <PageContainer>
      <AppNavbar />
      <main className="mx-auto flex w-full max-w-3xl flex-col px-3 pb-8 pt-2 sm:px-5">
        <header className="order-1 mb-4 flex items-center gap-3">
          <button type="button" onClick={() => navigate(-1)} className="rounded-full bg-white p-2 text-slate-700 shadow-sm ring-1 ring-slate-200" aria-label={t('store_back')}><ArrowLeft className="h-5 w-5" /></button>
          <div><h1 className="text-2xl font-black text-slate-900">{t('my_store')}</h1><p className="text-lg font-bold text-slate-600">{t('my_store_subtitle')}</p></div>
        </header>

        <section className="order-2 overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="relative h-44 bg-gradient-to-br from-blue-800 via-blue-700 to-cyan-600 sm:h-56">
            {imageUrl && !imageFailed ? <img src={imageUrl} alt={storeName} className="absolute inset-0 h-full w-full object-cover" onError={() => setImageFailed(true)} /> : (
              <div className="absolute inset-0 flex items-center justify-center bg-[radial-gradient(circle_at_20%_20%,rgba(255,255,255,0.18),transparent_35%),linear-gradient(135deg,#1e3a8a,#0369a1)]">
                <span className="flex h-24 w-24 items-center justify-center rounded-3xl border border-white/30 bg-white/15 text-3xl font-black text-white shadow-xl backdrop-blur-sm">{initials || <Store className="h-10 w-10" />}</span>
              </div>
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-slate-950/75 via-slate-900/10 to-transparent" />
            <div className="absolute bottom-4 left-4 right-4 flex items-end justify-between gap-3 text-white sm:bottom-5 sm:left-6 sm:right-6">
              <div className="min-w-0">
                <p className="truncate text-xl font-black sm:text-2xl">{loading ? '...' : storeName}</p>
                <div className="mt-1 flex items-center gap-1.5 text-sm font-bold text-white/90"><Building2 className="h-4 w-4 shrink-0" /><span className="truncate">{profile?.business_type || t('store_business_activity')}</span></div>
              </div>
              <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-extrabold ring-1 ${profile?.status === 'approved' ? 'bg-emerald-100 text-emerald-900 ring-emerald-200' : profile?.status === 'rejected' ? 'bg-rose-100 text-rose-900 ring-rose-200' : 'bg-white/90 text-slate-800 ring-white/60'}`}>
                {profile?.status === 'approved' ? <BadgeCheck className="h-4 w-4" /> : <span className="h-2 w-2 rounded-full bg-amber-500" />}{statusLabel}
              </span>
            </div>
            {profile?.store_image_url && <span className="absolute right-4 top-4 flex h-9 w-9 items-center justify-center rounded-full bg-black/35 text-white backdrop-blur-sm"><Camera className="h-4 w-4" /></span>}
          </div>

        </section>

        {profile?.id && <section className="order-3 mt-4 flex flex-col gap-4 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:flex-row sm:items-center sm:justify-between sm:p-5">
          <div className="flex items-center gap-3">
            <div className={`relative flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-2xl border bg-slate-50 ${businessLogoReviewStatus === 'rejected' ? 'border-rose-300 ring-2 ring-rose-100' : 'border-slate-200'}`}>
              {businessLogoUrl
                ? <img src={businessLogoUrl} alt={`شعار ${storeName}`} className="h-full w-full object-contain p-1" onError={() => setBusinessLogoUrl(null)} />
                : <Store className="h-7 w-7 text-slate-400" />}
              {businessLogoReviewStatus === 'rejected' && (
                <span className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 bg-rose-950/75 text-[9px] font-black text-white">
                  <BadgeX className="h-5 w-5" />
                  غير مقبول
                </span>
              )}
            </div>
            <div>
              <h2 className="font-black text-slate-900">شعار المحل في بطاقة الإحالة</h2>
              <p className="mt-1 text-xs font-semibold leading-5 text-slate-500">
                {businessLogoReviewStatus === 'pending'
                  ? 'الشعار قيد المراجعة ومخفي عن العملاء حتى موافقة الإدارة.'
                  : businessLogoReviewStatus === 'rejected'
                    ? 'تم رفض الشعار؛ ارفع شعاراً جديداً لإرساله للمراجعة.'
                    : 'ارفع صورة أو PDF؛ عند اختيار PDF سيُستخدم محتوى الصفحة الأولى كشعار.'}
              </p>
            </div>
          </div>
          <input
            ref={logoInputRef}
            type="file"
            accept="image/*,application/pdf,.pdf"
            onChange={(event) => void handleStoreLogoUpload(event)}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => logoInputRef.current?.click()}
            disabled={uploadingLogo}
            className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-sky-700 px-4 py-2.5 text-sm font-black text-white transition hover:bg-sky-800 disabled:cursor-wait disabled:opacity-60"
          >
            <Upload className="h-4 w-4" />
            {uploadingLogo ? 'جارٍ رفع الشعار...' : businessLogoUrl ? 'تغيير الشعار' : 'رفع شعار المحل'}
          </button>
        </section>}

        {profile?.id && <section className="order-6 mt-5 overflow-hidden rounded-3xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="border-b border-slate-100 px-4 py-4 sm:px-5">
            <div className="flex items-center gap-2.5">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500 text-white"><QrCode className="h-5 w-5" /></span>
              <div>
                <h2 className="text-lg font-black text-slate-900">باركود استبدال العرض</h2>
                <p className="text-sm font-bold text-slate-500">اعرضه للعميل لتأكيد استلام العرض واستبدال نقاطه</p>
              </div>
            </div>
          </div>
          <div className="flex flex-col items-center gap-4 p-4 sm:flex-row sm:justify-between sm:p-5">
            <div className="max-w-sm text-center sm:text-right">
              <p className="text-sm font-bold leading-6 text-slate-600">يستخدم هذا الرمز فقط لتأكيد استبدال عرض المحل. باركود الإحالة موجود في زر نقاط المحل أعلى الصفحة.</p>
              <div className="mt-3 inline-flex items-center gap-2 rounded-full bg-amber-50 px-3 py-1.5 text-xs font-black text-amber-900"><Tags className="h-4 w-4" /> استبدال نقاط العميل</div>
              <button type="button" onClick={() => void downloadStoreQr(storeRedemptionQr)} disabled={!storeRedemptionQr || downloadingStoreQr} className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-amber-500 px-4 py-3 text-sm font-black text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto">
                <Download className="h-4 w-4" /> {downloadingStoreQr ? t('store_qr_preparing') : 'تحميل باركود الاستبدال'}
              </button>
            </div>
            <div className="mx-auto flex h-52 w-52 shrink-0 items-center justify-center rounded-2xl border border-amber-100 bg-white p-3 shadow-sm">
              {storeRedemptionQr ? <img src={storeRedemptionQr} alt={`${storeName} - باركود الاستبدال`} className="h-full w-full object-contain" /> : <span className="text-xs font-bold text-slate-500">{t('store_qr_generating')}</span>}
            </div>
          </div>
        </section>}

        {packageInfo?.planType && <section className="order-3 mt-5">
          <div className="mb-3 flex items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-teal-500 to-emerald-600 text-white shadow-sm"><Megaphone className="h-4 w-4" /></span>
            <div><h2 className="text-lg font-black text-slate-900">{t('store_package_ads')}</h2><p className="text-sm font-bold text-slate-600">{t('store_package_summary')}</p></div>
          </div>
          <div className="rounded-2xl border border-[#289c8e]/20 bg-[#289c8e]/10 p-3 shadow-sm sm:p-4">
            <div className="mb-3 flex items-center justify-between gap-2 border-b border-[#289c8e]/15 pb-3">
              <div className="flex min-w-0 items-center gap-2">
                <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${packageInfo.planType === 'GOLD' ? 'bg-gradient-to-br from-yellow-400 to-amber-400' : packageInfo.planType === 'SILVER' ? 'bg-gradient-to-br from-slate-200 to-emerald-200' : 'bg-gradient-to-br from-blue-400 to-blue-300'}`}>
                  {packageInfo.planType === 'GOLD' ? <Crown className="h-4 w-4 text-white" /> : packageInfo.planType === 'SILVER' ? <Award className="h-4 w-4 text-white" /> : <Gift className="h-4 w-4 text-white" />}
                </span>
                <span className="truncate font-bold text-gray-800">{packageInfo.planType === 'GOLD' ? t('gold_vip') : packageInfo.planType === 'SILVER' ? t('silver') : t('free')}</span>
              </div>
              {packageInfo.expiresAt && <span className="max-w-[55%] shrink-0 text-left text-xs font-bold leading-tight text-gray-800 sm:max-w-none sm:text-right sm:text-sm">{t('expires_at')} {new Date(packageInfo.expiresAt).toLocaleDateString(language === 'ar' ? 'ar-EG' : language === 'fr' ? 'fr-FR' : language === 'hi' ? 'hi-IN' : 'en-US', { year: 'numeric', month: 'short', day: 'numeric' })}</span>}
            </div>
            {packageInfo.monthlyQuotaRenewsAt && <p className="mb-3 text-xs font-semibold text-slate-700">{t('monthly_ads_quota_renews')} {new Date(packageInfo.monthlyQuotaRenewsAt).toLocaleDateString(language === 'ar' ? 'ar-EG' : language === 'fr' ? 'fr-FR' : language === 'hi' ? 'hi-IN' : 'en-US', { year: 'numeric', month: 'short', day: 'numeric' })}</p>}
            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-xl bg-white/75 p-2.5 text-center shadow-sm"><div className="text-2xl font-black tabular-nums text-[#208b7e] sm:text-3xl">{packageInfo.remainingAds}</div><div className="text-xs font-bold leading-tight text-slate-700">{t('remaining_ads')}</div></div>
              <div className="rounded-xl bg-white/75 p-2.5 text-center shadow-sm"><div className="text-2xl font-black tabular-nums text-green-700 sm:text-3xl">{packageInfo.daysRemaining}</div><div className="text-xs font-bold leading-tight text-slate-700">{t('days_remaining')}</div></div>
              <div className="rounded-xl bg-white/75 p-2.5 text-center shadow-sm"><div className="text-2xl font-black tabular-nums text-violet-700 sm:text-3xl">{packageInfo.publishAdsCount}</div><div className="text-xs font-bold leading-tight text-slate-700">{t('store_total_ads')}</div></div>
            </div>
          </div>
        </section>}

        <button type="button" onClick={() => navigate('/my-store/redemptions')} aria-label={t('store_redemptions_aria')} className="order-4 mt-5 block w-full overflow-hidden rounded-2xl bg-white text-right shadow-sm ring-1 ring-slate-200 transition hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600">
          <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-4 sm:px-5">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700"><CheckCircle2 className="h-5 w-5" /></span>
              <div className="min-w-0"><h2 className="text-lg font-black text-slate-900">{t('store_redemptions')}</h2><p className="text-sm font-bold text-slate-600">{t('store_redemptions_subtitle')}</p></div>
            </div>
            <span className="rounded-full bg-emerald-50 px-3 py-1 text-sm font-black tabular-nums text-emerald-800">{redemptionCount}</span>
          </div>
          {redemptions.length ? (
            <div className="divide-y divide-slate-100">
              {redemptions.map((redemption) => (
                <div key={redemption.id} className="flex min-w-0 items-center justify-between gap-3 px-4 py-3 sm:px-5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-bold text-slate-900">{redemption.product_name}</p>
                    <p className="mt-1 flex items-center gap-1 text-xs font-bold text-slate-600"><Clock3 className="h-4 w-4 shrink-0" />{new Date(redemption.redeemed_at).toLocaleDateString(language === 'ar' ? 'ar-EG' : language === 'fr' ? 'fr-FR' : language === 'hi' ? 'hi-IN' : 'en-US')}</p>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs font-black text-amber-900"><Coins className="h-4 w-4 text-amber-600" />{new Intl.NumberFormat('en-US').format(redemption.coins_used)}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="px-4 py-5 text-center text-sm font-bold text-slate-600">{t('store_no_redemptions')}</p>
          )}
        </button>

        <section className="order-5 mt-6">
          <div className="mb-3 flex items-end justify-between"><div><h2 className="text-2xl font-black text-slate-900">{t('store_quick_actions')}</h2><p className="mt-0.5 text-lg font-bold text-slate-600">{t('store_quick_actions_subtitle')}</p></div></div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {actionItems.map(({ titleKey, descriptionKey, to, Icon, iconClass, arrowClass }) => (
              <button key={to} type="button" onClick={() => navigate(to)} className="group flex min-h-28 w-full items-center gap-3 rounded-2xl bg-white p-4 text-right shadow-sm ring-1 ring-slate-200 transition hover:-translate-y-0.5 hover:shadow-md sm:items-start sm:flex-col sm:justify-between sm:gap-4">
                <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${iconClass}`}><Icon className="h-5 w-5" /></span>
                <span className="min-w-0 flex-1 sm:w-full"><span className="block break-words text-lg font-black leading-6 text-slate-900">{t(titleKey)}</span><span className="mt-1 block break-words text-sm font-bold leading-relaxed text-slate-600">{t(descriptionKey)}</span></span>
                <ArrowUpRight className={`h-5 w-5 shrink-0 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 ${arrowClass}`} />
              </button>
            ))}
          </div>
        </section>
      </main>
    </PageContainer>
  );
};

export const StoreRedemptionsPage: React.FC = () => {
  const navigate = useNavigate();
  const { language, t } = useLanguage();
  const [redemptions, setRedemptions] = useState<StoreRedemption[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const pageSize = 20;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  useEffect(() => {
    let active = true;
    const loadPage = async () => {
      setLoading(true);
      setLoadError('');
      try {
        const { data } = await axiosInstance.get('/api/business/reward-redemptions', {
          params: { page, pageSize },
        });
        if (!active) return;
        setRedemptions(data?.redemptions || []);
        setTotalCount(Number(data?.total_count) || 0);
      } catch (error: any) {
        if (active) setLoadError(error?.response?.data?.error || t('store_redemptions_load_error'));
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadPage();
    return () => { active = false; };
  }, [page]);

  const locale = language === 'ar' ? 'ar-EG' : language === 'fr' ? 'fr-FR' : language === 'hi' ? 'hi-IN' : 'en-US';

  return (
    <PageContainer>
      <AppNavbar />
      <main className="mx-auto w-full max-w-3xl px-3 pb-8 pt-2 sm:px-5">
        <header className="mb-4 flex items-center gap-3">
          <button type="button" onClick={() => navigate('/my-store')} className="rounded-full bg-white p-2 text-slate-700 shadow-sm ring-1 ring-slate-200" aria-label={t('my_store')}><ArrowLeft className="h-5 w-5" /></button>
          <div><h1 className="text-2xl font-black text-slate-900">{t('store_redemptions_page')}</h1><p className="text-lg font-bold text-slate-600">{t('store_redemptions_all')}</p></div>
        </header>

        <section className="overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-4 sm:px-5">
            <h2 className="text-sm font-black text-slate-900">{t('store_operations')}</h2>
            {!loading && <span className="rounded-full bg-emerald-50 px-3 py-1 text-sm font-black tabular-nums text-emerald-800">{totalCount}</span>}
          </div>
          {loading ? (
            <p className="p-6 text-center text-xs font-bold text-slate-600">{t('store_loading_redemptions')}</p>
          ) : loadError ? (
            <p role="alert" className="p-6 text-center text-xs font-bold text-rose-700">{loadError || t('store_redemptions_load_error')}</p>
          ) : redemptions.length === 0 ? (
            <p className="p-6 text-center text-xs font-bold text-slate-600">{t('store_no_redemptions_page')}</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {redemptions.map((item) => (
                <article key={item.id} className="flex min-w-0 items-center justify-between gap-3 px-4 py-4 sm:px-5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-black text-slate-900">{item.product_name}</p>
                    <p className="mt-1 truncate text-xs font-bold text-slate-700">{item.business_name}</p>
                    <p className="mt-1 flex items-center gap-1 text-[10px] font-bold text-slate-600"><Clock3 className="h-4 w-4 shrink-0" />{new Date(item.redeemed_at).toLocaleString(locale)}</p>
                  </div>
                  <div className="shrink-0 text-left">
                    <span className="inline-flex items-center gap-1 rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs font-black text-amber-900"><Coins className="h-4 w-4 text-amber-600" />{new Intl.NumberFormat('en-US').format(item.coins_used)}</span>
                    <p className="mt-1 text-left text-[10px] font-bold text-emerald-700">{t('store_redeemed')}</p>
                  </div>
                </article>
              ))}
            </div>
          )}
          {!loading && totalCount > pageSize && <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 sm:px-5">
            <button type="button" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={page <= 1} className="inline-flex items-center gap-1 rounded-lg px-3 py-2 text-base font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40"><ChevronRight className="h-4 w-4" />{t('store_previous')}</button>
            <span className="text-base font-bold text-slate-700">{t('store_page_of', { page: String(page), pages: String(totalPages) })}</span>
            <button type="button" onClick={() => setPage((current) => Math.min(totalPages, current + 1))} disabled={page >= totalPages} className="inline-flex items-center gap-1 rounded-lg px-3 py-2 text-base font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40">{t('store_next')}<ChevronLeft className="h-4 w-4" /></button>
          </div>}
        </section>
      </main>
    </PageContainer>
  );
};

export default MyStore;