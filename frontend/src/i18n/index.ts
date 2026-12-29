import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import uz from './uz.json';
import ru from './ru.json';
import { useUIStore } from '@/store/ui';

i18n.use(initReactI18next).init({
  resources: { uz: { translation: uz }, ru: { translation: ru } },
  lng: useUIStore.getState().language,
  fallbackLng: 'uz',
  interpolation: { escapeValue: false },
});

useUIStore.subscribe((s) => {
  if (i18n.language !== s.language) i18n.changeLanguage(s.language);
});

export default i18n;
