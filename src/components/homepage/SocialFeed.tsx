import React from 'react';
import { motion } from 'motion/react';
import { Instagram, ShoppingBag, User } from 'lucide-react';
import { Link } from 'react-router-dom';

interface SocialFeedItem {
  id: string;
  imageUrl: string;
  username: string;
  user_avatar_url?: string;
  productId?: string;
  categoryId?: string;
  linkType: 'product' | 'category';
  instagramUrl: string;
  product?: any;
  categoryName?: string;
}

interface SocialFeedProps {
  items: SocialFeedItem[];
}

export default function SocialFeed({ items }: SocialFeedProps) {
  if (!items || items.length === 0) return null;

  return (
    <section className="py-16 sm:py-24 px-4 sm:px-8 lg:px-16 bg-gray-50/50">
      <div className="max-w-7xl mx-auto">
        <div className="flex flex-col md:flex-row md:items-end justify-between mb-10 sm:mb-12 gap-6">
          <div>
            <h2 className="text-[10px] sm:text-sm font-bold uppercase tracking-[0.3em] text-gray-400 mb-2 sm:mb-4">Community</h2>
            <h3 className="text-4xl sm:text-6xl font-display uppercase tracking-tighter leading-none">
              As Seen On <span className="italic font-serif normal-case tracking-normal text-gray-400">You</span>
            </h3>
          </div>
          <div className="flex items-center space-x-3 sm:space-x-4 text-gray-500">
            <Instagram className="w-4 h-4 sm:w-5 sm:h-5" />
            <span className="text-[10px] sm:text-sm font-medium tracking-widest uppercase">@NALALUXE</span>
          </div>
        </div>

        <div className="flex overflow-x-auto no-scrollbar snap-x snap-mandatory cursor-grab active:cursor-grabbing gap-4 sm:gap-6 pb-8 -mx-4 px-4 sm:-mx-8 sm:px-8 lg:-mx-16 lg:px-16">
          {items.map((item, index) => (
            <motion.div
              key={item.id}
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ delay: index * 0.1 }}
              className="min-w-[280px] sm:min-w-[340px] snap-start bg-white border border-gray-100 rounded-xl sm:rounded-2xl overflow-hidden shadow-sm flex flex-col group/card"
            >
              {/* Card Header */}
              <div className="p-3 sm:p-4 flex items-center justify-between">
                <div className="flex items-center gap-2 sm:gap-3">
                  <div className="w-6 h-6 sm:w-8 sm:h-8 rounded-full bg-black flex items-center justify-center text-white border border-gray-100 overflow-hidden">
                    {item.user_avatar_url?.trim() ? (
                      <img src={item.user_avatar_url.trim()} alt={item.username} className="w-full h-full object-cover" />
                    ) : (
                      <span className="text-[6px] sm:text-[8px] font-black tracking-tighter leading-none uppercase">NL</span>
                    )}
                  </div>
                  <a 
                    href={`https://instagram.com/${item.username}`} 
                    target="_blank" 
                    rel="noopener noreferrer"
                    className="text-xs sm:text-sm font-bold hover:underline tracking-tight"
                  >
                    {item.username}
                  </a>
                </div>
                <Instagram className="text-gray-300 w-3.5 h-3.5 sm:w-4 sm:h-4" />
              </div>

              {/* Image with Hover Overlay */}
              <div className="relative aspect-square group overflow-hidden">
                {item.imageUrl?.trim() ? (
                  <img
                    src={item.imageUrl.trim()}
                    alt={`Social post by ${item.username}`}
                    className="w-full h-full object-cover transition-transform duration-700 group-hover/card:scale-105"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="w-full h-full bg-gray-100 flex items-center justify-center text-gray-300">
                    <Instagram className="w-8 h-8" />
                  </div>
                )}
                
                {/* Overlay - visible on hover or tap on mobile */}
                <div className="absolute inset-0 bg-black/40 opacity-0 group-hover/card:opacity-100 transition-opacity duration-300 flex items-center justify-center p-4 sm:p-6">
                  <Link
                    to={item.linkType === 'category' ? `/products?category=${item.categoryId}` : `/product/${item.productId}`}
                    className="bg-white text-black px-4 sm:px-6 py-2 sm:py-3 rounded-full flex items-center gap-2 group/btn hover:bg-gray-100 transition-all transform translate-y-4 group-hover/card:translate-y-0 shadow-xl"
                  >
                    <ShoppingBag className="group-hover/btn:scale-110 transition-transform w-3 h-3 sm:w-3.5 sm:h-3.5" />
                    <span className="text-[8px] sm:text-[10px] font-bold uppercase tracking-[0.2em]">
                      {item.linkType === 'category' ? `Shop ${item.categoryName || 'Category'}` : 'Shop the look'}
                    </span>
                  </Link>
                </div>
              </div>
            </motion.div>
          ))}
          {/* Spacer for peek effect */}
          <div className="min-w-[20px] sm:min-w-[40px] shrink-0" />
        </div>

        <div className="mt-12 sm:mt-16 text-center">
          <p className="text-gray-500 text-xs sm:text-sm mb-6 sm:mb-8 max-w-lg mx-auto px-4">
            Share your style with <span className="font-bold text-black">#NALALUXE</span> for a chance to be featured in our community gallery.
          </p>
          <button className="px-8 sm:px-12 py-3 sm:py-4 border border-black rounded-full text-[10px] sm:text-xs font-bold uppercase tracking-widest hover:bg-black hover:text-white transition-all">
            View Full Gallery
          </button>
        </div>
      </div>
    </section>
  );
}
