import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { messages, type MessageKey } from "./messages";

export const defaultLocale = "zh-CN";
export type Locale = keyof typeof messages;
const storageKey = "x-tinker.locale";

export const localeNames: Record<Locale, string> = { "zh-CN": "简体中文", en: "English" };

function resolveLocale(value: string | null): Locale {
  return value && Object.hasOwn(messages, value) ? value as Locale : defaultLocale;
}

function storedLocale(): Locale {
  try {
    return resolveLocale(window.localStorage.getItem(storageKey));
  } catch {
    return defaultLocale;
  }
}

function createFormatters(locale: Locale) {
  const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const number = new Intl.NumberFormat(locale);
  function t(key: MessageKey, values: Record<string, string | number> = {}) {
    return messages[locale][key].replace(/\{(\w+)\}/g, (placeholder, name: string) => {
      const value = values[name];
      return typeof value === "number" ? number.format(value) : value ?? placeholder;
    });
  }
  function formatDate(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? t("unknownTime") : dateTime.format(date);
  }
  return { t, formatDate };
}

const LocaleContext = createContext<(ReturnType<typeof createFormatters> & {
  locale: Locale;
  setLocale: (locale: Locale) => void;
}) | null>(null);

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, updateLocale] = useState(storedLocale);
  const formatters = useMemo(() => createFormatters(locale), [locale]);

  useLayoutEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    function syncLocale(event: StorageEvent) {
      if (event.key === storageKey) updateLocale(resolveLocale(event.newValue));
      if (event.key === null) updateLocale(storedLocale());
    }
    window.addEventListener("storage", syncLocale);
    return () => window.removeEventListener("storage", syncLocale);
  }, []);

  function setLocale(next: Locale) {
    updateLocale(next);
    try {
      window.localStorage.setItem(storageKey, next);
    } catch {
      // The selection still applies to the current page if storage is unavailable.
    }
  }

  return <LocaleContext.Provider value={{ locale, setLocale, ...formatters }}>{children}</LocaleContext.Provider>;
}

export function useLocale() {
  const context = useContext(LocaleContext);
  if (!context) throw new Error("LocaleProvider is required");
  return context;
}
