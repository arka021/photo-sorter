import { useEffect, useState } from 'react';

// Colour themes. The choice is kept in this browser (localStorage) and set on <html data-theme>.
export const THEMES = [['light', 'Light'], ['dark', 'Dark'], ['gray', 'Gray']];
const KEY = 'photo-sorter-theme';

export const savedTheme = () => {
  const t = localStorage.getItem(KEY);
  return THEMES.some(([id]) => id === t) ? t : 'light';
};
export const applyTheme = (t) => { document.documentElement.dataset.theme = t; };

export function useTheme() {
  const [theme, setTheme] = useState(savedTheme);
  useEffect(() => {
    applyTheme(theme);
    localStorage.setItem(KEY, theme);
    window.dispatchEvent(new Event('themechange'));
  }, [theme]);
  useEffect(() => {
    const sync = () => setTheme(savedTheme());
    window.addEventListener('themechange', sync);
    return () => window.removeEventListener('themechange', sync);
  }, []);
  return [theme, setTheme];
}
