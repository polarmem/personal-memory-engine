import { ref } from 'vue';

export type Locale = 'zh' | 'en';

function detectInitialLocale(): Locale {
  if (typeof window !== 'undefined') {
    const param = new URLSearchParams(window.location.search).get('lang');
    if (param === 'en' || param === 'zh') {
      localStorage.setItem('pme_locale', param);
      return param;
    }
    const saved = localStorage.getItem('pme_locale');
    if (saved === 'en' || saved === 'zh') return saved;
  }
  return 'zh';
}

export const locale = ref<Locale>(detectInitialLocale());

export function setLocale(next: Locale): void {
  locale.value = next;
  if (typeof window !== 'undefined') {
    localStorage.setItem('pme_locale', next);
  }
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
