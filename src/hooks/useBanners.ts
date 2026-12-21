import { useState, useEffect } from 'react';
import { collection, query, where, onSnapshot, Timestamp } from 'firebase/firestore';
import { db } from '../firebase';

export interface Banner {
  id: string;
  title: string;
  discountCodeId?: string;
  minCartValue?: number;
  imageUrl?: string;
  bgColor?: string;
  textColor?: string;
  placement: 'global_header' | 'cart_page' | 'category_page';
  isActive: boolean;
  startDate: any;
  endDate: any;
}

export function useBanners(placement?: 'global_header' | 'cart_page' | 'category_page') {
  const [banners, setBanners] = useState<Banner[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const now = Timestamp.now();
    let q = query(
      collection(db, 'banners'),
      where('isActive', '==', true),
      where('endDate', '>=', now)
    );

    if (placement) {
      q = query(q, where('placement', '==', placement));
    }

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const bannerData = snapshot.docs
        .map(doc => ({
          id: doc.id,
          ...doc.data()
        })) as Banner[];
      
      // Filter by startDate on client side because Firestore doesn't support multiple range filters on different fields easily without composite indexes
      const activeBanners = bannerData.filter(banner => {
        const start = banner.startDate.seconds * 1000;
        return start <= Date.now();
      });

      setBanners(activeBanners);
      setLoading(false);
    });

    return () => unsubscribe();
  }, [placement]);

  return { banners, loading };
}
