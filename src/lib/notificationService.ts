import { supabase } from './supabase';

const isMetadataRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const normalizeNotificationMetadata = (metadata: unknown): Record<string, unknown> | null => {
  let parsedMetadata = metadata;

  if (typeof parsedMetadata === 'string') {
    try {
      parsedMetadata = JSON.parse(parsedMetadata);
    } catch (error) {
      console.warn('Invalid JSON in notification metadata', error);
      return null;
    }
  }

  return isMetadataRecord(parsedMetadata) ? parsedMetadata : null;
};

export interface NotificationPayload {
  title: string;
  body: string;
  user_id?: string;
  email: string;
  finder_phone?: string;
  imei?: string;
  notification_type?: string;
  is_read?: boolean;
  created_at?: string;
}

export const getUserNotifications = async (
  userId: string,
  email: string,
  unreadOnly = false
) => {
  const normalizedEmail = email.trim().toLowerCase();
  let userQuery = supabase
    .from('notifications')
    .select('*')
    .eq('user_id', userId)
    .or('is_deleted.is.null,is_deleted.neq.deleted');
  let legacyEmailQuery = supabase
    .from('notifications')
    .select('*')
    .is('user_id', null)
    .ilike('email', normalizedEmail)
    .or('is_deleted.is.null,is_deleted.neq.deleted');

  if (unreadOnly) {
    userQuery = userQuery.eq('is_read', false);
    legacyEmailQuery = legacyEmailQuery.eq('is_read', false);
  }

  const [userResult, legacyEmailResult] = await Promise.all([
    userQuery.order('created_at', { ascending: false }),
    legacyEmailQuery.order('created_at', { ascending: false })
  ]);

  if (userResult.error) throw userResult.error;
  if (legacyEmailResult.error) throw legacyEmailResult.error;

  return [...(userResult.data || []), ...(legacyEmailResult.data || [])]
    .map((notification) => ({
      ...notification,
      metadata: normalizeNotificationMetadata(notification.metadata)
    }))
    .sort(
    (left, right) => new Date(right.created_at).getTime() - new Date(left.created_at).getTime()
  );
};

/**
 * إنشاء إشعار جديد في جدول notifications
 * @param payload بيانات الإشعار
 * @returns Promise مع بيانات الإشعار أو خطأ
 */
export const createNotification = async (payload: NotificationPayload) => {
  try {
    // التأكد من وجود email
    if (!payload.email) {
      throw new Error('Email is required');
    }

    // تم إيقاف التحقق من IMEI هنا لأن العمود مشفر ولا يمكن مطابقته من الواجهة

    // إضافة رقم الايمي إلى العنوان إذا كان موجوداً
    let titleWithImei = payload.title;
    if (payload.imei) {
      titleWithImei = `${payload.title} (IMEI: ${payload.imei})`;
    }

    let resolvedUserId = payload.user_id || null;
    try {
      const normalizedEmail = payload.email.trim().toLowerCase();
      const { data: userRow, error: userError } = await supabase
        .from('users')
        .select('id')
        .ilike('email', normalizedEmail)
        .maybeSingle();

      if (!userError && userRow?.id) {
        resolvedUserId = userRow.id;
      }
    } catch (userLookupError) {
      console.error('Error looking up user_id by email in createNotification:', userLookupError);
    }

    // إنشاء الإشعار
    const result = await supabase
      .from('notifications')
      .insert({
        ...payload,
        email: payload.email.trim().toLowerCase(),
        user_id: resolvedUserId,
        title: titleWithImei,
        is_read: payload.is_read || false,
        created_at: payload.created_at || new Date().toISOString()
      })
      .select()
      .single();

    if (result.error) {
      console.debug('Error creating notification:', result.error);
      throw result.error;
    }

    return result.data;
  } catch (error) {
    console.debug('Error in createNotification:', error);
    throw error;
  }
};

/**
 * جلب عدد الإشعارات غير المقروءة للمستخدم
 * @param userId معرف المستخدم
 * @param email البريد الإلكتروني للمستخدم لدعم السجلات القديمة
 * @returns Promise مع عدد الإشعارات غير المقروءة
 */
export const getUnreadNotificationCount = async (userId: string, email: string) => {
  try {
    const normalizedEmail = email.trim().toLowerCase();
    const [userResult, legacyEmailResult] = await Promise.all([
      supabase
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('is_read', false)
        .or('is_deleted.is.null,is_deleted.neq.deleted'),
      supabase
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .is('user_id', null)
        .ilike('email', normalizedEmail)
        .eq('is_read', false)
        .or('is_deleted.is.null,is_deleted.neq.deleted')
    ]);

    if (userResult.error) throw userResult.error;
    if (legacyEmailResult.error) throw legacyEmailResult.error;

    return (userResult.count || 0) + (legacyEmailResult.count || 0);
  } catch (error) {
    console.error('Error in getUnreadNotificationCount:', error);
    throw error;
  }
};

/**
 * جلب جميع الإشعارات غير المقروءة للمستخدم
 * @param email البريد الإلكتروني للمستخدم
 * @returns Promise مع قائمة الإشعارات غير المقروءة
 */
export const getUnreadNotifications = async (email: string) => {
  try {
    console.log('Getting unread notifications for email:', email);
    const normalizedEmail = email.trim().toLowerCase();
    const { data, error } = await supabase
      .from('notifications')
      .select('*')
      .ilike('email', normalizedEmail)
      .eq('is_read', false)
      .or('is_deleted.is.null,is_deleted.neq.deleted')
      .order('created_at', { ascending: false });

    console.log('Unread notifications result:', data);

    if (error) {
      console.error('Error getting unread notifications:', error);
      throw error;
    }

    return data || [];
  } catch (error) {
    console.error('Error in getUnreadNotifications:', error);
    throw error;
  }
};

/**
 * تحديث حالة الإشعار إلى مقروء
 * @param notificationId معرف الإشعار
 * @returns Promise مع بيانات الإشعار أو خطأ
 */
export const markNotificationAsRead = async (notificationId: string) => {
  try {
    // تحديث جميع الإشعارات غير المقروءة لهذا البريد الإلكتروني
    const { data, error } = await supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('email', notificationId) // الآن notificationId هو البريد الإلكتروني
      .eq('is_read', false)
      .select('*');

    if (error) {
      console.error('Error marking notifications as read:', error);
      throw error;
    }

    if (!data || data.length === 0) {
      throw new Error('لم يتم العثور على إشعارات غير مقروءة لهذا البريد الإلكتروني');
    }

    return data;
  } catch (error) {
    console.error('Error في markNotificationAsRead:', error);
    throw error;
  }
};

/**
 * تحديث جميع الإشعارات إلى مقروءة
 * @param userId معرف المستخدم
 * @param email البريد الإلكتروني للمستخدم لدعم السجلات القديمة
 * @returns Promise مع عدد الإشعارات التي تم تحديثها
 */
export const markAllNotificationsAsRead = async (userId: string, email: string) => {
  try {
    const normalizedEmail = email.trim().toLowerCase();
    const [userResult, legacyEmailResult] = await Promise.all([
      supabase
        .from('notifications')
        .update({ is_read: true })
        .eq('user_id', userId)
        .eq('is_read', false)
        .select(),
      supabase
        .from('notifications')
        .update({ is_read: true })
        .is('user_id', null)
        .ilike('email', normalizedEmail)
        .eq('is_read', false)
        .select()
    ]);

    if (userResult.error) throw userResult.error;
    if (legacyEmailResult.error) throw legacyEmailResult.error;

    return [...(userResult.data || []), ...(legacyEmailResult.data || [])];
  } catch (error) {
    console.error('Error in markAllNotificationsAsRead:', error);
    throw error;
  }
};
