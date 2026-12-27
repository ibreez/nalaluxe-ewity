import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

export const FALLBACK_DEFAULT_PRODUCT_IMAGE = '/assets/default-product.jpg';

interface StorefrontSettingsContextValue {
  defaultProductImageUrl: string;
  isCustomDefaultProductImage: boolean;
  refreshStorefrontSettings: () => Promise<void>;
}

const StorefrontSettingsContext = createContext<StorefrontSettingsContextValue>({
  defaultProductImageUrl: FALLBACK_DEFAULT_PRODUCT_IMAGE,
  isCustomDefaultProductImage: false,
  refreshStorefrontSettings: async () => {},
});

export function StorefrontSettingsProvider({ children }: { children: React.ReactNode }) {
  const [defaultProductImageUrl, setDefaultProductImageUrl] = useState(
    FALLBACK_DEFAULT_PRODUCT_IMAGE
  );
  const [isCustomDefaultProductImage, setIsCustomDefaultProductImage] = useState(false);

  const refreshStorefrontSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/public/storefront-settings');
      if (!res.ok) return;
      const data = await res.json();
      if (typeof data?.defaultProductImageUrl === 'string' && data.defaultProductImageUrl.trim()) {
        setDefaultProductImageUrl(data.defaultProductImageUrl.trim());
        setIsCustomDefaultProductImage(Boolean(data.isCustom));
      } else {
        setDefaultProductImageUrl(FALLBACK_DEFAULT_PRODUCT_IMAGE);
        setIsCustomDefaultProductImage(false);
      }
    } catch {
      // Keep built-in fallback image on network error
    }
  }, []);

  useEffect(() => {
    refreshStorefrontSettings();
  }, [refreshStorefrontSettings]);

  return (
    <StorefrontSettingsContext.Provider
      value={{
        defaultProductImageUrl,
        isCustomDefaultProductImage,
        refreshStorefrontSettings,
      }}
    >
      {children}
    </StorefrontSettingsContext.Provider>
  );
}

export function useStorefrontSettings() {
  return useContext(StorefrontSettingsContext);
}
