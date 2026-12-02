const QUICK_REPORT_DURATION_MS = 48 * 60 * 60 * 1000;
const QUICK_REPORT_COOLDOWN_MS = 90 * 24 * 60 * 60 * 1000;

const getQuickReportExpiry = (report) => {
  const explicitExpiry = Date.parse(report.expiry || '');
  if (Number.isFinite(explicitExpiry)) return explicitExpiry;

  const reportDate = Date.parse(report.report_date || report.created_at || '');
  return Number.isFinite(reportDate) ? reportDate + QUICK_REPORT_DURATION_MS : null;
};

const getQuickReportCreatedAt = (report) => {
  const explicitExpiry = Date.parse(report.expiry || '');
  if (Number.isFinite(explicitExpiry)) return explicitExpiry - QUICK_REPORT_DURATION_MS;

  const reportDate = Date.parse(report.report_date || report.created_at || '');
  return Number.isFinite(reportDate) ? reportDate : null;
};

export const isReportCurrentlyActive = (report, now = Date.now()) => {
  if (report?.status !== 'active') return false;
  if (report.report_mode !== 'quick') return true;

  const expiresAt = getQuickReportExpiry(report);

  return expiresAt !== null && expiresAt > now;
};

export const getExpiredQuickReportIds = (reports, now = Date.now()) => (
  (reports || [])
    .filter((report) => {
      if (report?.status !== 'active' || report.report_mode !== 'quick') return false;
      const expiresAt = getQuickReportExpiry(report);
      return expiresAt !== null && expiresAt <= now;
    })
    .map((report) => report.id)
    .filter((id) => id !== null && typeof id !== 'undefined')
);

export const isQuickReportCooldownComplete = (report, now = Date.now()) => {
  const createdAt = getQuickReportCreatedAt(report);
  return createdAt !== null && now >= createdAt + QUICK_REPORT_COOLDOWN_MS;
};