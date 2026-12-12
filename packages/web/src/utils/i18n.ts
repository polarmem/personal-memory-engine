import { ref } from 'vue';

export type Locale = 'zh' | 'en';

function detectInitialLocale(): Locale {
  try {
    const param = new URLSearchParams(window.location.search).get('lang');
    if (param === 'en' || param === 'zh') {
      try { localStorage.setItem('pme_locale', param); } catch { /* private browsing */ }
      return param;
    }
    const saved = localStorage.getItem('pme_locale');
    if (saved === 'en' || saved === 'zh') return saved;
  } catch { /* no storage */ }
  return 'zh';
}

export const locale = ref<Locale>(detectInitialLocale());

export function setLocale(next: Locale): void {
  locale.value = next;
  try { localStorage.setItem('pme_locale', next); } catch { /* session only */ }
}

export function toggleLocale(): void {
  setLocale(locale.value === 'zh' ? 'en' : 'zh');
}

export function tx(zh: string, en: string): string {
  return locale.value === 'en' ? en : zh;
}

export function useI18n() {
  return { locale, setLocale, toggleLocale, tx };
}
