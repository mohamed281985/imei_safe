const LAST_SAFE_APP_ROUTE_KEY = 'imei_safe_last_safe_route';

const SAFE_RESUMABLE_PATHS = new Set([
  '/dashboard',
  '/search',
  '/welcome-search',
  '/report',
  '/register-phone',
  '/original-phone-guide',
  '/phone-safety-tips',
  '/phone-found',
  '/ownership-transfer',
  '/transfer-history',
  '/create-advertisement',
  '/business-offers',
  '/my-store',
  '/my-store/redemptions',
  '/publish-ad',
  '/special-ad',
  '/offersgallery',
  '/myads',
  '/businesstransfer',
  '/BusinessTransferbuy',
  '/BusinessTransfersell',
  '/recovery-cards',
  '/phones-for-sale',
  '/seller-dashboard',
  '/add-phone',
  '/add-accessories',
  '/accessories-for-sale',
  '/favorites',
  '/profile-menu',
  '/notifications',
  '/rewards',
  '/daily-reward',
  '/rewards-categories',
  '/rewards-history',
  '/challenge-game',
  '/privacy-policy',
  '/terms-of-use',
]);

const isSafeResumablePath = (pathname: string): boolean =>
  SAFE_RESUMABLE_PATHS.has(pathname) ||
  /^\/(phone|phone-found|phone-card|product|reward-offer|rewards-shops|edit-phone|edit-accessory)\/[A-Za-z0-9_-]+$/.test(pathname);

export const getSafeAppResumePath = (pathname: string, search = ''): string | null => {
  if (!isSafeResumablePath(pathname)) return null;

  if (pathname === '/offersgallery') {
    const offerId = new URLSearchParams(search).get('id');
    return offerId && /^[A-Za-z0-9_-]{1,128}$/.test(offerId)
      ? `${pathname}?id=${encodeURIComponent(offerId)}`
      : pathname;
  }

  if (pathname === '/phone-found') {
    const imei = new URLSearchParams(search).get('imei');
    return imei && /^[A-Za-z0-9_-]{1,32}$/.test(imei)
      ? `${pathname}?imei=${encodeURIComponent(imei)}`
      : pathname;
  }

  return pathname;
};

export const saveSafeAppResumePath = (pathname: string, search = ''): void => {
  const safePath = getSafeAppResumePath(pathname, search);
  if (safePath) localStorage.setItem(LAST_SAFE_APP_ROUTE_KEY, safePath);
};

export const getSavedSafeAppResumePath = (): string | null => {
  const savedPath = localStorage.getItem(LAST_SAFE_APP_ROUTE_KEY);
  if (!savedPath) return null;

  const hasControlCharacters = Array.from(savedPath).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
  if (
    !savedPath.startsWith('/') ||
    savedPath.startsWith('//') ||
    savedPath.includes('\\') ||
    savedPath.includes('#') ||
    hasControlCharacters
  ) {
    console.warn('Discarding invalid saved app route');
    localStorage.removeItem(LAST_SAFE_APP_ROUTE_KEY);
    return null;
  }

  const queryIndex = savedPath.indexOf('?');
  const pathname = queryIndex < 0 ? savedPath : savedPath.slice(0, queryIndex);
  const search = queryIndex < 0 ? '' : savedPath.slice(queryIndex);
  const safePath = getSafeAppResumePath(pathname, search);
  if (!safePath) {
    console.warn('Discarding unsupported saved app route');
    localStorage.removeItem(LAST_SAFE_APP_ROUTE_KEY);
    return null;
  }

  return safePath;
};

export const clearSavedSafeAppResumePath = (): void => {
  localStorage.removeItem(LAST_SAFE_APP_ROUTE_KEY);
};
