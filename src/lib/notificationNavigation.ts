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
