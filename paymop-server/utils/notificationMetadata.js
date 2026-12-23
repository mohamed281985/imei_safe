export function parseNotificationMetadata(metadata, notificationId) {
  let parsedMetadata = metadata;

  if (typeof parsedMetadata === 'string') {
    try {
      parsedMetadata = JSON.parse(parsedMetadata);
    } catch (error) {
      throw new Error(`Invalid metadata for notification ${notificationId}: ${error.message}`, { cause: error });
    }
  }

  return parsedMetadata && typeof parsedMetadata === 'object' && !Array.isArray(parsedMetadata)
    ? parsedMetadata
    : {};
}

export async function fetchCampaignNotificationState(supabase, campaignId) {
  const userIds = new Set();
  let hasExisting = false;

  for (let offset = 0; ; offset += 1000) {
    const { data: notifications, error } = await supabase
      .from('notifications')
      .select('id, user_id, metadata')
      .eq('type', 'admin_campaign')
      .range(offset, offset + 999);

    if (error) throw error;
    for (const notification of notifications || []) {
      const metadata = parseNotificationMetadata(notification.metadata, notification.id);
      if (metadata.campaign_id === String(campaignId)) {
        hasExisting = true;
        if (typeof notification.user_id === 'string') {
          userIds.add(notification.user_id);
        }
      }
    }

    if ((notifications || []).length < 1000) break;
  }

  return { userIds, hasExisting };
}
