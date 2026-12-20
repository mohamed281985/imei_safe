import React, { createContext, useState, useContext, useEffect, useCallback, useRef } from 'react';
import { useToast } from '@/hooks/use-toast';
import { useTranslation } from 'react-i18next';
import { supabase } from '../lib/supabase';
import { getUnreadNotificationCount } from '../lib/notificationService';
import { clearSavedSafeAppResumePath } from '../lib/appResume';
import { App } from '@capacitor/app'; // استيراد App من Capacitor
import { useLanguage } from './LanguageContext';
import axiosInstance from '@/services/axiosInterceptor';

export interface RejectedAccountProfile {
  id: string;
  status: 'rejected';
  email: string;
  full_name: string;
  phone: string;
  country_code: string;
  id_last6: string;
  rejection_reason: string;
}

const fetchRejectedAccountProfile = async (): Promise<RejectedAccountProfile | null> => {
  const { data } = await axiosInstance.get('/api/rejected-account-profile');
  return data?.profile?.status === 'rejected' ? data.profile as RejectedAccountProfile : null;
};

interface User {
  id: string;
  email: string;
  username: string;
  phoneNumber?: string;
  isAdmin?: boolean;
  role?: string;
}

interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  isAdmin: boolean;
  isLoading: boolean;
  needsProfileCompletion: boolean;
  rejectedAccountProfile: RejectedAccountProfile | null;
  unreadNotificationsCount: number;
  isFirstLogin: boolean; // ⭐ حالة جديدة لتتبع أول تسجيل دخول
  clearFirstLogin: () => void; // ⭐ دالة لإعادة تعيين الحالة
  login: (email: string, password: string, remember?: boolean) => Promise<{ success: boolean; needsProfileCompletion?: boolean; error?: string; }>;
  loginWithGoogle: () => Promise<boolean>;
  logout: (sessionExpired?: boolean) => void;
  signup: (email: string, password: string, username: string, phoneNumber: string, idLast6: string) => Promise<'success' | 'email_exists' | 'error'>;
  error: string | null;
  completeProfile: () => void; // دالة لتحديث حالة اكتمال الملف يدويًا
  loginWithBiometricToken?: (biometricToken: string) => Promise<boolean>; // إضافة الدالة هنا
  refreshNotifications: () => Promise<void>; // دالة لتحديث عدد الإشعارات
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);
const SESSION_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const isBusinessRole = (role?: string | null) => String(role || '').toLowerCase().includes('business');

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [needsProfileCompletion, setNeedsProfileCompletion] = useState<boolean>(false);
  const [rejectedAccountProfile, setRejectedAccountProfile] = useState<RejectedAccountProfile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState<number>(0);
  const [isFirstLogin, setIsFirstLogin] = useState<boolean>(false); // ⭐ تعريف الحالة
  const { toast } = useToast();
  const [lastActivity, setLastActivity] = useState<number>(Date.now());
  const lastActivityRef = useRef(lastActivity);
  const { t } = useTranslation();
  const { language } = useLanguage();

  // دالة لتحديث عدد الإشعارات غير المقروؤة
  const refreshNotifications = useCallback(async () => {
    if (user) {
      try {
        const count = await getUnreadNotificationCount(user.id, user.email);
        setUnreadNotificationsCount(count);
      } catch (error) {
        console.error('Error refreshing notifications:', error);
      }
    }
  }, [user]);

  const syncUserLanguage = async (userId: string) => {
    try {
      const selectedLanguage = (localStorage.getItem('language') || language).toUpperCase();
      const { error: languageUpdateError } = await supabase
        .from('users')
        .update({ language: selectedLanguage })
        .eq('id', userId);
      if (languageUpdateError) {
        console.warn('Auth: failed to update user language', languageUpdateError);
      }
    } catch (error) {
      console.warn('Auth: could not sync user language', error);
    }
  };
  
  const completeProfile = () => {
    setNeedsProfileCompletion(false);
    setRejectedAccountProfile(null);
  };
  
  // ⭐ دالة لإعادة تعيين حالة أول تسجيل دخول بعد استخدامها
  const clearFirstLogin = () => {
    setIsFirstLogin(false);
  };

  // تم تعريف دالة الخروج هنا وتغليفها بـ useCallback
  // لحل مشكلة "used before its declaration" في الـ useEffects.
  const logout = useCallback(async (sessionExpired = false) => {
    // الخطوة 1: تسجيل علامة في التخزين المحلي للإشارة إلى أن الخروج تم بشكل يدوي.
    // هذا يمنع checkAuth من تسجيل الدخول تلقائيًا عند إعادة تشغيل التطبيق.
    localStorage.setItem('manual_logout', 'true');
    if (sessionExpired) {
      localStorage.setItem('session_expired_redirect', 'true');
    } else {
      localStorage.removeItem('session_expired_redirect');
    }

    // الخطوة 2: مسح حالة المستخدم محليًا "لقفل" واجهة التطبيق.
    setUser(null);
    setNeedsProfileCompletion(false);
    setRejectedAccountProfile(null);
    setUnreadNotificationsCount(0);
    setIsFirstLogin(false); // ⭐ إعادة تعيين الحالة عند الخروج
    const timestamp = Date.now();
    lastActivityRef.current = timestamp;
    setLastActivity(timestamp);
    localStorage.removeItem('last_activity_timestamp');
    localStorage.removeItem('background_timestamp');
    clearSavedSafeAppResumePath();

    // ملاحظة: لا نستدعي supabase.auth.signOut() للحفاظ على صلاحية refresh_token.
    // هذا هو ما يسمح للمستخدم بتسجيل الدخول مرة أخرى بالبصمة.
  }, []); // الاعتماديات فارغة لأن دوال الحالة (setters) مستقرة

  // Function to update last activity time
  const updateLastActivity = () => {
    const timestamp = Date.now();
    lastActivityRef.current = timestamp;
    setLastActivity(timestamp);
    const storedTimestamp = Number(localStorage.getItem('last_activity_timestamp'));
    if (!storedTimestamp || timestamp - storedTimestamp >= 10000) {
      localStorage.setItem('last_activity_timestamp', timestamp.toString());
    }
  };
  
  // Add event listeners for user activity
  useEffect(() => {
    const activityEvents = ['mousedown', 'keydown', 'scroll', 'touchstart', 'mousemove', 'click', 'keypress'];
    
    const handleActivity = () => {
      updateLastActivity();
    };

    const handlePageHide = () => {
      localStorage.setItem('last_activity_timestamp', lastActivityRef.current.toString());
    };
    
    activityEvents.forEach(event => {
      window.addEventListener(event, handleActivity);
    });
    window.addEventListener('pagehide', handlePageHide);
    
    return () => {
      activityEvents.forEach(event => {
        window.removeEventListener(event, handleActivity);
      });
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, []);
  
  // Check for inactivity and logout
  useEffect(() => {
    const checkInactivity = () => {
      const now = Date.now();
      const timeElapsed = now - lastActivity;
      if (timeElapsed > SESSION_IDLE_TIMEOUT_MS && user) {
        logout(true);
        toast({
          title: t('session_expired'),
          description: t('logged_out_inactivity'),
        });
      }
    };
    
    const interval = setInterval(checkInactivity, 1000); // Check every second
    
    return () => clearInterval(interval);
  }, [lastActivity, user, t, toast, logout]);

  // التعامل مع تسجيل الخروج عند عدم النشاط في الخلفية
  useEffect(() => {
    // هذه الدالة ستعمل فقط على الأجهزة المحمولة حيث يتوفر Capacitor
    if (!(window as any).Capacitor || !(window as any).Capacitor.isNativePlatform()) {
      return;
    }

    const handleAppStateChange = async (state: { isActive: boolean }) => {
      if (!state.isActive) {
        // التطبيق ينتقل إلى الخلفية
        // نخزن الوقت الحالي إذا كان المستخدم مسجلاً دخوله
        if (user) {
          localStorage.setItem('background_timestamp', lastActivityRef.current.toString());
        }
      } else {
        // التطبيق يعود إلى الواجهة
        const backgroundTimestamp = localStorage.getItem('background_timestamp');
        if (backgroundTimestamp) {
          const timeInBackground = Date.now() - parseInt(backgroundTimestamp, 10);
          if (timeInBackground > SESSION_IDLE_TIMEOUT_MS) {
            logout(true);
            toast({ title: t('session_expired'), description: t('logged_out_inactivity') });
          }
          // إزالة المؤقت دائماً بعد التحقق
          localStorage.removeItem('background_timestamp');
        }
      }
    };

    const listenerPromise = App.addListener('appStateChange', handleAppStateChange);
    
    return () => {
      // ننتظر حل الـ Promise ثم نستدعي .remove() على المقبض الفعلي
      listenerPromise.then(listener => listener.remove());
    };
  }, [user, logout, t, toast]);
  
  useEffect(() => {
    // التحقق من المصادقة والتعامل مع الجلسة
    const checkAuth = async () => {
      try {
        // التحقق مما إذا كان المستخدم قد سجل الخروج يدويًا
        const manualLogout = localStorage.getItem('manual_logout');
        if (manualLogout === 'true') {
          // لا تقم بتسجيل الدخول تلقائيًا، مما يجبر المستخدم على رؤية شاشة تسجيل الدخول.
          // هذا يعطي إحساسًا بانتهاء الجلسة مع الحفاظ على صلاحية التوكن للبصمة.
          setIsLoading(false);
          return;
        }

        const lastActivityTimestamp = Number(localStorage.getItem('last_activity_timestamp'));
        const backgroundTimestamp = Number(localStorage.getItem('background_timestamp'));
        const persistedLastActivity = Math.max(lastActivityTimestamp || 0, backgroundTimestamp || 0);
        if (persistedLastActivity > 0 && Date.now() - persistedLastActivity > SESSION_IDLE_TIMEOUT_MS) {
          localStorage.setItem('manual_logout', 'true');
          localStorage.setItem('session_expired_redirect', 'true');
          localStorage.removeItem('last_activity_timestamp');
          localStorage.removeItem('background_timestamp');
          clearSavedSafeAppResumePath();
          setIsLoading(false);
          return;
        }

        // تم حذف أي منطق متعلق بـ localStorage
        const { data } = await supabase.auth.getSession();
        if (data.session) {
          const { user } = data.session;
          // تحقق من تفعيل البريد الإلكتروني
          if (user.email_confirmed_at || user.confirmed_at) {
            const userProfile = {
              id: user.id,
              email: user.email || '',
              username: user.user_metadata.full_name || user.user_metadata.username || '',
              phoneNumber: user.user_metadata.phoneNumber,
              isAdmin: user.user_metadata.isAdmin || false,
              role: user.user_metadata.role
            };

            let appUserStatus: string | null = null;
            let appUserRole = '';
            try {
              const { data: appUser, error: appUserErr } = await supabase
                .from('users')
                .select('id, status, role')
                .eq('id', user.id)
                .maybeSingle();
              if (appUserErr) console.warn('checkAuth: error checking app users table', appUserErr);
              appUserStatus = appUser?.status || null;
              appUserRole = appUser?.role || '';
            } catch (e) {
              console.warn('checkAuth: app user check error', e);
            }

            const effectiveRole = appUserRole || userProfile.role || '';
            const isBusinessAccount = isBusinessRole(effectiveRole);
            if (appUserStatus === 'pending' && !isBusinessAccount && !String(effectiveRole).toLowerCase().includes('admin')) {
              toast({
                title: 'الحساب قيد المراجعة',
                description: 'تم استلام بياناتك. عاود تسجيل الدخول لاحقًا بعد انتهاء المراجعة.',
                variant: 'destructive'
              });
              await logout();
              return;
            }

            const { data: businessProfile, error: businessError } = await supabase
              .from('businesses')
              .select('status, store_image_url, license_image_url')
              .eq('user_id', user.id)
              .maybeSingle();
            if (businessError) console.warn('checkAuth: failed to check business review status', businessError);
            if (isBusinessAccount && businessProfile?.status === 'pending'
              && businessProfile.store_image_url && businessProfile.license_image_url) {
              toast({
                title: 'النشاط التجاري قيد المراجعة',
                description: 'تم استلام بيانات النشاط. لن تتمكن من الدخول حتى اعتماد الطلب.',
                variant: 'destructive'
              });
              await logout();
              return;
            }
            setNeedsProfileCompletion(isBusinessAccount && businessProfile?.status !== 'approved');

            if (appUserStatus === 'rejected') {
              setRejectedAccountProfile({
                id: user.id,
                status: 'rejected',
                email: user.email || '',
                full_name: '',
                phone: '',
                country_code: '+20',
                id_last6: '',
                rejection_reason: ''
              });
            }
            setUser(userProfile);

            try {
              setRejectedAccountProfile(await fetchRejectedAccountProfile());
            } catch (error) {
              console.error('checkAuth: failed to load rejected account review', error);
              setRejectedAccountProfile(appUserStatus === 'rejected' ? {
                id: user.id,
                status: 'rejected',
                email: user.email || '',
                full_name: '',
                phone: '',
                country_code: '+20',
                id_last6: '',
                rejection_reason: ''
              } : null);
            }

            // تحديث عدد الإشعارات غير المقروؤة عند استعادة الجلسة
            refreshNotifications();

          } else {
            setUser(null);
            setNeedsProfileCompletion(false);
          }
        }
      } catch (err) {
        console.error('Auth check failed:', err);
      } finally {
        setIsLoading(false);
      }
    };
    checkAuth();
  }, []);
  
  // Login function with improved error handling
  
  // تعديل وظيفة login
  const login = async (email: string, password: string, remember: boolean = false): Promise<{ success: boolean; needsProfileCompletion?: boolean; error?: string; }> => {
    setError(null);
    console.log("Login attempt:", email);
    
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password
      });
      
      if (error) {
        console.error("Login error:", error.message);
        setError('login_error');
        return { success: false, error: error.message };
      }
      
      if (data.user) {
        const user = data.user;
        const { data: userProfileData, error: profileError } = await supabase
          .from('users')
          .select('status, role')
          .eq('id', user.id)
          .maybeSingle();
        if (profileError) console.warn('Login: failed to check user status', profileError);

        if (userProfileData?.status === 'blocked'
          || (userProfileData?.status === 'pending' && !isBusinessRole(userProfileData.role))) {
          await supabase.auth.signOut();
          return {
            success: false,
            error: userProfileData.status === 'blocked' ? 'user_blocked' : 'account_pending_review'
          };
        }

        const isBusinessAccount = isBusinessRole(userProfileData?.role || user.user_metadata.role);
        const { data: businessProfile, error: businessProfileError } = isBusinessAccount
          ? await supabase
            .from('businesses')
            .select('status, store_image_url, license_image_url')
            .eq('user_id', user.id)
            .maybeSingle()
          : { data: null, error: null };
        if (businessProfileError) console.warn('Login: failed to check business review status', businessProfileError);
        if (isBusinessAccount
          && businessProfile?.status === 'pending'
          && businessProfile.store_image_url && businessProfile.license_image_url) {
          await logout();
          return { success: false, error: 'business_pending_review' };
        }
        console.log("User found, login successful", user);
        void syncUserLanguage(user.id);
        const userProfile = {
          id: user.id,
          email: user.email || '',
          username: user.user_metadata.full_name || user.user_metadata.username || '',
          phoneNumber: user.user_metadata.phoneNumber,
          isAdmin: user.user_metadata.isAdmin || false,
          role: user.user_metadata.role
        };
        setUser(userProfile);
        if (userProfileData?.status === 'rejected') {
          setRejectedAccountProfile({
            id: user.id,
            status: 'rejected',
            email: user.email || email,
            full_name: '',
            phone: '',
            country_code: '+20',
            id_last6: '',
            rejection_reason: ''
          });
        }
        void fetchRejectedAccountProfile().then(setRejectedAccountProfile).catch((rejectedProfileError) => {
          console.error('Login: failed to load rejected account review', rejectedProfileError);
          setRejectedAccountProfile(userProfileData?.status === 'rejected' ? {
            id: user.id,
            status: 'rejected',
            email: user.email || email,
            full_name: '',
            phone: '',
            country_code: '+20',
            id_last6: '',
            rejection_reason: ''
          } : null);
        });
        updateLastActivity();
        localStorage.removeItem('background_timestamp');
        setIsFirstLogin(true); // ⭐ تعيين حالة أول تسجيل دخول

        localStorage.removeItem('manual_logout');
        localStorage.removeItem('session_expired_redirect');
        
        // تحديث عدد الإشعارات غير المقروؤة
        refreshNotifications();

        const needsBusinessReview = isBusinessAccount
          && businessProfile?.status !== 'approved';
        setNeedsProfileCompletion(needsBusinessReview);
        if (needsBusinessReview) return { success: true, needsProfileCompletion: true };
        
        // يتم إضافة تأخير بسيط لضمان أن كائن الجلسة من Supabase قد تم تحديثه بالكامل وأصبح متاحًا قبل محاولة قراءة refresh_token منه.
        setTimeout(async () => {
          // حفظ التوكن في SecureStorage بعد تسجيل الدخول العادي
          try {
            // يتم استخدام SecureStorage بدلاً من localStorage لأنه يوفر تخزيناً آمناً ومشفراً
            // على مستوى نظام التشغيل (Keychain في iOS و Keystore في Android)،
            // وهو أمر ضروري لحفظ رموز المصادقة الحساسة.
            if ((window as any).SecureStorage) {
              const { data: { session } } = await supabase.auth.getSession();
              const refreshToken = session?.refresh_token;
              if (refreshToken) {
                const ss = new (window as any).SecureStorage(
                  () => { console.log('SecureStorage: Instance created for SET.'); },
                  (error: any) => {
                    console.error('SecureStorage: Instance creation failed for SET:', error);
                  },
                  'my_app_storage'
                );
                ss.set(
                  () => {
                    console.log('SecureStorage: Refresh token set successfully.');
                    toast({ title: 'تمكين البصمة', description: 'تم تفعيل تسجيل الدخول بالبصمة بنجاح. يمكنك الآن استخدامه بعد إغلاق التطبيق.' });
                  },
                  (setError: any) => {
                    console.error('SecureStorage: Failed to set token.', setError);
                    toast({ title: 'خطأ في تفعيل البصمة', description: 'فشل حفظ بيانات الدخول بالبصمة. قد تحتاج إلى إعداد قفل شاشة على جهازك.', variant: 'destructive', duration: 7000 });
                  },
                  'biometricAuthToken',
                  refreshToken
                );
              }
            }
          } catch (e) {
            console.warn('An exception occurred while trying to use SecureStorage for biometric token:', e);
          }
        }, 500); // 500 مللي ثانية (نصف ثانية) تأخير
        
        // لا حاجة لتخزين المستخدم في localStorage لأن Supabase يدير الجلسة
        
        toast({
          title: 'تم تسجيل الدخول بنجاح',
          description: `مرحبا ${userProfile.username}`,
        });
        
        return { success: true, needsProfileCompletion: false };
      } else {
        console.log("Invalid credentials");
        setError('login_error');
        return { success: false, error: 'Invalid credentials' };
      }
    } catch (err) {
      console.error('Login error:', err);
      setError('unexpected_error');
      return { success: false, error: 'An unexpected error occurred.' };
    }
  };
  
  // تعديل وظيفة signup
  const signup = async (
    email: string,
    password: string,
    username: string,
    phoneNumber: string,
    idLast6: string
  ): Promise<'success' | 'email_exists' | 'error'> => {
    try {
      const { data, error: signUpError } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: {
            username: username, // This will be the full name
            phone: phoneNumber,
            id_last6: idLast6, // Save the last 6 digits of the ID
            role: 'free_user'
          },
          emailRedirectTo: `myapp://auth`
        }
      });

      if (signUpError) {
        // Supabase returns a specific message for existing users
        if (signUpError.message.includes('User already registered')) {
          setError('هذا البريد مسجل من قبل');
          return 'email_exists';
        }
        throw signUpError;
      }
if (data.user) {

  const response = await fetch(
    'https://imeisafe.me/api/register',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: data.user.id,
        email,
        full_name: username,
        phone: phoneNumber,
        id_last6: idLast6,
        role: 'free_user'
      })
    }
  );

 if (!response.ok) {
  throw new Error('Failed to create user profile');
}

const result = await response.json();
console.log('REGISTER RESULT:', result);

setError(null);
return 'success';
}

      setError('حدث خطأ أثناء إنشاء الحساب');
      return 'error';
    } catch (err: any) {
      console.error('Signup error:', err);
      setError(err.message || 'unexpected_error');
      return 'error';
    }
  };
  
  const loginWithGoogle = async (): Promise<boolean> => {
    setError(null);

    try {
      // In a real app, this would connect to Google OAuth
      // For this demo, we'll simulate a successful login
      toast({
        title: 'Google Login',
        description: 'This feature is not implemented in the demo',
        variant: 'destructive',
      });
      return false;
    } catch (err) {
      console.error('Google login error:', err);
      setError('unexpected_error');
      return false;
    }
  };

  // const resetPassword = async (email: string): Promise<boolean> => {
  //   setError(null);
  //   try {
  //     // إرسال رابط إعادة تعيين كلمة المرور مع توجيه المستخدم لصفحة reset-password بعد الضغط على الرابط
  //     const { error } = await supabase.auth.resetPasswordForEmail(email, {
  //       redirectTo: `${window.location.origin}/reset-password`
  //     });
  //     if (error) {
  //       setError(error.message);
  //       toast({
  //         title: t('error'),
  //         description: error.message,
  //         variant: 'destructive'
  //       });
  //       return false;
  //     }
  //     toast({
  //       title: t('password_reset'),
  //       description: t('password_reset_instructions_sent'),
  //     });
  //     return true;
  //   } catch (err: any) {
  //     setError('unexpected_error');
  //     toast({
  //       title: t('error'),
  //       description: err.message || t('unexpected_error'),
  //       variant: 'destructive'
  //     });
  //     return false;
  //   }
  // };
  
  // إصلاح وظيفة تسجيل الدخول بالبصمة
  const loginWithBiometricToken = async (biometricToken: string): Promise<boolean> => {
    console.log('Attempting biometric login with token...');
    setError(null);

    if (!biometricToken) {
      setError('biometric_token_invalid');
      toast({ title: 'خطأ', description: 'توكن البصمة غير موجود أو غير صالح', variant: 'destructive' });
      return false;
    }

    try {
      // 1. تحديث الجلسة باستخدام refresh_token المحفوظ
      const { data: sessionData, error: sessionError } = await supabase.auth.refreshSession({
        refresh_token: biometricToken,
      });

      if (sessionError) {
        console.error("Biometric login - setSession error:", sessionError);
        setError('biometric_login_failed'); // قد يكون التوكن منتهي الصلاحية
        // إذا فشل التحديث (مثلاً، التوكن غير صالح)، قم بحذفه لمنع المحاولات الفاشلة المتكررة
        try {
          if ((window as any).SecureStorage) {
            const ss = new (window as any).SecureStorage(() => {}, () => {}, 'my_app_storage');
            ss.remove(
              () => { console.log('SecureStorage: Removed invalid biometric token.'); },
              () => {},
              'biometricAuthToken'
            );
          }
        } catch (e) {
          console.warn('Could not remove invalid biometric token.', e);
        }
        toast({ title: 'خطأ', description: 'فشل تسجيل الدخول بالبصمة', variant: 'destructive' });
        return false;
      }

      // 2. [مهم] تحديث الـ refresh_token في SecureStorage للاستخدام المستقبلي
      // عند تحديث الجلسة، يصدر Supabase رمزًا جديدًا. يجب حفظه ليتمكن المستخدم من تسجيل الدخول بالبصمة مرة أخرى.
      const newRefreshToken = sessionData.session?.refresh_token;
      if (newRefreshToken && (window as any).SecureStorage) {
        try {
          const ss = new (window as any).SecureStorage(() => {}, () => {}, 'my_app_storage');
          ss.set(
            () => { console.log('SecureStorage: Refreshed biometric token updated successfully.'); },
            (setError: any) => { console.error('SecureStorage: Failed to update refreshed token.', setError); },
            'biometricAuthToken',
            newRefreshToken
          );
        } catch (e) {
          console.warn('Could not update the biometric token in SecureStorage after refresh.', e);
        }
      }

      // 3. جلب بيانات المستخدم من الجلسة النشطة الآن
      const user = sessionData.user;

      if (user) {
        const { data: appUser, error: appUserError } = await supabase
          .from('users')
          .select('status, role')
          .eq('id', user.id)
          .maybeSingle();
        if (appUserError) console.warn('Biometric login: failed to check account status', appUserError);
        const isBusinessAccount = isBusinessRole(appUser?.role || user.user_metadata.role);
        if (appUser?.status === 'pending' && !isBusinessAccount && !String(appUser?.role || '').toLowerCase().includes('admin')) {
          await logout();
          toast({ title: 'الحساب قيد المراجعة', description: 'لن تتمكن من استخدام التطبيق حتى انتهاء مراجعة بياناتك.' });
          return false;
        }

        const { data: businessProfile, error: businessProfileError } = await supabase
          .from('businesses')
          .select('status, store_image_url, license_image_url')
          .eq('user_id', user.id)
          .maybeSingle();
        if (businessProfileError) console.warn('Biometric login: failed to check business review status', businessProfileError);
        if (isBusinessAccount && businessProfile?.status === 'pending'
          && businessProfile.store_image_url && businessProfile.license_image_url) {
          await logout();
          toast({ title: 'النشاط التجاري قيد المراجعة', description: 'لن تتمكن من الدخول حتى اعتماد الطلب.' });
          return false;
        }
        console.log("Biometric login successful, user:", user);
        await syncUserLanguage(user.id);
        const userProfile = {
          id: user.id,
          email: user.email || '',
          username: user.user_metadata.full_name || user.user_metadata.username || '',
          phoneNumber: user.user_metadata.phoneNumber,
          isAdmin: user.user_metadata.isAdmin || false,
          role: user.user_metadata.role
        };
        setUser(userProfile);
        if (appUser?.status === 'rejected') {
          setRejectedAccountProfile({
            id: user.id,
            status: 'rejected',
            email: user.email || '',
            full_name: '',
            phone: '',
            country_code: '+20',
            id_last6: '',
            rejection_reason: ''
          });
        }
        try {
          setRejectedAccountProfile(await fetchRejectedAccountProfile());
        } catch (rejectedProfileError) {
          console.error('Biometric login: failed to load rejected account review', rejectedProfileError);
          setRejectedAccountProfile(appUser?.status === 'rejected' ? {
            id: user.id,
            status: 'rejected',
            email: user.email || '',
            full_name: '',
            phone: '',
            country_code: '+20',
            id_last6: '',
            rejection_reason: ''
          } : null);
        }
        updateLastActivity();
        setIsFirstLogin(true); // ⭐ تفعيل حالة أول تسجيل دخول
        // إزالة علامة تسجيل الخروج اليدوي عند تسجيل الدخول بنجاح
        localStorage.removeItem('manual_logout');
        localStorage.removeItem('session_expired_redirect');
        
        // تحديث عدد الإشعارات غير المقروؤة
        refreshNotifications();

        setNeedsProfileCompletion(isBusinessAccount && businessProfile?.status !== 'approved');

        toast({ title: 'تم تسجيل الدخول بنجاح', description: `مرحباً ${userProfile.username}` });
        return true;
      } else {
        setError('biometric_login_failed');
        toast({ title: 'خطأ', description: 'لم يتم العثور على المستخدم بعد التحقق من التوكن', variant: 'destructive' });
        return false;
      }
    } catch (err) {
      console.error('Biometric login error:', err);
      setError('unexpected_error');
      toast({ title: 'خطأ', description: 'حدث خطأ غير متوقع أثناء تسجيل الدخول بالبصمة', variant: 'destructive' });
      return false;
    }
  };
  
  const value = {
    user,
    isAuthenticated: !!user,
    isAdmin: user?.isAdmin || false,
    isLoading,
    isFirstLogin, // ⭐ تمرير الحالة
    clearFirstLogin, // ⭐ تمرير الدالة
    needsProfileCompletion,
    rejectedAccountProfile,
    unreadNotificationsCount,
    login,
    loginWithGoogle,
    logout,
    signup,
    error,
    completeProfile,
    loginWithBiometricToken, // إضافة الدالة هنا
    refreshNotifications
  };
  
  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
