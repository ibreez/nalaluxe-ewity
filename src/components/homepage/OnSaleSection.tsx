import React, { useState } from 'react';
import { motion } from 'motion/react';
import { Link } from 'react-router-dom';
import { ArrowRight, Tag } from 'lucide-react';

import { Product } from '../../types';
import { getProductImageUrl, isProductPurchasable } from '../../utils/productUtils';
import {
  FALLBACK_DEFAULT_PRODUCT_IMAGE,
  useStorefrontSettings,
} from '../../context/StorefrontSettingsContext';

interface OnSaleItem {
  id: string;
  product: Product;
}

interface OnSaleSectionProps {
  items: OnSaleItem[];
}

export default function OnSaleSection({ items }: OnSaleSectionProps) {
  const { defaultProductImageUrl } = useStorefrontSettings();
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const safeDefaultImage =
    defaultProductImageUrl && !failedImages[defaultProductImageUrl]
      ? defaultProductImageUrl
      : FALLBACK_DEFAULT_PRODUCT_IMAGE;
  const markFailed = (url: string) => {
    if (!url || url === FALLBACK_DEFAULT_PRODUCT_IMAGE) return;
    setFailedImages((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };
  if (items.length === 0) return null;

  return (
    <section className="py-16 sm:py-24 bg-black text-white overflow-hidden relative">
      {/* Background Accent */}
      <div className="absolute top-0 right-0 w-1/3 h-full bg-white/5 skew-x-12 transform translate-x-1/2 pointer-events-none" />
      
      <div className="px-4 sm:px-8 lg:px-16 mb-12 sm:mb-16 flex flex-col sm:flex-row justify-between items-start sm:items-end gap-6 relative z-10">
        <div className="max-w-xl">
          <div className="flex items-center space-x-2 text-red-500 mb-4">
            <Tag className="w-4 h-4 sm:w-5 sm:h-5" fill="currentColor" />
            <span className="text-[10px] sm:text-sm font-bold uppercase tracking-[0.3em]">Limited Time Offers</span>
          </div>
          <h2 className="text-4xl sm:text-7xl font-display uppercase tracking-tighter leading-none mb-6">
            The Value <span className="italic font-serif normal-case tracking-normal text-white/40">Edit</span>
          </h2>
          <p className="text-white/60 text-sm sm:text-lg font-light max-w-md leading-relaxed">
            Premium quality, exceptional value. Discover our curated selection of seasonal favorites at reduced prices.
          </p>
        </div>
        <Link to="/products" className="group flex items-center space-x-3 text-[10px] sm:text-sm font-bold uppercase tracking-[0.3em] border-b border-white/20 pb-2 hover:border-white transition-colors">
          <span>Shop All Sale</span>
          <ArrowRight className="group-hover:translate-x-2 transition-transform w-4 h-4 sm:w-4.5 sm:h-4.5" />
        </Link>
      </div>

      <div className="flex overflow-x-auto space-x-4 sm:space-x-6 px-4 sm:px-8 lg:px-16 pb-12 snap-x snap-mandatory no-scrollbar cursor-grab active:cursor-grabbing relative z-10">
        {items.map((item, i) => (
          <motion.div
            key={item.id}
            initial={{ opacity: 0, y: 30 }}
            whileInView={{ opacity: 1, y: 0 }}
            transition={{ delay: i * 0.1, duration: 0.6 }}
            viewport={{ once: true }}
            className="min-w-[240px] sm:min-w-[320px] snap-start group"
          >
            <Link to={`/product/${item.product.id}`}>
              <div className="relative aspect-[4/5] overflow-hidden rounded-xl sm:rounded-2xl bg-white/5 mb-4 sm:mb-6">
                {(() => {
                  const primaryCandidate = getProductImageUrl(item.product);
                  const secondaryCandidate = getProductImageUrl(item.product, 1);
                  const primaryUrl =
                    primaryCandidate && !failedImages[primaryCandidate]
                      ? primaryCandidate
                      : safeDefaultImage;
                  const secondaryUrl =
                    secondaryCandidate &&
                    secondaryCandidate !== primaryUrl &&
                    !failedImages[secondaryCandidate]
                      ? secondaryCandidate
                      : '';
                  return (
                    <>
                      <img
                        src={primaryUrl}
                        alt={item.product.name}
                        className={`w-full h-full object-cover transition-all duration-1000 ${secondaryUrl ? 'group-hover:opacity-0 group-hover:scale-110' : 'group-hover:scale-110 opacity-90 group-hover:opacity-100'}`}
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        onError={() => markFailed(primaryUrl)}
                      />
                      {secondaryUrl ? (
                        <img
                          src={secondaryUrl}
                          alt={item.product.name}
                          className="absolute inset-0 w-full h-full object-cover opacity-0 group-hover:opacity-100 transition-all duration-1000 scale-110 group-hover:scale-100"
                          referrerPolicy="no-referrer"
                          loading="lazy"
                          onError={() => markFailed(secondaryUrl)}
                        />
                      ) : null}
                    </>
                  );
                })()}
                <div className="absolute top-3 left-3 sm:top-4 sm:left-4 z-10 flex flex-col gap-1.5">
                  {!isProductPurchasable(item.product) && (
                    <span className="text-[7px] sm:text-[8px] font-montserrat font-semibold uppercase tracking-[0.25em] text-red-700 border border-red-200/70 px-2 py-0.5 rounded-full bg-white/90 backdrop-blur-lg shadow-sm">
                      Out of Stock
                    </span>
                  )}
                  <span className="text-[7px] sm:text-[8px] font-montserrat font-medium uppercase tracking-[0.3em] text-red-500 border border-white/30 px-2 py-0.5 rounded-full bg-white/60 backdrop-blur-lg shadow-sm">
                    {Math.round((1 - (item.product.salePrice || 0) / item.product.price) * 100)}% Off
                  </span>
                </div>
              </div>
              <div className="space-y-1 sm:space-y-2 px-1">
                <h3 className="text-base sm:text-lg font-montserrat font-normal tracking-tight text-white/90 group-hover:text-white transition-colors line-clamp-1">{item.product.name}</h3>
                <div className="flex items-center space-x-2 sm:space-x-3">
                  <p className="text-lg sm:text-xl font-montserrat font-light text-white">MVR {item.product.salePrice?.toLocaleString()}</p>
                  <p className="text-[10px] sm:text-sm text-white/40 line-through font-light">MVR {item.product.price.toLocaleString()}</p>
                </div>
              </div>
            </Link>
          </motion.div>
        ))}
      </div>
    </section>
  );
}
