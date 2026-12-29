import { useEffect, useMemo, useState } from 'react';
import { collection, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import { Link, useSearchParams } from 'react-router-dom';
import { motion, AnimatePresence } from 'motion/react';
import { Search, SlidersHorizontal, Heart, ShoppingCart, Plus, Filter, ArrowUpDown, ShieldCheck, Truck, Check, X, Package } from 'lucide-react';
import { useDispatch, useSelector } from 'react-redux';
import { addToCart } from '../redux/slices/cartSlice';
import { addToWishlistAsync, removeFromWishlistAsync } from '../redux/slices/wishlistSlice';
import { RootState } from '../redux/store';
import BannerDisplay from '../components/BannerDisplay';
import Breadcrumbs from '../components/Breadcrumbs';

import { Product, Category } from '../types';
import {
  evaluateProductAvailability,
  getProductImageUrl,
  isProductVisibleOnStorefront,
} from '../utils/productUtils';
import {
  FALLBACK_DEFAULT_PRODUCT_IMAGE,
  useStorefrontSettings,
} from '../context/StorefrontSettingsContext';

export default function ProductsPage() {
  const { defaultProductImageUrl } = useStorefrontSettings();
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const safeDefaultImage =
    defaultProductImageUrl && !failedImages[defaultProductImageUrl]
      ? defaultProductImageUrl
      : FALLBACK_DEFAULT_PRODUCT_IMAGE;
  const markImageFailed = (url: string) => {
    if (!url) return;
    setFailedImages((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };
  const [allProducts, setAllProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchParams, setSearchParams] = useSearchParams();
  const [category, setCategory] = useState(searchParams.get('category') || 'All');
  const [categories, setCategories] = useState<Category[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [priceRange, setPriceRange] = useState<[number, number]>([0, 10000]);
  const [sortBy, setSortBy] = useState(searchParams.get('sort') || 'newest');
  const [isFilterMenuOpen, setIsFilterMenuOpen] = useState(false);
  const [suggestedProducts, setSuggestedProducts] = useState<Product[]>([]);
  const [suggestedCategories, setSuggestedCategories] = useState<string[]>([]);
  const dispatch = useDispatch();
  const { user } = useSelector((state: RootState) => state.auth);
  const { items: wishlistItems } = useSelector((state: RootState) => state.wishlist);

  useEffect(() => {
    const urlCategory = searchParams.get('category') || 'All';
    setCategory(urlCategory);
  }, [searchParams]);

  useEffect(() => {
    const unsubCategories = onSnapshot(
      collection(db, 'categories'),
      (snapshot) => {
        const catData = snapshot.docs.map(doc => ({
          id: doc.id,
          ...doc.data()
        } as Category));
        setCategories(catData);
      },
      (error) => {
        console.error("Error listening to categories:", error);
      }
    );

    const unsubProducts = onSnapshot(
      collection(db, 'products'),
      (snapshot) => {
        const data = snapshot.docs.map(doc => ({ id: doc.id, ...(doc.data() as any) } as Product));
        setAllProducts(data);
        setLoading(false);
      },
      (error) => {
        console.error("Error listening to products:", error);
        setLoading(false);
      }
    );

    return () => {
      unsubCategories();
      unsubProducts();
    };
  }, []);

  const isTrendingParam = searchParams.get('isTrending');
  const sortParam = searchParams.get('sort') || 'newest';

  const products = useMemo(() => {
    // Exclude inactive, online-disabled, and unverified Ewity products from the public storefront.
    // Online-enabled out-of-stock products remain visible with purchase disabled.
    let productsData = allProducts.filter((p) => isProductVisibleOnStorefront(p));

    if (category !== 'All') {
      const selectedCat = categories.find(c => c.id === category || c.name === category);
      if (selectedCat) {
        const getAllChildIds = (parentId: string): string[] => {
          const children = categories.filter(c => c.parentId === parentId);
          let ids = children.map(c => c.id);
          children.forEach(c => {
            ids = [...ids, ...getAllChildIds(c.id)];
          });
          return ids;
        };

        const allRelevantCatIds = [selectedCat.id, ...getAllChildIds(selectedCat.id)];
        productsData = productsData.filter(p => allRelevantCatIds.includes(p.category));
      }
    }

    if (isTrendingParam === 'true') {
      productsData = productsData.filter(p => p.isTrending === true);
    }

    if (sortParam === 'newest') {
      productsData = [...productsData].sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
    } else if (sortParam === 'price-low') {
      productsData = [...productsData].sort((a, b) => (a.salePrice || a.price) - (b.salePrice || b.price));
    } else if (sortParam === 'price-high') {
      productsData = [...productsData].sort((a, b) => (b.salePrice || b.price) - (a.salePrice || a.price));
    }

    return productsData;
  }, [allProducts, categories, category, isTrendingParam, sortParam]);

  useEffect(() => {
    if (searchTerm.length > 1) {
      const q = searchTerm.toLowerCase();
      const filteredSuggestions = allProducts
        .filter(p =>
          isProductVisibleOnStorefront(p) &&
          (p.name.toLowerCase().includes(q) || p.description?.toLowerCase().includes(q))
        )
        .slice(0, 5);
      setSuggestedProducts(filteredSuggestions);

      const filteredCategories = categories
        .filter(c => c.name.toLowerCase().includes(q))
        .slice(0, 5);
      setSuggestedCategories(filteredCategories.map(c => c.id));
    } else {
      setSuggestedProducts([]);
      setSuggestedCategories([]);
    }
  }, [searchTerm, allProducts, categories]);

  const handleCategoryChange = (catId: string) => {
    if (catId === 'All') {
      searchParams.delete('category');
    } else {
      searchParams.set('category', catId);
    }
    setSearchParams(searchParams);
  };

  const getCategoryName = (id: string) => {
    if (id === 'All') return 'The Collection';
    const cat = categories.find(c => c.id === id || c.name === id);
    if (!cat) return id;
    return cat.name === 'Footware' ? 'Footwear' : cat.name;
  };

  const getBreadcrumbs = () => {
    if (category === 'All') return null;
    const crumbs: Category[] = [];
    let current = categories.find(c => c.id === category || c.name === category);
    while (current) {
      crumbs.unshift(current);
      current = categories.find(c => c.id === current?.parentId);
    }
    return crumbs;
  };

  const breadcrumbs = getBreadcrumbs();

  const renderCategoryList = (parentId: string | null = null, level = 0) => {
    const filtered = categories.filter(c => (c.parentId || null) === parentId);
    if (filtered.length === 0) return null;

    return (
      <div className={`flex flex-col space-y-1 ${level > 0 ? 'ml-4 mt-1' : ''}`}>
        {filtered.map(cat => (
          <div key={cat.id}>
            <button 
              onClick={() => handleCategoryChange(cat.id)}
              className={`group relative w-full px-4 py-1.5 text-[11px] font-montserrat font-semibold tracking-widest transition-all text-left ${
                category === cat.id || category === cat.name
                  ? 'text-black' 
                  : 'text-slate-400 hover:text-black'
              }`}
            >
              {cat.name === 'Footware' ? 'Footwear' : cat.name}
              {(category === cat.id || category === cat.name) && (
                <motion.div 
                  layoutId="active-cat"
                  className="absolute left-0 w-0.5 h-3 bg-black rounded-full my-auto inset-y-0"
                />
              )}
            </button>
            {renderCategoryList(cat.id, level + 1)}
          </div>
        ))}
      </div>
    );
  };

  const handleSortChange = (sort: string) => {
    setSortBy(sort);
    searchParams.set('sort', sort);
    setSearchParams(searchParams);
  };

  const handleAddToCart = (e: React.MouseEvent, product: Product) => {
    e.preventDefault();
    e.stopPropagation();
    if (!evaluateProductAvailability(product, 1).purchasable) {
      return;
    }
    dispatch(addToCart({
      id: product.id,
      name: product.name,
      price: product.salePrice || product.price,
      quantity: 1,
      image: getProductImageUrl(product) || defaultProductImageUrl
    }));
  };

  const handleWishlist = (e: React.MouseEvent, product: Product) => {
    e.preventDefault();
    e.stopPropagation();
    if (!user) {
      // Show login prompt or redirect
      return;
    }

    const isWishlisted = wishlistItems.some(i => i.id === product.id);
    const item = {
      id: product.id,
      name: product.name,
      price: product.salePrice || product.price,
      image: getProductImageUrl(product) || defaultProductImageUrl
    };

    if (isWishlisted) {
      dispatch(removeFromWishlistAsync({ userId: user.uid, item }) as any);
    } else {
      dispatch(addToWishlistAsync({ userId: user.uid, item }) as any);
    }
  };

  const filteredProducts = products.filter(p => {
    const currentPrice = p.salePrice || p.price;
    const matchesPrice = currentPrice >= priceRange[0] && currentPrice <= priceRange[1];
    const matchesSearch = p.name.toLowerCase().includes(searchTerm.toLowerCase()) || 
                         p.description?.toLowerCase().includes(searchTerm.toLowerCase());
    
    // Also check URL search param if local search is empty
    const urlSearch = searchParams.get('search');
    if (urlSearch && !searchTerm) {
      return (p.name.toLowerCase().includes(urlSearch.toLowerCase()) || 
             p.description?.toLowerCase().includes(urlSearch.toLowerCase())) && matchesPrice;
    }
    
    return matchesSearch && matchesPrice;
  });

  const getDeliveryDate = () => {
    const date = new Date();
    date.setDate(date.getDate() + 7);
    const day = date.getDate();
    const month = date.toLocaleString('en-GB', { month: 'short' });
    const suffix = (day % 10 === 1 && day !== 11) ? 'st' : (day % 10 === 2 && day !== 12) ? 'nd' : (day % 10 === 3 && day !== 13) ? 'rd' : 'th';
    return `${month} ${day}${suffix}`;
  };

  const RotatingBadges = ({ deliveryDate }: { deliveryDate: string }) => {
    const [index, setIndex] = useState(0);
    const badges = [
      { icon: <ShieldCheck size={10} className="text-slate-400" />, text: "Secured transaction" },
      { icon: <Truck size={10} className="text-slate-400" />, text: <span>Get it by <span className="text-black font-bold">{deliveryDate}</span></span> },
      { icon: <Package size={10} className="text-slate-400" />, text: "Free Delivery" },
    ];

    useEffect(() => {
      const timer = setInterval(() => {
        setIndex((prev) => (prev + 1) % badges.length);
      }, 3000);
      return () => clearInterval(timer);
    }, [badges.length]);

    return (
      <div className="h-5 overflow-hidden relative">
        <AnimatePresence mode="wait">
          <motion.div
            key={index}
            initial={{ y: 10, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: -10, opacity: 0 }}
            transition={{ duration: 0.5, ease: "easeInOut" }}
            className="flex items-center gap-1.5 text-[9px] text-slate-500 font-medium absolute inset-0"
          >
            <div className="w-4 h-4 rounded-full bg-slate-50 flex items-center justify-center shrink-0">
              {badges[index].icon}
            </div>
            <span className="truncate">{badges[index].text}</span>
          </motion.div>
        </AnimatePresence>
      </div>
    );
  };

  const containerVariants = {
    hidden: { opacity: 0 },
    visible: {
      opacity: 1,
      transition: {
        staggerChildren: 0.1
      }
    }
  };

  const itemVariants = {
    hidden: { opacity: 0, y: 20 },
    visible: { opacity: 1, y: 0, transition: { duration: 0.5, ease: "easeOut" as any } }
  };

  return (
    <div className="max-w-7xl mx-auto px-2 sm:px-8 lg:px-12 py-8 sm:py-12 bg-[#f4f4f4] min-h-screen pb-24 sm:pb-12">
      <BannerDisplay placement="category_page" />
      {/* Mobile Category Menu (Horizontal Scroll) */}
      <div className="md:hidden mb-6 -mx-2 px-2 overflow-x-auto no-scrollbar whitespace-nowrap bg-white border-b border-gray-100 sticky top-[52px] z-40 py-3">
        <div className="flex space-x-6 px-4">
          <button
            onClick={() => handleCategoryChange('All')}
            className={`relative text-[11px] font-montserrat font-bold tracking-[0.1em] uppercase transition-all ${
              category === 'All' ? 'text-black' : 'text-gray-400'
            }`}
          >
            All
            {category === 'All' && (
              <motion.div
                layoutId="active-cat-mobile"
                className="absolute -bottom-1 left-0 right-0 h-[2px] bg-black"
              />
            )}
          </button>
          {categories.filter(c => !c.parentId).map(cat => (
            <button
              key={cat.id}
              onClick={() => handleCategoryChange(cat.id)}
              className={`relative text-[11px] font-montserrat font-bold tracking-[0.1em] uppercase transition-all ${
                category === cat.id || category === cat.name ? 'text-black' : 'text-gray-400'
              }`}
            >
              {cat.name === 'Footware' ? 'Footwear' : cat.name}
              {(category === cat.id || category === cat.name) && (
                <motion.div
                  layoutId="active-cat-mobile"
                  className="absolute -bottom-1 left-0 right-0 h-[2px] bg-black"
                />
              )}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col md:flex-row justify-between items-start md:items-center mb-8 sm:mb-12 space-y-6 md:space-y-0 px-2 sm:px-0">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.8, ease: [0.22, 1, 0.36, 1] }}
          className="hidden sm:block"
        >
          {/* Breadcrumbs */}
          {breadcrumbs && (
            <div className="mb-4">
              <Breadcrumbs 
                items={[
                  { label: 'Home', path: '/' },
                  { label: 'Collection', path: '/products' },
                  ...breadcrumbs.map((crumb, idx) => ({
                    label: crumb.name === 'Footware' ? 'Footwear' : crumb.name,
                    path: `/products?category=${crumb.id}`,
                    isCurrent: idx === breadcrumbs.length - 1
                  }))
                ]}
              />
            </div>
          )}
          
          <h1 className="text-4xl sm:text-5xl font-serif italic tracking-tight text-slate-900">
            {getCategoryName(category)}
          </h1>
          <p className="text-slate-400 mt-2 font-montserrat text-[10px] uppercase tracking-[0.2em]">
            {filteredProducts.length} curated pieces
          </p>
        </motion.div>
        
        <div className="flex items-center space-x-4 w-full md:w-auto">
          <div className="relative flex-1 md:w-80">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-300" size={18} strokeWidth={1.5} />
            <input 
              type="text" 
              placeholder="Search collections..." 
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-11 pr-4 py-3 bg-white border border-black/5 rounded-full text-xs font-montserrat tracking-wider focus:outline-none focus:ring-1 focus:ring-black/5 transition-all placeholder:text-slate-300 shadow-sm"
            />
            {/* Suggestions Dropdown */}
            <AnimatePresence>
              {searchTerm.length > 1 && (suggestedProducts.length > 0 || suggestedCategories.length > 0) && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 10 }}
                  className="absolute top-full left-0 right-0 mt-2 bg-white border border-black/5 rounded-2xl shadow-xl z-50 overflow-hidden"
                >
                  {suggestedCategories.length > 0 && (
                    <div className="p-4 border-b border-gray-50">
                      <p className="text-[10px] font-bold text-gray-400 uppercase tracking-[0.2em] mb-2">Categories</p>
                      <div className="space-y-1">
                        {suggestedCategories.map(cat => (
                          <button
                            key={cat}
                            onClick={() => {
                              handleCategoryChange(cat);
                              setSearchTerm('');
                            }}
                            className="block w-full text-left px-2 py-1 text-xs font-semibold hover:bg-gray-50 rounded-lg transition-colors"
                          >
                            {cat === 'Footware' ? 'Footwear' : cat}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {suggestedProducts.length > 0 && (
                    <div className="p-4">
                      <p className="text-[10px] font-bold text-gray-400 uppercase tracking-[0.2em] mb-2">Products</p>
                      <div className="space-y-2">
                        {suggestedProducts.map(product => (
                          <Link
                            key={product.id}
                            to={`/product/${product.id}`}
                            className="flex items-center gap-3 group p-1 hover:bg-gray-50 rounded-xl transition-colors"
                            onClick={() => setSearchTerm('')}
                          >
                            <div className="w-10 h-10 rounded-lg overflow-hidden bg-gray-50 shrink-0">
                              {(() => {
                                const thumbUrl = getProductImageUrl(product);
                                const resolvedThumb =
                                  thumbUrl && !failedImages[thumbUrl] ? thumbUrl : safeDefaultImage;
                                return (
                                  <img
                                    src={resolvedThumb}
                                    alt={product.name}
                                    className="w-full h-full object-cover"
                                    referrerPolicy="no-referrer"
                                    loading="lazy"
                                    onError={() => {
                                      if (resolvedThumb !== FALLBACK_DEFAULT_PRODUCT_IMAGE) {
                                        markImageFailed(resolvedThumb);
                                      }
                                    }}
                                  />
                                );
                              })()}
                            </div>
                            <div>
                              <p className="font-bold text-[11px] group-hover:text-black transition-colors">{product.name}</p>
                              <p className="text-[10px] text-slate-400">MVR {product.price}</p>
                            </div>
                          </Link>
                        ))}
                      </div>
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          <div className="relative hidden sm:block">
            <button 
              onClick={() => setIsFilterMenuOpen(!isFilterMenuOpen)}
              className={`p-3 border border-black/5 rounded-full transition-all shadow-sm ${isFilterMenuOpen ? 'bg-black text-white border-black' : 'bg-white hover:bg-slate-50 text-slate-600'}`}
            >
              <SlidersHorizontal size={18} strokeWidth={1.5} />
            </button>
            
            <AnimatePresence>
              {isFilterMenuOpen && (
                <motion.div
                  initial={{ opacity: 0, y: 10, scale: 0.95 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 10, scale: 0.95 }}
                  className="absolute right-0 mt-4 w-72 bg-white border border-slate-100 shadow-2xl rounded-3xl p-6 z-50"
                >
                  <div className="space-y-6">
                    <div>
                      <h4 className="text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-4">Sort By</h4>
                      <div className="grid grid-cols-1 gap-2">
                        {[
                          { id: 'newest', label: 'Newest Arrivals' },
                          { id: 'popular', label: 'Most Popular' },
                          { id: 'price-low', label: 'Price: Low to High' },
                          { id: 'price-high', label: 'Price: High to Low' },
                        ].map((option) => (
                          <button
                            key={option.id}
                            onClick={() => handleSortChange(option.id)}
                            className={`text-left px-4 py-2 rounded-xl text-sm font-medium transition-colors ${sortBy === option.id ? 'bg-slate-100 text-black' : 'text-slate-500 hover:bg-slate-50'}`}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    
                    <div>
                      <div className="flex justify-between items-center mb-4">
                        <h4 className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Price Range</h4>
                        <span className="text-[10px] font-bold text-black">MVR {priceRange[1]}</span>
                      </div>
                      <input 
                        type="range" 
                        min="0" 
                        max="10000" 
                        step="100"
                        value={priceRange[1]}
                        onChange={(e) => setPriceRange([0, parseInt(e.target.value)])}
                        className="w-full h-1.5 bg-slate-100 rounded-lg appearance-none cursor-pointer accent-black"
                      />
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>

      <div className="flex flex-col md:flex-row gap-12">
        {/* Sidebar Filters (Desktop Only) */}
        <aside className="hidden md:block w-56 space-y-10">
          <div>
            <h3 className="text-[10px] font-montserrat font-bold uppercase tracking-[0.25em] text-slate-400 mb-8">Collections</h3>
            <div className="flex flex-col space-y-2">
              <button 
                onClick={() => handleCategoryChange('All')}
                className={`group relative px-4 py-2 text-xs font-montserrat font-semibold tracking-widest transition-all text-left ${
                  category === 'All' 
                    ? 'text-black' 
                    : 'text-slate-400 hover:text-black'
                }`}
              >
                All Collection
                {category === 'All' && (
                  <motion.div 
                    layoutId="active-cat"
                    className="absolute left-0 w-0.5 h-3 bg-black rounded-full my-auto inset-y-0"
                  />
                )}
              </button>
              {renderCategoryList()}
            </div>
          </div>
        </aside>

        {/* Product Grid */}
        <div className="flex-1">
          {loading ? (
            <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-3 gap-2 sm:gap-x-8 sm:gap-y-16">
              {[1, 2, 3, 4, 5, 6].map(i => (
                <div key={i} className="animate-pulse bg-white rounded-xl p-2 sm:p-0">
                  <div className="bg-slate-100 aspect-[3/4] rounded-lg sm:rounded-sm mb-4" />
                  <div className="h-4 bg-slate-100 rounded-sm w-3/4 mb-3" />
                  <div className="h-4 bg-slate-100 rounded-sm w-1/4" />
                </div>
              ))}
            </div>
          ) : filteredProducts.length > 0 ? (
            <motion.div 
              variants={containerVariants}
              initial="hidden"
              animate="visible"
              key={`${category}-${sortBy}`}
              className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-3 gap-2 sm:gap-x-8 sm:gap-y-16"
            >
              {filteredProducts.map((product) => {
                const discount = product.salePrice ? Math.round(((product.price - product.salePrice) / product.price) * 100) : 0;
                const availability = evaluateProductAvailability(product, 1);
                const isPurchasable = availability.purchasable;
                
                return (
                  <motion.div 
                    key={product.id}
                    variants={itemVariants}
                    style={{ boxShadow: '0px 20px 50px rgba(0,0,0,0.05)' }}
                    className="group relative bg-white rounded-2xl overflow-hidden flex flex-col h-full transition-all duration-500 hover:-translate-y-1"
                  >
                    <Link to={`/product/${product.id}`} className="block flex-1 p-2 sm:p-3 pb-0">
                      <div className="relative aspect-[4/5] rounded-xl overflow-hidden bg-slate-50 transition-all duration-500">
                        {(() => {
                          const primaryCandidate = getProductImageUrl(product);
                          const secondaryCandidate = getProductImageUrl(product, 1);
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
                                alt={product.name}
                                className={`object-cover w-full h-full transition-all duration-1000 ${secondaryUrl ? 'group-hover:opacity-0' : 'group-hover:scale-105'}`}
                                referrerPolicy="no-referrer"
                                loading="lazy"
                                onError={() => {
                                  if (primaryUrl !== FALLBACK_DEFAULT_PRODUCT_IMAGE) {
                                    markImageFailed(primaryUrl);
                                  }
                                }}
                              />
                              {secondaryUrl ? (
                                <img
                                  src={secondaryUrl}
                                  alt={`${product.name} alternate`}
                                  className="absolute inset-0 object-cover w-full h-full opacity-0 group-hover:opacity-100 transition-all duration-1000 scale-105 group-hover:scale-100"
                                  referrerPolicy="no-referrer"
                                  loading="lazy"
                                  onError={() => markImageFailed(secondaryUrl)}
                                />
                              ) : null}
                            </>
                          );
                        })()}
                        
                        {/* Heart Icon (Desktop Only) */}
                        <button 
                          onClick={(e) => handleWishlist(e, product)}
                          className={`hidden sm:flex absolute top-4 right-4 p-2.5 bg-white/60 backdrop-blur-md rounded-full transition-all duration-500 transform translate-y-2 group-hover:translate-y-0 shadow-sm z-20 ${
                            wishlistItems.some(i => i.id === product.id) ? 'text-red-500 opacity-100' : 'text-slate-400 hover:text-red-500 opacity-0 group-hover:opacity-100'
                          }`}
                        >
                          <Heart size={16} strokeWidth={1.5} fill={wishlistItems.some(i => i.id === product.id) ? "currentColor" : "none"} />
                        </button>

                        {/* Minimalist Badges (Top Left) */}
                        <div className="absolute top-3 left-3 sm:top-4 sm:left-4 z-10 flex flex-col gap-2">
                          {!isPurchasable && (
                            <span className="text-[7px] sm:text-[8px] font-montserrat font-semibold uppercase tracking-[0.25em] text-red-700 border border-red-200/70 px-2 py-0.5 rounded-full bg-white/90 backdrop-blur-lg shadow-sm">
                              Out of Stock
                            </span>
                          )}
                          {isPurchasable && product.isTrending && !product.salePrice && (
                            <span className="text-[7px] sm:text-[8px] font-montserrat font-medium uppercase tracking-[0.3em] text-slate-700 border border-white/30 px-2 py-0.5 rounded-full bg-white/60 backdrop-blur-lg shadow-sm">
                              Trending
                            </span>
                          )}
                          {product.salePrice && (
                            <span className="text-[7px] sm:text-[8px] font-montserrat font-medium uppercase tracking-[0.3em] text-black border border-white/30 px-2 py-0.5 rounded-full bg-white/60 backdrop-blur-lg shadow-sm">
                              Sale
                            </span>
                          )}
                        </div>

                        {/* Add to Cart Slide-up (Desktop Only) */}
                        <div className="hidden sm:block absolute inset-x-0 bottom-4 px-6 translate-y-12 opacity-0 invisible group-hover:translate-y-0 group-hover:opacity-100 group-hover:visible transition-all duration-700 ease-[0.22, 1, 0.36, 1] z-20">
                          <button
                            type="button"
                            disabled={!isPurchasable}
                            onClick={(e) => handleAddToCart(e, product)}
                            className={`w-full backdrop-blur-md py-3.5 rounded-full font-montserrat font-bold text-[9px] uppercase tracking-[0.3em] flex items-center justify-center gap-2 transition-all shadow-2xl ${
                              isPurchasable
                                ? 'bg-black/90 text-white hover:bg-black'
                                : 'bg-white/90 text-slate-400 border border-slate-200 cursor-not-allowed'
                            }`}
                          >
                            {isPurchasable ? (
                              <>
                                <Plus size={12} strokeWidth={2} />
                                Quick Add
                              </>
                            ) : (
                              'Out of Stock'
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="p-4 sm:p-6 sm:pt-4 space-y-3">
                        <h3 className="text-sm font-montserrat font-normal text-slate-900 line-clamp-2 leading-relaxed h-[2.8em]">{product.name}</h3>
                        
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-3">
                            <div className="flex items-baseline">
                              <span className="text-slate-400 font-light mr-0.5" style={{ verticalAlign: 'super', fontSize: '0.6em' }}>MVR</span>
                              <span className="text-sm font-montserrat font-light text-slate-500 tracking-tight">
                                {(product.salePrice || product.price).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </span>
                            </div>
                            {product.salePrice && (
                              <span className="text-[9px] font-medium text-slate-400 uppercase tracking-widest">
                                {discount}% OFF
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Mobile Info Badges (Rotating) */}
                        <div className="mt-3 pt-3 border-t border-gray-50 sm:hidden">
                          <RotatingBadges deliveryDate={getDeliveryDate()} />
                        </div>
                      </div>
                    </Link>
                  </motion.div>
                );
              })}
            </motion.div>
          ) : (
            <div className="text-center py-32 bg-white rounded-3xl border border-black/5">
              <div className="max-w-xs mx-auto space-y-6">
                <Search size={40} strokeWidth={1} className="mx-auto text-slate-200" />
                <p className="text-slate-400 font-serif italic text-lg">No pieces found in this collection.</p>
                <button 
                  onClick={() => handleCategoryChange('All')}
                  className="text-[10px] font-montserrat font-bold uppercase tracking-[0.25em] text-black underline underline-offset-8"
                >
                  View All Collection
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Mobile Sticky Bottom Bar */}
      <div className="md:hidden fixed bottom-0 left-0 right-0 bg-white/90 backdrop-blur-md border-t border-black/5 px-6 py-4 z-[60] flex gap-4">
        <button 
          onClick={() => setIsFilterMenuOpen(true)}
          className="flex-1 flex items-center justify-center gap-2 py-3 border border-black/5 rounded-full text-[10px] font-montserrat font-bold uppercase tracking-[0.2em] bg-white shadow-sm active:scale-95 transition-transform"
        >
          <Filter size={14} strokeWidth={1.5} />
          Filters
        </button>
        <button 
          onClick={() => setIsFilterMenuOpen(true)}
          className="flex-1 flex items-center justify-center gap-2 py-3 border border-black/5 rounded-full text-[10px] font-montserrat font-bold uppercase tracking-[0.2em] bg-white shadow-sm active:scale-95 transition-transform"
        >
          <ArrowUpDown size={14} strokeWidth={1.5} />
          Sort By
        </button>
      </div>

      {/* Mobile Filter Overlay */}
      <AnimatePresence>
        {isFilterMenuOpen && (
          <div className="md:hidden">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsFilterMenuOpen(false)}
              className="fixed inset-0 bg-black/40 backdrop-blur-sm z-[60]"
            />
            <motion.div
              initial={{ y: '100%' }}
              animate={{ y: 0 }}
              exit={{ y: '100%' }}
              transition={{ type: 'spring', damping: 25, stiffness: 200 }}
              className="fixed bottom-0 left-0 right-0 bg-white rounded-t-[2rem] z-[70] p-8 max-h-[80vh] overflow-y-auto"
            >
              <div className="w-12 h-1.5 bg-gray-100 rounded-full mx-auto mb-8" />
              <div className="space-y-8 pb-8">
                <div>
                  <h4 className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400 mb-6">Sort By</h4>
                  <div className="grid grid-cols-1 gap-3">
                    {[
                      { id: 'newest', label: 'Newest Arrivals' },
                      { id: 'popular', label: 'Most Popular' },
                      { id: 'price-low', label: 'Price: Low to High' },
                      { id: 'price-high', label: 'Price: High to Low' },
                    ].map((option) => (
                      <button
                        key={option.id}
                        onClick={() => {
                          handleSortChange(option.id);
                          setIsFilterMenuOpen(false);
                        }}
                        className={`text-left px-6 py-4 rounded-2xl text-sm font-bold tracking-tight transition-colors ${sortBy === option.id ? 'bg-black text-white' : 'bg-gray-50 text-slate-600'}`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
                
                <div>
                  <div className="flex justify-between items-center mb-6">
                    <h4 className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400">Price Range</h4>
                    <span className="text-sm font-bold text-black tracking-tight">MVR {priceRange[1]}</span>
                  </div>
                  <input 
                    type="range" 
                    min="0" 
                    max="10000" 
                    step="100"
                    value={priceRange[1]}
                    onChange={(e) => setPriceRange([0, parseInt(e.target.value)])}
                    className="w-full h-2 bg-gray-100 rounded-lg appearance-none cursor-pointer accent-black"
                  />
                </div>

                <button 
                  onClick={() => setIsFilterMenuOpen(false)}
                  className="w-full bg-black text-white py-5 rounded-2xl font-bold text-sm uppercase tracking-widest shadow-xl shadow-black/10"
                >
                  Apply Filters
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
