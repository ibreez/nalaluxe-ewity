import { useEffect, useState, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { doc, getDoc, collection, query, limit, getDocs, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import { useDispatch, useSelector } from 'react-redux';
import { addToCart } from '../redux/slices/cartSlice';
import { addToWishlistAsync, removeFromWishlistAsync } from '../redux/slices/wishlistSlice';
import { RootState } from '../redux/store';
import { motion, AnimatePresence } from 'motion/react';
import { ChevronLeft, ShoppingBag, Star, ShieldCheck, Truck, ChevronDown, ChevronUp, Minus, Plus, Heart } from 'lucide-react';
import ReviewSection from '../components/ReviewSection';
import Breadcrumbs from '../components/Breadcrumbs';

import { Product, Category, ProductImage } from '../types';
import {
  evaluateProductAvailability,
  evaluateVariantAvailability,
  getAllProductImages,
  getProductImageUrl,
  getVariantImageUrl,
  isProductVisibleOnStorefront,
} from '../utils/productUtils';
import {
  FALLBACK_DEFAULT_PRODUCT_IMAGE,
  useStorefrontSettings,
} from '../context/StorefrontSettingsContext';

const Accordion = ({ title, children }: { title: string; children: React.ReactNode }) => {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <div className="border-b-[0.5px] border-black/10">
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="w-full py-8 flex justify-between items-center text-[11px] font-light uppercase tracking-[0.3em] text-luxury-ink hover:text-luxury-gold transition-colors"
      >
        <span>{title}</span>
        <motion.div
          animate={{ rotate: isOpen ? 45 : 0 }}
          transition={{ duration: 0.3 }}
        >
          <Plus size={14} strokeWidth={1} />
        </motion.div>
      </button>
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.3, ease: 'easeInOut' }}
            className="overflow-hidden"
          >
            <div className="pb-8 text-slate-500 text-[11px] leading-relaxed font-light">
              {children}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default function ProductDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const { user } = useSelector((state: RootState) => state.auth);
  const { items: wishlistItems } = useSelector((state: RootState) => state.wishlist);
  const [product, setProduct] = useState<Product | null>(null);
  const [categoryName, setCategoryName] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [selectedAttributes, setSelectedAttributes] = useState<Record<string, string>>({});
  const [activeImage, setActiveImage] = useState(0);
  const [isAcquired, setIsAcquired] = useState(false);
  const [relatedProducts, setRelatedProducts] = useState<Product[]>([]);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const { defaultProductImageUrl } = useStorefrontSettings();
  const safeDefaultImage =
    !failedImages[defaultProductImageUrl] && defaultProductImageUrl
      ? defaultProductImageUrl
      : FALLBACK_DEFAULT_PRODUCT_IMAGE;

  useEffect(() => {
    setFailedImages({});
  }, [id]);

  const selectedVariant = useMemo(() => {
    if (!product?.variants || Object.keys(selectedAttributes).length === 0) return null;
    return product.variants.find(v => 
      v.attributes && Object.entries(selectedAttributes).every(([key, val]) => v.attributes[key] === val)
    );
  }, [product?.variants, selectedAttributes]);

  const galleryImages = useMemo(() => {
    if (!product) return [] as { url: string; color?: string | null; variantId?: string | null }[];
    const all = getAllProductImages(product, { exclude: failedImages });
    if (all.length === 0) return [];

    // Prioritize matching variant image first when user switches variant / color
    const preferredVariantUrl = getVariantImageUrl(product, selectedVariant, selectedAttributes);
    if (preferredVariantUrl && !failedImages[preferredVariantUrl]) {
      const matchIdx = all.findIndex((img) => img.url === preferredVariantUrl);
      if (matchIdx > 0) {
        return [all[matchIdx], ...all.slice(0, matchIdx), ...all.slice(matchIdx + 1)];
      }
    }
    return all;
  }, [product, failedImages, selectedVariant, selectedAttributes]);

  const currentPrice = selectedVariant?.price || product?.salePrice || product?.price || 0;
  const availability = selectedVariant
    ? evaluateVariantAvailability(product, selectedVariant, 1)
    : evaluateProductAvailability(product, 1);
  const isOutOfStock = !availability.purchasable;
  const unavailableLabel =
    availability.status === 'out_of_stock' ? 'Out of Stock' : 'Currently Unavailable';

  useEffect(() => {
    if (product?.attributes) {
      setSelectedAttributes(prev => {
        const next: Record<string, string> = {};
        let changed = false;
        product.attributes!.forEach(attr => {
          if (attr.values.length > 0) {
            const existing = prev[attr.name];
            const stillValid = existing && attr.values.some(v => v.name === existing);
            next[attr.name] = stillValid ? existing : attr.values[0].name;
            if (next[attr.name] !== existing) changed = true;
          }
        });
        if (!changed && Object.keys(prev).length === Object.keys(next).length) {
          return prev;
        }
        return next;
      });
    }
  }, [product?.attributes]);

  useEffect(() => {
    if (!id) {
      setLoading(false);
      return;
    }

    const docRef = doc(db, 'products', id.trim());
    let lastCategoryId = '';
    let active = true;

    const unsubscribe = onSnapshot(
      docRef,
      async (snapshot) => {
        if (!active) return;
        if (snapshot.exists()) {
          const productData = { id: snapshot.id, ...snapshot.data() } as Product;
          setProduct(productData);

          if (productData.category && productData.category !== lastCategoryId) {
            lastCategoryId = productData.category;
            try {
              const catSnap = await getDoc(doc(db, 'categories', productData.category));
              if (!active) return;
              setCategoryName(catSnap.exists() ? (catSnap.data() as Category).name : productData.category);
            } catch {
              if (active) setCategoryName(productData.category);
            }
          }
        } else {
          setProduct(null);
        }
        setLoading(false);
      },
      (error) => {
        console.error("Error listening to product:", error);
        if (active) setLoading(false);
      }
    );

    return () => {
      active = false;
      unsubscribe();
    };
  }, [id]);

  useEffect(() => {
    const fetchRelated = async () => {
      if (!product) return;
      try {
        if (product.relatedProductIds && product.relatedProductIds.length > 0) {
          const products: Product[] = [];
          for (const rid of product.relatedProductIds) {
            const rSnap = await getDoc(doc(db, 'products', rid));
            if (rSnap.exists()) {
              const candidate = { id: rSnap.id, ...rSnap.data() } as Product;
              if (isProductVisibleOnStorefront(candidate)) {
                products.push(candidate);
              }
            }
          }
          setRelatedProducts(products);
        } else {
          // Fallback: fetch products from different categories
          const q = query(
            collection(db, 'products'),
            limit(10)
          );
          const qSnap = await getDocs(q);
          const products = qSnap.docs
            .map(doc => ({ id: doc.id, ...doc.data() } as Product))
            .filter(p => p.id !== product.id && p.category !== product.category && isProductVisibleOnStorefront(p))
            .slice(0, 3);
          setRelatedProducts(products);
        }
      } catch (error) {
        console.error("Error fetching related products:", error);
      }
    };
    if (product?.id) fetchRelated();
  }, [product?.id, product?.category]);

  const handleAddToCart = () => {
    if (!product || isOutOfStock) return;
    
    const variantData: Record<string, any> = { ...selectedAttributes };
    if (selectedVariant?.sku) {
      variantData.sku = selectedVariant.sku;
    }

    dispatch(addToCart({
      id: product.id,
      name: product.name,
      price: currentPrice,
      quantity: 1,
      image: getVariantImageUrl(product, selectedVariant, selectedAttributes) || safeDefaultImage,
      variant: Object.keys(variantData).length > 0 ? variantData : undefined
    }));

    setIsAcquired(true);
    setTimeout(() => setIsAcquired(false), 2000);
  };

  const handleWishlist = () => {
    if (!product || !user) return;
    
    const isWishlisted = wishlistItems.some(i => i.id === product.id);
    const item = {
      id: product.id,
      name: product.name,
      price: product.salePrice || product.price,
      image: getProductImageUrl(product) || safeDefaultImage
    };

    if (isWishlisted) {
      dispatch(removeFromWishlistAsync({ userId: user.uid, item }) as any);
    } else {
      dispatch(addToWishlistAsync({ userId: user.uid, item }) as any);
    }
  };

  if (loading) return (
    <div className="h-screen flex items-center justify-center bg-luxury-bg">
      <div className="w-8 h-8 border border-black/5 border-t-black rounded-full animate-spin" />
    </div>
  );
  


  if (!product) return (
    <div className="h-screen flex flex-col items-center justify-center bg-luxury-bg space-y-8">
      <p className="text-slate-400 font-serif italic">The piece could not be located.</p>
      <button onClick={() => navigate('/products')} className="text-[10px] font-bold uppercase tracking-[0.3em] border-b border-black pb-2">Return to Collection</button>
    </div>
  );

  if (!evaluateProductAvailability(product, 1).visibleOnStorefront) return (
    <div className="h-screen flex flex-col items-center justify-center bg-luxury-bg space-y-8 px-6 text-center">
      <p className="text-slate-500 font-serif italic text-lg">
        This piece is currently unavailable for online purchase.
      </p>
      <button
        onClick={() => navigate('/products')}
        className="text-[10px] font-bold uppercase tracking-[0.3em] border-b border-black pb-2"
      >
        Return to Collection
      </button>
    </div>
  );

  return (
    <div className="bg-luxury-bg min-h-screen selection:bg-luxury-gold selection:text-white pb-24 lg:pb-0 font-sans">
      {/* Editorial Header */}
      <div className="max-w-[1800px] mx-auto px-6 lg:px-12 py-8 flex justify-between items-center border-b border-black/5">
        <button onClick={() => navigate(-1)} className="text-[10px] uppercase tracking-[0.3em] flex items-center gap-2 group">
          <ChevronLeft size={14} className="group-hover:-translate-x-1 transition-transform" />
          Back
        </button>
        <div className="text-[11px] uppercase tracking-[0.4em] font-light">
          NalaLuxe <span className="font-serif italic lowercase tracking-normal ml-1">Atelier</span>
        </div>
        <div className="w-12" /> {/* Spacer */}
      </div>

      <div className="max-w-[1800px] mx-auto px-6 lg:px-12 py-12 lg:py-24">
        {/* Breadcrumbs Section */}
        <div className="mb-12">
          <Breadcrumbs 
            items={[
              { label: 'Home', path: '/' },
              { label: 'Collection', path: '/products' },
              { label: categoryName || 'Piece', path: `/products?category=${product.category}`, isCurrent: false },
              { label: product.name, path: `/product/${product.id}`, isCurrent: true }
            ]}
          />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 lg:gap-24">
          {/* Left Column: Film-Strip Gallery */}
          <div className="lg:col-span-7 space-y-12">
            <div className="grid grid-cols-1 gap-12">
              {galleryImages.length > 0 ? (
                galleryImages.map((img, i) => (
                  <div key={`${img.url}-${i}`} className="relative group overflow-hidden bg-white">
                    <motion.div
                      initial={{ opacity: i === 0 ? 1 : 0 }}
                      animate={{ opacity: 1 }}
                      transition={{ duration: 0.6 }}
                      className="relative aspect-[3/4]"
                    >
                      <img
                        src={img.url}
                        alt={product.name}
                        className="w-full h-full object-cover transition-transform duration-[2s] group-hover:scale-105"
                        referrerPolicy="no-referrer"
                        loading={i === 0 ? 'eager' : 'lazy'}
                        onError={() => {
                          setFailedImages((prev) =>
                            prev[img.url] ? prev : { ...prev, [img.url]: true }
                          );
                        }}
                      />
                      <div className="absolute top-8 left-8 text-[10px] font-mono text-white/50 mix-blend-difference">
                        FRAME_0{i + 1}
                      </div>
                      {i === 0 && (
                        <div className="absolute top-1/2 -right-8 -translate-y-1/2 rotate-90 origin-right whitespace-nowrap text-[9px] uppercase tracking-[0.5em] text-black/20 font-light pointer-events-none">
                          Spring / Summer 2026 Collection
                        </div>
                      )}
                    </motion.div>
                  </div>
                ))
              ) : (
                <div className="relative group overflow-hidden bg-white">
                  <div className="relative aspect-[3/4]">
                    <img
                      src={safeDefaultImage}
                      alt={product.name}
                      className="w-full h-full object-cover"
                      referrerPolicy="no-referrer"
                      onError={() => {
                        if (safeDefaultImage !== FALLBACK_DEFAULT_PRODUCT_IMAGE) {
                          setFailedImages((prev) =>
                            prev[safeDefaultImage]
                              ? prev
                              : { ...prev, [safeDefaultImage]: true }
                          );
                        }
                      }}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Refined Info */}
          <div className="lg:col-span-5">
            <div className="sticky top-24 space-y-12 max-w-md">
              {/* Product Identity */}
              <section className="space-y-6">
                <div className="flex items-center gap-3">
                  <span className="text-[10px] uppercase tracking-[0.3em] text-luxury-gold font-semibold">{categoryName}</span>
                  <div className="h-px w-8 bg-luxury-gold/30" />
                  <span className="text-[10px] font-serif italic text-slate-400 lowercase">
                    {availability.purchasable
                      ? 'Available for immediate delivery'
                      : unavailableLabel}
                  </span>
                </div>
                
                <h1 className="text-4xl sm:text-6xl font-light tracking-tight text-luxury-ink leading-[1.1] font-sans uppercase">
                  {product.name}
                </h1>

                <div className="flex items-baseline gap-4">
                  <span className="text-2xl font-light">MVR {currentPrice.toLocaleString()}</span>
                  {product.salePrice && (
                    <span className="text-sm text-slate-300 line-through font-light italic">MVR {product.price.toLocaleString()}</span>
                  )}
                </div>

                <p className="text-sm text-slate-500 font-serif italic leading-relaxed">
                  {product.description || "An exercise in restraint and material excellence. This piece represents the pinnacle of our seasonal exploration into form and function."}
                </p>
              </section>

              {/* Refined Selectors */}
              <section className="space-y-10">
                {product.attributes?.map(attr => (
                  <div key={attr.name} className="space-y-6">
                    <div className="flex justify-between items-baseline border-b border-black/5 pb-2">
                      <span className="text-[10px] uppercase tracking-[0.3em] text-slate-400 font-bold">{attr.name}</span>
                      <span className="text-[11px] font-light text-luxury-ink">
                        {selectedAttributes[attr.name] || `Select ${attr.name}`}
                      </span>
                    </div>
                    
                    {attr.name.toLowerCase() === 'color' ? (
                      <div className="space-y-3">
                        {attr.values.map(val => (
                          <button
                            key={val.name}
                            onClick={() => setSelectedAttributes(prev => ({ ...prev, [attr.name]: val.name }))}
                            className="w-full flex items-center justify-between group py-1"
                          >
                            <div className="flex items-center gap-4">
                              <div 
                                className={`w-3 h-3 transition-all duration-500 ${selectedAttributes[attr.name] === val.name ? 'scale-125 rounded-none' : 'rounded-full opacity-40'}`}
                                style={{ backgroundColor: val.hex || '#ccc' }}
                              />
                              <span className={`text-[11px] uppercase tracking-widest transition-all duration-500 ${selectedAttributes[attr.name] === val.name ? 'translate-x-2 font-semibold' : 'text-slate-400 group-hover:text-luxury-ink'}`}>
                                {val.name}
                              </span>
                            </div>
                            <span className="text-[9px] uppercase tracking-widest text-slate-300 opacity-0 group-hover:opacity-100 transition-opacity">
                              {(() => {
                                if (!product.variants || product.variants.length === 0) {
                                  return availability.purchasable ? 'In Stock' : unavailableLabel;
                                }
                                const matchingVariants = product.variants.filter(
                                  (v) => v.attributes?.[attr.name] === val.name
                                );
                                if (matchingVariants.length === 0) return unavailableLabel;
                                const anyAvailable = matchingVariants.some(
                                  (v) => evaluateVariantAvailability(product, v, 1).purchasable
                                );
                                return anyAvailable ? 'In Stock' : 'Out of Stock';
                              })()}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-x-8 gap-y-4">
                        {attr.values.map(val => (
                          <button
                            key={val.name}
                            onClick={() => setSelectedAttributes(prev => ({ ...prev, [attr.name]: val.name }))}
                            className={`text-[11px] uppercase tracking-[0.2em] transition-all duration-500 ${selectedAttributes[attr.name] === val.name ? 'text-black font-bold scale-110' : 'text-slate-300 hover:text-slate-500'}`}
                          >
                            {val.name}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </section>

              {/* Luxury CTA */}
              <section className="space-y-6 pt-8">
                <div className="flex gap-4">
                  <motion.button
                    whileHover={{ letterSpacing: '0.4em' }}
                    onClick={handleAddToCart}
                    disabled={isOutOfStock}
                    className={`flex-1 py-6 text-[11px] uppercase tracking-[0.2em] transition-all duration-700 ${
                      isOutOfStock 
                        ? 'bg-slate-100 text-slate-400 cursor-not-allowed' 
                        : isAcquired 
                          ? 'bg-luxury-gold text-white' 
                          : 'bg-black text-white hover:bg-luxury-gold'
                    }`}
                  >
                    {isOutOfStock ? unavailableLabel : isAcquired ? 'Confirmed' : 'Acquire this piece'}
                  </motion.button>
                  <button
                    onClick={handleWishlist}
                    className={`w-20 flex items-center justify-center border border-black/5 transition-all duration-700 ${
                      wishlistItems.some(i => i.id === product.id) 
                        ? 'bg-red-50 text-red-500 border-red-100' 
                        : 'hover:bg-black hover:text-white'
                    }`}
                  >
                    <Heart size={18} fill={wishlistItems.some(i => i.id === product.id) ? "currentColor" : "none"} />
                  </button>
                </div>
              </section>

              {/* Provenance Table */}
              {(product.provenance?.craftedIn || product.provenance?.delivery || product.provenance?.returns || product.provenance?.authenticity) && (
                <section className="pt-12">
                  <div className="grid grid-cols-2 gap-y-6 py-10 border-t border-b border-black/5">
                    {product.provenance?.craftedIn && (
                      <>
                        <div className="text-[10px] uppercase tracking-[0.3em] text-slate-400 font-bold">Crafted in</div>
                        <div className="text-[11px] font-light text-right">{product.provenance.craftedIn}</div>
                      </>
                    )}
                    
                    {product.provenance?.delivery && (
                      <>
                        <div className="text-[10px] uppercase tracking-[0.3em] text-slate-400 font-bold">Delivery</div>
                        <div className="text-[11px] font-light text-right">{product.provenance.delivery}</div>
                      </>
                    )}
                    
                    {product.provenance?.returns && (
                      <>
                        <div className="text-[10px] uppercase tracking-[0.3em] text-slate-400 font-bold">Returns</div>
                        <div className="text-[11px] font-light text-right">{product.provenance.returns}</div>
                      </>
                    )}
                    
                    {product.provenance?.authenticity && (
                      <>
                        <div className="text-[10px] uppercase tracking-[0.3em] text-slate-400 font-bold">Authenticity</div>
                        <div className="text-[11px] font-light text-right">{product.provenance.authenticity}</div>
                      </>
                    )}
                  </div>
                </section>
              )}

              {/* Atelier Archive Accordion */}
              {(product.atelierArchive?.technicalSpecs || product.atelierArchive?.careInstructions) && (
                <section className="pt-4">
                  <Accordion title="Atelier Archive">
                    <div className="space-y-6">
                      {product.atelierArchive?.technicalSpecs && (
                        <div className="space-y-2">
                          <p className="text-[10px] uppercase tracking-[0.2em] font-bold text-luxury-ink">Technical Specifications</p>
                          <p className="text-[11px] leading-relaxed">
                            {product.atelierArchive.technicalSpecs}
                          </p>
                        </div>
                      )}
                      {product.atelierArchive?.careInstructions && (
                        <div className="space-y-2">
                          <p className="text-[10px] uppercase tracking-[0.2em] font-bold text-luxury-ink">Care Instructions</p>
                          <p className="text-[11px] leading-relaxed">
                            {product.atelierArchive.careInstructions}
                          </p>
                        </div>
                      )}
                    </div>
                  </Accordion>
                </section>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Complete the Silhouette Section */}
      {relatedProducts.length > 0 && (
        <section className="max-w-[1800px] mx-auto px-6 lg:px-12 py-24 lg:py-48 border-t border-black/5">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 lg:gap-24">
            <div className="lg:col-span-4 space-y-8">
              <div className="space-y-4">
                <h2 className="text-4xl lg:text-6xl font-light tracking-tight text-luxury-ink leading-[1.1] font-sans uppercase">
                  Complete the <br />
                  <span className="font-serif italic lowercase tracking-normal">Silhouette</span>
                </h2>
                <p className="text-sm text-slate-500 font-serif italic leading-relaxed max-w-xs">
                  A curated selection of pieces designed to complement the aesthetic of your selection.
                </p>
              </div>
              <div className="h-px w-12 bg-luxury-gold" />
            </div>
            <div className="lg:col-span-8">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-12 lg:gap-24">
                {relatedProducts.map((p, i) => (
                  <div key={p.id} className="space-y-6 group cursor-pointer" onClick={() => {
                    navigate(`/product/${p.id}`);
                    window.scrollTo(0, 0);
                  }}>
                    <div className="relative aspect-[3/4] overflow-hidden bg-white">
                      {getProductImageUrl(p) && !failedImages[getProductImageUrl(p)] ? (
                        <img 
                          src={getProductImageUrl(p)} 
                          alt={p.name} 
                          className="w-full h-full object-cover transition-transform duration-[2s] group-hover:scale-105"
                          referrerPolicy="no-referrer"
                          loading="lazy"
                          onError={() => {
                            const url = getProductImageUrl(p);
                            if (url) {
                              setFailedImages((prev) =>
                                prev[url] ? prev : { ...prev, [url]: true }
                              );
                            }
                          }}
                        />
                      ) : (
                        <img
                          src={safeDefaultImage}
                          alt={p.name}
                          className="w-full h-full object-cover transition-transform duration-[2s] group-hover:scale-105"
                          referrerPolicy="no-referrer"
                          loading="lazy"
                          onError={() => {
                            if (safeDefaultImage !== FALLBACK_DEFAULT_PRODUCT_IMAGE) {
                              setFailedImages((prev) =>
                                prev[safeDefaultImage]
                                  ? prev
                                  : { ...prev, [safeDefaultImage]: true }
                              );
                            }
                          }}
                        />
                      )}
                      <div className="absolute top-6 left-6 text-[9px] font-mono text-black/30">
                        LOOK_0{i + 1}
                      </div>
                    </div>
                    <div className="space-y-2">
                      <h3 className="text-[11px] uppercase tracking-[0.3em] font-bold text-luxury-ink">{p.name}</h3>
                      <p className="text-[10px] font-light text-slate-400">MVR {p.price.toLocaleString()}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Pull Quote Section */}
      <section className="bg-luxury-ink py-32 lg:py-48 overflow-hidden relative">
        <div className="absolute inset-0 opacity-[0.04] pointer-events-none bg-[url('https://www.transparenttextures.com/patterns/paper-fibers.png')]" />
        <div 
          className="absolute inset-0 opacity-[0.03] pointer-events-none mix-blend-overlay"
          style={{ 
            backgroundImage: `url("data:image/svg+xml,%3Csvg viewBox='0 0 200 200' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='noiseFilter'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.65' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23noiseFilter)'/%3E%3C/svg%3E")` 
          }} 
        />
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-[30rem] font-serif text-white/[0.03] pointer-events-none select-none">
          &ldquo;
        </div>
        <div className="max-w-4xl mx-auto px-6 text-center relative z-10">
          <motion.p 
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            className="text-2xl lg:text-4xl font-serif italic text-white/90 leading-relaxed"
          >
            &ldquo;Luxury is not the opposite of poverty, but the opposite of vulgarity. This collection is a tribute to the quiet confidence of the modern individual.&rdquo;
          </motion.p>
          <div className="mt-12 h-px w-12 bg-luxury-gold mx-auto" />
          <p className="mt-8 text-[10px] uppercase tracking-[0.5em] text-luxury-gold font-bold">The NalaLuxe Philosophy</p>
        </div>
      </section>

      {/* Reviews Section */}
      <div className="max-w-[1800px] mx-auto">
        <ReviewSection productId={product.id} />
      </div>

      {/* Mobile Sticky Bottom CTA */}
      <div className="lg:hidden fixed bottom-0 left-0 right-0 bg-white/90 backdrop-blur-xl border-t border-black/5 p-6 z-50">
        <button
          onClick={handleAddToCart}
          disabled={isOutOfStock}
          className={`w-full py-5 text-[11px] uppercase tracking-[0.3em] transition-all duration-700 ${isOutOfStock ? 'bg-slate-100 text-slate-400' : 'bg-black text-white active:bg-luxury-gold'}`}
        >
          {isOutOfStock ? unavailableLabel : 'Acquire Piece'}
        </button>
      </div>
    </div>
  );
}
