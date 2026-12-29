import React, { useRef, useState } from 'react';
import { motion, useScroll, useTransform } from 'motion/react';
import { Link } from 'react-router-dom';
import { ArrowRight, ShoppingBag } from 'lucide-react';

import { Product } from '../../types';
import { getProductImageUrl } from '../../utils/productUtils';
import {
  FALLBACK_DEFAULT_PRODUCT_IMAGE,
  useStorefrontSettings,
} from '../../context/StorefrontSettingsContext';

interface FocusGridProps {
  featuredProduct: Product;
  secondaryProducts: Product[];
}

export default function FocusGrid({ featuredProduct, secondaryProducts }: FocusGridProps) {
  const containerRef = useRef<HTMLDivElement>(null);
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
  const { scrollYProgress } = useScroll({
    target: containerRef,
    offset: ["start start", "end start"]
  });

  const y = useTransform(scrollYProgress, [0, 1], ["0%", "20%"]);
  const opacity = useTransform(scrollYProgress, [0, 0.5], [1, 0]);
  const featuredPrimary = getProductImageUrl(featuredProduct);
  const resolvedFeaturedUrl =
    featuredPrimary && !failedImages[featuredPrimary] ? featuredPrimary : safeDefaultImage;

  return (
    <section ref={containerRef} className="relative bg-white overflow-hidden">
      {/* Main Featured Product - 65% Screen Height */}
      <div className="relative h-[65vh] sm:h-[75vh] w-full overflow-hidden group">
        <motion.div style={{ y }} className="absolute inset-0 bg-neutral-900">
          <img
            src={resolvedFeaturedUrl}
            alt={featuredProduct.name}
            className="w-full h-full object-cover transition-transform duration-[2000ms] group-hover:scale-105"
            referrerPolicy="no-referrer"
            onError={() => markFailed(resolvedFeaturedUrl)}
          />
        </motion.div>
        
        {/* Overlay Gradient */}
        <div className="absolute inset-0 bg-gradient-to-b from-black/20 via-transparent to-black/60 opacity-60 group-hover:opacity-80 transition-opacity duration-700" />

        {/* Content */}
        <motion.div 
          style={{ opacity }}
          className="absolute inset-0 flex flex-col justify-end p-6 sm:p-12 text-white z-10"
        >
          <div className="max-w-2xl">
            <motion.p 
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.2 }}
              className="text-[10px] sm:text-xs font-bold uppercase tracking-[0.4em] mb-4 text-white/80"
            >
              Featured Collection — {featuredProduct.category}
            </motion.p>
            <motion.h1 
              initial={{ opacity: 0, y: 30 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.4 }}
              className="text-5xl sm:text-8xl font-serif italic tracking-tighter mb-6 leading-[0.9]"
            >
              {featuredProduct.name}
            </motion.h1>
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.6 }}
              className="flex items-center gap-6"
            >
              <Link 
                to={`/product/${featuredProduct.id}`}
                className="group/btn flex items-center gap-3 bg-white text-black px-8 py-4 rounded-full font-bold text-xs uppercase tracking-widest hover:bg-black hover:text-white transition-all duration-500 shadow-2xl"
              >
                <span>Shop Now</span>
                <ArrowRight size={16} className="group-hover/btn:translate-x-1 transition-transform" />
              </Link>
              <span className="text-lg sm:text-2xl font-serif italic text-white/90">
                MVR {featuredProduct.price.toLocaleString()}
              </span>
            </motion.div>
          </div>
        </motion.div>

        {/* Floating Badge */}
        <div className="absolute top-24 right-6 sm:top-32 sm:right-12 z-20">
          <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-full border border-white/30 backdrop-blur-md flex items-center justify-center text-center p-2">
            <span className="text-[8px] sm:text-[10px] font-bold uppercase tracking-widest text-white leading-tight">
              Limited<br/>Edition
            </span>
          </div>
        </div>
      </div>

      {/* Secondary Products - Horizontal Grab & Slide Carousel */}
      <div className="py-12 sm:py-20 px-4 sm:px-8 lg:px-16">
        <div className="flex items-center justify-between mb-8 sm:mb-12">
          <h2 className="text-2xl sm:text-4xl font-serif italic tracking-tight">Complementary Pieces</h2>
          <Link to="/products" className="text-[10px] sm:text-xs font-bold uppercase tracking-[0.3em] border-b border-black/20 pb-1 hover:border-black transition-colors">
            View All
          </Link>
        </div>

        <div className="flex overflow-x-auto space-x-6 pb-8 snap-x no-scrollbar cursor-grab active:cursor-grabbing">
          {secondaryProducts.map((product, i) => (
            <motion.div
              key={product.id}
              initial={{ opacity: 0, x: 50 }}
              whileInView={{ opacity: 1, x: 0 }}
              transition={{ delay: i * 0.1 }}
              viewport={{ once: true }}
              className="min-w-[180px] sm:min-w-[280px] lg:min-w-[320px] snap-start group"
            >
              <Link to={`/product/${product.id}`}>
                <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#f9f9f9] mb-4">
                  {(() => {
                    const secPrimary = getProductImageUrl(product);
                    const resolvedSec =
                      secPrimary && !failedImages[secPrimary] ? secPrimary : safeDefaultImage;
                    return (
                      <img
                        src={resolvedSec}
                        alt={product.name}
                        className="w-full h-full object-cover transition-transform duration-[1500ms] group-hover:scale-105"
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        onError={() => markFailed(resolvedSec)}
                      />
                    );
                  })()}
                  <div className="absolute top-4 right-4 opacity-0 group-hover:opacity-100 transition-opacity duration-300">
                    <div className="w-10 h-10 rounded-full bg-white flex items-center justify-center shadow-lg">
                      <ShoppingBag size={16} />
                    </div>
                  </div>
                </div>
                <div className="space-y-1">
                  <p className="text-[9px] uppercase tracking-[0.2em] text-gray-400 font-bold">{product.category}</p>
                  <h3 className="text-lg font-serif italic tracking-tight group-hover:underline underline-offset-4">{product.name}</h3>
                  <p className="text-sm font-bold">MVR {product.price.toLocaleString()}</p>
                </div>
              </Link>
            </motion.div>
          ))}
        </div>
      </div>
    </section>
  );
}
