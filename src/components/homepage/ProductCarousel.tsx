import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Link } from 'react-router-dom';
import { ChevronLeft, ChevronRight, ArrowRight } from 'lucide-react';

import { Product } from '../../types';
import { getProductImageUrl, isProductPurchasable } from '../../utils/productUtils';
import {
  FALLBACK_DEFAULT_PRODUCT_IMAGE,
  useStorefrontSettings,
} from '../../context/StorefrontSettingsContext';

interface CarouselItem {
  id: string;
  product: Product;
}

interface ProductCarouselProps {
  items: CarouselItem[];
}

export default function ProductCarousel({ items }: ProductCarouselProps) {
  const [isHovered, setIsHovered] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollProgress, setScrollProgress] = useState(0);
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

  const handleScroll = () => {
    if (containerRef.current) {
      const { scrollLeft, scrollWidth, clientWidth } = containerRef.current;
      const progress = scrollLeft / (scrollWidth - clientWidth);
      setScrollProgress(progress);
    }
  };

  const scroll = (direction: 'left' | 'right') => {
    if (containerRef.current) {
      const { clientWidth } = containerRef.current;
      const scrollAmount = direction === 'left' ? -clientWidth * 0.8 : clientWidth * 0.8;
      containerRef.current.scrollBy({ left: scrollAmount, behavior: 'smooth' });
    }
  };

  return (
    <section 
      className="py-20 bg-white overflow-hidden relative"
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div className="max-w-[1440px] mx-auto px-6 sm:px-8 lg:px-12">
        <div className="mb-10 sm:mb-16 flex flex-col md:flex-row md:items-end justify-between gap-6">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
          >
            <h2 className="text-[10px] sm:text-sm font-bold uppercase tracking-[0.3em] text-slate-400 mb-2 sm:mb-4">Curated</h2>
            <h3 className="text-4xl sm:text-6xl font-display uppercase tracking-tighter leading-none">
              Featured <span className="italic font-serif normal-case tracking-normal text-slate-400">Pieces</span>
            </h3>
            <p className="text-slate-500 text-sm sm:text-base font-light mt-4 max-w-md leading-relaxed">Handpicked selections from our latest collection, embodying timeless elegance.</p>
          </motion.div>
          
          <div className="flex items-center gap-6">
            <Link to="/products" className="group flex items-center space-x-3 text-[10px] sm:text-xs font-bold uppercase tracking-[0.3em] border-b border-black/10 pb-1 hover:border-black transition-colors">
              <span>View All Collections</span>
              <ArrowRight className="group-hover:translate-x-1 transition-transform" size={14} />
            </Link>
            
            {/* Subtle Navigation Buttons */}
            <div className="hidden sm:flex items-center gap-2">
              <button
                onClick={() => scroll('left')}
                className="p-3 rounded-full bg-slate-50 text-slate-400 hover:bg-slate-100 hover:text-black transition-all border border-slate-100"
                aria-label="Previous"
              >
                <ChevronLeft size={18} />
              </button>
              <button
                onClick={() => scroll('right')}
                className="p-3 rounded-full bg-slate-50 text-slate-400 hover:bg-slate-100 hover:text-black transition-all border border-slate-100"
                aria-label="Next"
              >
                <ChevronRight size={18} />
              </button>
            </div>
          </div>
        </div>

        <div className="relative group/carousel -mx-6 px-6 sm:-mx-8 sm:px-8 lg:-mx-12 lg:px-12">
          {/* Carousel Track */}
          <div 
            ref={containerRef}
            onScroll={handleScroll}
            className="flex overflow-x-auto no-scrollbar snap-x snap-mandatory cursor-grab active:cursor-grabbing gap-4 sm:gap-8 pb-4"
          >
            {items.map((item, i) => (
              <motion.div
                key={item.id}
                initial={{ opacity: 0, scale: 0.98 }}
                whileInView={{ opacity: 1, scale: 1 }}
                transition={{ delay: i * 0.05 }}
                viewport={{ once: true }}
                className="min-w-[75%] sm:min-w-[45%] lg:min-w-[calc(28.57%-24px)] snap-start shrink-0"
              >
                <Link to={`/product/${item.product.id}`} className="block group/card">
                  <div className="relative aspect-[4/5] max-h-[550px] overflow-hidden rounded-2xl bg-slate-50 mb-4 sm:mb-6 shadow-sm group-hover/card:shadow-md transition-shadow duration-500">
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
                          <motion.img
                            src={primaryUrl}
                            alt={item.product.name}
                            className={`w-full h-full object-cover transition-all duration-700 ${secondaryUrl ? 'group-hover/card:opacity-0 group-hover/card:scale-110' : 'group-hover/card:scale-105'}`}
                            referrerPolicy="no-referrer"
                            loading="lazy"
                            onError={() => markFailed(primaryUrl)}
                          />
                          {secondaryUrl ? (
                            <img
                              src={secondaryUrl}
                              alt={item.product.name}
                              className="absolute inset-0 w-full h-full object-cover opacity-0 group-hover/card:opacity-100 transition-all duration-700 scale-110 group-hover/card:scale-100"
                              referrerPolicy="no-referrer"
                              loading="lazy"
                              onError={() => markFailed(secondaryUrl)}
                            />
                          ) : null}
                        </>
                      );
                    })()}
                    {!isProductPurchasable(item.product) ? (
                      <div className="absolute top-3 left-3 sm:top-5 sm:left-5">
                        <span className="text-[7px] sm:text-[8px] font-montserrat font-semibold uppercase tracking-[0.25em] text-red-700 border border-red-200/70 px-2 py-0.5 rounded-full bg-white/90 backdrop-blur-lg shadow-sm">
                          Out of Stock
                        </span>
                      </div>
                    ) : item.product.salePrice ? (
                      <div className="absolute top-3 left-3 sm:top-5 sm:left-5">
                        <span className="text-[7px] sm:text-[8px] font-montserrat font-medium uppercase tracking-[0.3em] text-black border border-white/30 px-2 py-0.5 rounded-full bg-white/60 backdrop-blur-lg shadow-sm">
                          Sale
                        </span>
                      </div>
                    ) : null}
                  </div>
                  <div className="space-y-1 sm:space-y-2 px-1">
                    <h3 className="text-base sm:text-lg font-montserrat font-normal tracking-tight text-slate-900 group-hover/card:text-black transition-colors line-clamp-1">
                      {item.product.name}
                    </h3>
                    <div className="flex items-center space-x-3">
                      {item.product.salePrice ? (
                        <>
                          <p className="text-sm sm:text-base font-montserrat font-light text-slate-600">
                            MVR {item.product.salePrice.toLocaleString()}
                          </p>
                          <p className="text-[10px] sm:text-xs text-slate-300 line-through font-light">
                            MVR {item.product.price.toLocaleString()}
                          </p>
                        </>
                      ) : (
                        <p className="text-sm sm:text-base font-montserrat font-light text-slate-600">
                          MVR {item.product.price.toLocaleString()}
                        </p>
                      )}
                    </div>
                  </div>
                </Link>
              </motion.div>
            ))}
            {/* Spacer for the peek effect on the last item */}
            <div className="min-w-[5%] shrink-0" />
          </div>
        </div>

        {/* Progress Indicator */}
        <div className="mt-8 sm:mt-16">
          <div className="h-[1px] bg-slate-100 relative rounded-full overflow-hidden">
            <motion.div 
              className="absolute top-0 left-0 h-full bg-slate-900"
              style={{ width: `${scrollProgress * 100}%` }}
              transition={{ type: 'spring', damping: 25, stiffness: 120 }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
