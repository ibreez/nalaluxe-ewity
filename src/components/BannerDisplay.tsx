import React, { useState, useEffect } from 'react';
import { useSelector } from 'react-redux';
import { RootState } from '../redux/store';
import { useBanners } from '../hooks/useBanners';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { motion, AnimatePresence } from 'motion/react';
import { Tag, ArrowRight, X } from 'lucide-react';

interface BannerDisplayProps {
  placement: 'global_header' | 'cart_page' | 'category_page';
}

export default function BannerDisplay({ placement }: BannerDisplayProps) {
  const { banners, loading } = useBanners(placement);
  const { items } = useSelector((state: RootState) => state.cart);
  const [discountDetails, setDiscountDetails] = useState<Record<string, any>>({});
  const [dismissedBanners, setDismissedBanners] = useState<string[]>([]);

  // Calculate current cart total
  const cartTotal = items.reduce((sum, item) => sum + (item.price * item.quantity), 0);

  useEffect(() => {
    const fetchDiscountDetails = async () => {
      const details: Record<string, any> = {};
      for (const banner of banners) {
        if (banner.discountCodeId && !discountDetails[banner.discountCodeId]) {
          const docRef = doc(db, 'discountCodes', banner.discountCodeId);
          const docSnap = await getDoc(docRef);
          if (docSnap.exists()) {
            details[banner.discountCodeId] = docSnap.data();
          }
        }
      }
      if (Object.keys(details).length > 0) {
        setDiscountDetails(prev => ({ ...prev, ...details }));
      }
    };

    if (banners.length > 0) {
      fetchDiscountDetails();
    }
  }, [banners]);

  const handleApplyDiscount = (code: string) => {
    sessionStorage.setItem('pendingDiscountCode', code);
    window.dispatchEvent(new CustomEvent('applyDiscount', { detail: code }));
  };

  const activeBanners = banners.filter(banner => !dismissedBanners.includes(banner.id));

  if (loading || activeBanners.length === 0) return null;

  return (
    <div className="w-full">
      <AnimatePresence>
        {activeBanners.map((banner) => {
          const discount = banner.discountCodeId ? discountDetails[banner.discountCodeId] : null;
          const threshold = banner.minCartValue || discount?.minOrderAmount || 0;
          const isThresholdMet = cartTotal >= threshold;
          
          let message = banner.title;
          if (!isThresholdMet && threshold > 0) {
            const remaining = threshold - cartTotal;
            message = `You're MVR ${remaining.toFixed(2)} away from ${discount?.code ? `using ${discount.code}` : 'a special discount'}!`;
          }

          return (
            <motion.div
              key={banner.id}
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className={`relative overflow-hidden ${placement === 'global_header' ? '' : 'mb-4 last:mb-0'}`}
            >
              <div 
                className={`flex items-center justify-between px-8 py-3 text-[10px] font-medium tracking-[0.2em] uppercase transition-all ${placement === 'global_header' ? '' : 'rounded-sm'}`}
                style={{ 
                  backgroundColor: banner.bgColor || '#F8F7F5',
                  color: banner.textColor || '#1A1A1A',
                  borderBottom: placement === 'global_header' ? `1px solid ${banner.textColor || '#1A1A1A'}10` : `1px solid ${banner.textColor || '#1A1A1A'}10`,
                  borderLeft: placement === 'global_header' ? 'none' : `1px solid ${banner.textColor || '#1A1A1A'}10`,
                  borderRight: placement === 'global_header' ? 'none' : `1px solid ${banner.textColor || '#1A1A1A'}10`,
                  borderTop: placement === 'global_header' ? 'none' : `1px solid ${banner.textColor || '#1A1A1A'}10`,
                }}
              >
                <div className="flex-1 flex items-center justify-center space-x-6 text-center">
                  {banner.imageUrl && (
                    <img 
                      src={banner.imageUrl} 
                      alt="" 
                      className="w-10 h-10 object-cover rounded-full flex-shrink-0 border border-luxury-ink/5"
                      referrerPolicy="no-referrer"
                    />
                  )}
                  <div className="flex items-center space-x-4">
                    <span className="leading-relaxed">{message}</span>
                    {discount && isThresholdMet && (
                      <button 
                        onClick={() => handleApplyDiscount(discount.code)}
                        className="flex items-center space-x-2 px-4 py-2 bg-luxury-ink text-luxury-bg hover:bg-luxury-ink/90 transition-all text-[9px] font-medium uppercase tracking-[0.3em] rounded-full"
                      >
                        <Tag size={10} strokeWidth={1} />
                        <span>Apply {discount.code}</span>
                        <ArrowRight size={10} strokeWidth={1} />
                      </button>
                    )}
                  </div>
                </div>
                <button 
                  onClick={() => setDismissedBanners(prev => [...prev, banner.id])}
                  className="p-2 hover:bg-black/5 rounded-full transition-all flex-shrink-0"
                >
                  <X size={14} strokeWidth={1} />
                </button>
              </div>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}
