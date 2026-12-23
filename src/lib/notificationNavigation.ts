const AUTH_REQUIRED_RETURN_PATHS = new Set([
  '/register-phone',
  '/report',
  '/ownership-transfer',
  '/businesstransfer',
  '/BusinessTransferbuy',
  '/BusinessTransfersell',
  '/add-phone',
  '/phones-for-sale',
  '/publish-ad',
  '/offersgallery',
]);

export const getSafeNotificationPath = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const path = value.trim();
  const hasControlCharacters = Array.from(path).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || hasControlCharacters) {
    return null;
  }

  try {
    const url = new URL(path, window.location.origin);
    if (url.origin !== window.location.origin) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
};

export const getSafePostLoginPath = (value: unknown): string | null => {
  const safePath = getSafeNotificationPath(value);
  if (!safePath) return null;

  const pathname = safePath.split(/[?#]/, 1)[0];
  if (AUTH_REQUIRED_RETURN_PATHS.has(pathname) || /^\/reward-offer\/[^/]+$/.test(pathname)) {
    return safePath;
  }

  return null;
};
