const STORAGE_KEY = 'hongguo-experience-preview:theme';
const PREFERENCES = ['system', 'light', 'dark'];
const POSTER_SIZE_KEY = 'hongguo-experience-preview:poster-size';
const POSTER_SIZES = ['small', 'standard', 'large', 'extra-large'];

export function getPosterSize() {
  try {
    const stored = window.localStorage.getItem(POSTER_SIZE_KEY);
    return POSTER_SIZES.includes(stored) ? stored : 'standard';
  } catch {
    return 'standard';
  }
}

export function initializePosterSize() {
  document.documentElement.dataset.posterSize = getPosterSize();
}

export function setPosterSize(size) {
  if (!POSTER_SIZES.includes(size)) throw new Error('请选择有效的海报大小');
  window.localStorage.setItem(POSTER_SIZE_KEY, size);
  initializePosterSize();
}

export function getThemePreference() {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return PREFERENCES.includes(stored) ? stored : 'dark';
  } catch {
    return 'dark';
  }
}

function applyTheme(preference) {
  const dark = isDarkPreference(preference);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

/** 与 applyTheme 同一判定，供启动画面等需要在主 UI 挂载前落主题的地方复用。 */
export function isDarkPreference(preference) {
  return preference === 'dark'
    || (preference === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

/** 把当前已保存的偏好写入 <html data-theme>，不注册任何监听器。 */
export function applyStoredTheme() {
  applyTheme(getThemePreference());
}

export function setThemePreference(preference) {
  if (!PREFERENCES.includes(preference)) throw new Error('请选择浅色、深色或跟随系统');
  window.localStorage.setItem(STORAGE_KEY, preference);
  applyTheme(preference);
}

export function initializeTheme() {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const refresh = () => applyTheme(getThemePreference());
  refresh();
  media.addEventListener('change', refresh);
  return () => media.removeEventListener('change', refresh);
}
