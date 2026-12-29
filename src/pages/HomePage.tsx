import React, { useState, useEffect } from 'react';
import { motion } from 'motion/react';
import { collection, query, where, orderBy, getDocs, doc, getDoc } from 'firebase/firestore';
import { db, auth } from '../firebase';
import HeroSlider from '../components/homepage/HeroSlider';
import ProductCarousel from '../components/homepage/ProductCarousel';
import BentoGrid from '../components/homepage/BentoGrid';
import OnSaleSection from '../components/homepage/OnSaleSection';
import SocialFeed from '../components/homepage/SocialFeed';
import { isProductVisibleOnStorefront } from '../utils/productUtils';

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  }
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData.map(provider => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        email: provider.email,
        photoUrl: provider.photoURL
      })) || []
    },
    operationType,
    path
  }
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export default function HomePage() {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetchHomepage = async () => {
      try {
        const [heroSnap, carouselSnap, onSaleSnap, bentoSnap, socialSnap] = await Promise.all([
          getDocs(query(collection(db, "homepage_hero"), where("isVisible", "==", true), orderBy("order"))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_hero')),
          getDocs(query(collection(db, "homepage_carousel"), where("isVisible", "==", true), orderBy("order"))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_carousel')),
          getDocs(query(collection(db, "homepage_onsale"), where("isVisible", "==", true), orderBy("order"))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_onsale')),
          getDocs(query(collection(db, "homepage_bento"), where("isVisible", "==", true), orderBy("order"))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_bento')),
          getDocs(query(collection(db, "homepage_social_feed"), where("isVisible", "==", true), orderBy("order"))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_social_feed')),
        ]) as any[];

        const hero = heroSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        const bento = bentoSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

        // Fetch product details for carousel, on-sale, and social items
        const carouselItems = carouselSnap.docs.map(doc => ({ id: doc.id, ...doc.data() })) as any[];
        const onSaleItems = onSaleSnap.docs.map(doc => ({ id: doc.id, ...doc.data() })) as any[];
        const socialItems = socialSnap.docs.map(doc => ({ id: doc.id, ...doc.data() })) as any[];
        
        // Fetch categories
        const categoriesSnap = await (getDocs(collection(db, "categories")).catch(e => handleFirestoreError(e, OperationType.LIST, 'categories')) as any);
        const categoriesMap = categoriesSnap.docs.reduce((acc: any, doc: any) => {
          acc[doc.id] = doc.data().name;
          return acc;
        }, {} as Record<string, string>);

        const allProductIds = Array.from(new Set([
          ...carouselItems.map(item => item.productId),
          ...onSaleItems.map(item => item.productId),
          ...socialItems.filter(item => item.linkType === 'product' || !item.linkType).map(item => item.productId)
        ])).filter(id => typeof id === 'string' && id.trim() !== '');
        
        let products: any[] = [];
        if (allProductIds.length > 0) {
          const productPromises = allProductIds.slice(0, 30).map(id => 
            getDoc(doc(db, "products", id.trim())).catch(e => handleFirestoreError(e, OperationType.GET, `products/${id}`))
          );
          const productSnaps = await Promise.all(productPromises) as any[];
          products = productSnaps
            .filter(snap => snap.exists())
            .map(snap => ({ id: snap.id, ...snap.data() }))
            .filter(product => isProductVisibleOnStorefront(product));
        }

        // Merge product data into carousel items
        const carousel = carouselItems.map(item => {
          const product = products.find(p => p.id === item.productId);
          return { ...item, product };
        }).filter(item => item.product);

        // Merge product data into on-sale items
        const onSale = onSaleItems.map(item => {
          const product = products.find(p => p.id === item.productId);
          return { ...item, product };
        }).filter(item => item.product);

        // Merge product data into social feed items
        const socialFeed = socialItems
          .map(item => {
            if (item.linkType === 'product' || !item.linkType) {
              const product = products.find(p => p.id === item.productId);
              return product ? { ...item, product } : null;
            }
            if (item.linkType === 'category') {
              return { ...item, categoryName: categoriesMap[item.categoryId] || item.categoryId };
            }
            return item;
          })
          .filter(Boolean);

        setData({ hero, carousel, onSale, bento, socialFeed });
      } catch (error) {
        console.error('Error fetching homepage data:', error);
      } finally {
        setLoading(false);
      }
    };
    fetchHomepage();
  }, []);

  if (loading) {
    return (
      <div className="min-h-screen bg-white">
        {/* Skeleton Loaders */}
        <div className="h-[80vh] bg-gray-50 animate-pulse" />
        <div className="py-24 px-16">
          <div className="h-12 w-64 bg-gray-50 animate-pulse mb-12" />
          <div className="flex space-x-8 overflow-hidden">
            {[1, 2, 3, 4].map(i => (
              <div key={i} className="min-w-[350px] aspect-[3/4] bg-gray-50 animate-pulse rounded-2xl" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="bg-white selection:bg-black selection:text-white">
      <HeroSlider slides={data.hero} />
      
      <ProductCarousel items={data.carousel} />

      <OnSaleSection items={data.onSale} />
      
      <SocialFeed items={data.socialFeed} />

      <BentoGrid items={data.bento} />

      {/* Newsletter / CTA Section */}
      <section className="py-32 bg-black text-white px-4 sm:px-8 lg:px-16 text-center">
        <motion.div
          initial={{ opacity: 0, scale: 0.95 }}
          whileInView={{ opacity: 1, scale: 1 }}
          viewport={{ once: true }}
          className="max-w-4xl mx-auto"
        >
          <h2 className="text-5xl sm:text-8xl font-display uppercase tracking-tighter mb-8">Join the Inner Circle</h2>
          <p className="text-white/60 text-lg sm:text-xl mb-12 max-w-2xl mx-auto font-light">
            Subscribe to receive early access to new collections, exclusive events, and editorial content.
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-4">
            <input 
              type="email" 
              placeholder="YOUR@EMAIL.COM" 
              className="w-full sm:w-96 bg-transparent border-b border-white/30 py-4 text-center focus:outline-none focus:border-white transition-colors uppercase tracking-widest text-sm"
            />
            <button className="w-full sm:w-auto px-12 py-4 bg-white text-black font-bold uppercase tracking-widest text-sm rounded-full hover:bg-gray-200 transition-colors">
              Subscribe
            </button>
          </div>
        </motion.div>
      </section>
    </div>
  );
}
