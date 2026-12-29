import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Search, User, ShoppingBag, Menu, X, ChevronDown, LogOut, LayoutDashboard, UserCircle, Package, Heart } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useSelector } from 'react-redux';
import { RootState } from '../redux/store';
import { collection, getDocs } from 'firebase/firestore';
import { db, auth } from '../firebase';
import BannerDisplay from './BannerDisplay';

import { Product, Category } from '../types';
import { getProductImageUrl } from '../utils/productUtils';
import {
  FALLBACK_DEFAULT_PRODUCT_IMAGE,
  useStorefrontSettings,
} from '../context/StorefrontSettingsContext';

const TILE_ASPECT_RATIO = 4 / 5; // Matches existing aspect-[4/5] tile proportion
const MIN_READABLE_TILE_WIDTH = 128;
const BASELINE_MAX_CATEGORIES = 8;

interface MegaMenuLayout {
  columns: number;
  rows: number;
  tileWidth: number;
  gap: number;
  verticalPadding: number;
  horizontalPadding: number;
  maxContainerWidth: number;
  maxPanelHeight: number;
  labelMargin: number;
  labelFontSize: number;
  exploreFontSize: number;
  needsScroll: boolean;
}

function computeMegaMenuLayout(
  count: number,
  viewportWidth: number,
  viewportHeight: number,
  navBottom: number
): MegaMenuLayout {
  const safeCount = Math.max(0, count);
  const horizontalPadding = viewportWidth < 1024 ? 24 : 32;
  const maxContainerWidth =
    safeCount <= BASELINE_MAX_CATEGORIES
      ? Math.min(1280, Math.max(320, viewportWidth))
      : Math.min(1440, Math.max(320, viewportWidth));

  const verticalPadding =
    safeCount <= BASELINE_MAX_CATEGORIES
      ? viewportHeight < 760
        ? 24
        : 48
      : Math.max(20, Math.min(36, Math.round(viewportHeight * 0.032)));

  const bottomMargin = 16;
  const availableWidth = Math.max(240, maxContainerWidth - horizontalPadding * 2);
  const maxPanelHeight = Math.max(220, viewportHeight - navBottom);
  const availableHeight = Math.max(180, maxPanelHeight - verticalPadding * 2 - bottomMargin);

  if (safeCount === 0) {
    return {
      columns: 1,
      rows: 1,
      tileWidth: Math.min(320, availableWidth),
      gap: 32,
      verticalPadding,
      horizontalPadding,
      maxContainerWidth,
      maxPanelHeight,
      labelMargin: 16,
      labelFontSize: 14,
      exploreFontSize: 18,
      needsScroll: false,
    };
  }

  // Preserve the current 4-column baseline layout for 8 or fewer categories,
  // scaling down only if the viewport height/width cannot fit every row cleanly.
  if (safeCount <= BASELINE_MAX_CATEGORIES) {
    const gap = viewportWidth < 900 ? 20 : 32;
    const cols =
      viewportWidth < 640
        ? Math.min(safeCount, 2)
        : viewportWidth < 900
          ? Math.min(safeCount, 3)
          : 4;
    const rows = Math.ceil(safeCount / cols);
    const labelOverhead = 40;
    const maxWidthByCol = (availableWidth - gap * (cols - 1)) / cols;
    const maxWidthByRow =
      ((availableHeight - gap * (rows - 1)) / rows - labelOverhead) * TILE_ASPECT_RATIO;
    const tileWidth = Math.max(
      MIN_READABLE_TILE_WIDTH,
      Math.floor(Math.min(maxWidthByCol, maxWidthByRow))
    );
    const totalHeight =
      rows * (tileWidth / TILE_ASPECT_RATIO + labelOverhead) +
      Math.max(0, rows - 1) * gap +
      verticalPadding * 2;

    return {
      columns: cols,
      rows,
      tileWidth,
      gap,
      verticalPadding,
      horizontalPadding,
      maxContainerWidth,
      maxPanelHeight,
      labelMargin: 16,
      labelFontSize: tileWidth < 180 ? 12 : 14,
      exploreFontSize: tileWidth < 180 ? 14 : 18,
      needsScroll: totalHeight > maxPanelHeight,
    };
  }

  // For more than 8 categories, evaluate candidate column/row combinations to find
  // the largest uniform tile size that fits the available viewport while favoring fuller rows.
  const minGap = 14;
  const maxGap = 24;
  const labelOverhead = 36;
  const minCols = viewportWidth < 640 ? 2 : viewportWidth < 900 ? 3 : 4;
  const maxColsFit = Math.max(
    minCols,
    Math.floor((availableWidth + minGap) / (MIN_READABLE_TILE_WIDTH + minGap))
  );
  const maxCols = Math.min(safeCount, maxColsFit);

  let bestFit: { cols: number; rows: number; tileWidth: number; gap: number; score: number } | null = null;
  let bestFallback: { cols: number; rows: number; tileWidth: number; gap: number; score: number } | null = null;

  for (let cols = minCols; cols <= maxCols; cols++) {
    const rows = Math.ceil(safeCount / cols);
    const gap = Math.max(minGap, Math.min(maxGap, Math.round(28 - cols * 1.6)));
    const maxWidthByCol = (availableWidth - gap * (cols - 1)) / cols;
    const maxWidthByRow =
      ((availableHeight - gap * (rows - 1)) / rows - labelOverhead) * TILE_ASPECT_RATIO;

    const fitTileWidth = Math.min(maxWidthByCol, maxWidthByRow);
    const fillRatio = safeCount / (cols * rows);
    const score = fitTileWidth * (0.82 + 0.18 * fillRatio);

    if (fitTileWidth >= MIN_READABLE_TILE_WIDTH) {
      if (!bestFit || score > bestFit.score) {
        bestFit = { cols, rows, tileWidth: Math.floor(fitTileWidth), gap, score };
      }
    }

    const cappedColWidth = Math.min(maxWidthByCol, 220);
    if (cappedColWidth >= MIN_READABLE_TILE_WIDTH) {
      const fallbackScore = cappedColWidth * (0.7 + 0.3 * fillRatio);
      if (!bestFallback || fallbackScore > bestFallback.score) {
        bestFallback = {
          cols,
          rows,
          tileWidth: Math.floor(cappedColWidth),
          gap,
          score: fallbackScore,
        };
      }
    }
  }

  const chosen = bestFit || bestFallback || {
    cols: minCols,
    rows: Math.ceil(safeCount / minCols),
    tileWidth: Math.max(110, Math.floor((availableWidth - minGap * (minCols - 1)) / minCols)),
    gap: minGap,
    score: 0,
  };

  const totalHeight =
    chosen.rows * (chosen.tileWidth / TILE_ASPECT_RATIO + labelOverhead) +
    Math.max(0, chosen.rows - 1) * chosen.gap +
    verticalPadding * 2;

  return {
    columns: chosen.cols,
    rows: chosen.rows,
    tileWidth: chosen.tileWidth,
    gap: chosen.gap,
    verticalPadding,
    horizontalPadding,
    maxContainerWidth,
    maxPanelHeight,
    labelMargin: chosen.tileWidth < 180 ? 8 : 12,
    labelFontSize: chosen.tileWidth < 155 ? 11 : chosen.tileWidth < 210 ? 12 : 14,
    exploreFontSize: chosen.tileWidth < 155 ? 12 : chosen.tileWidth < 210 ? 14 : 18,
    needsScroll: totalHeight > maxPanelHeight,
  };
}

export default function Navbar() {
  const [isScrolled, setIsScrolled] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const { defaultProductImageUrl } = useStorefrontSettings();
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const safeDefaultImage =
    defaultProductImageUrl && !failedImages[defaultProductImageUrl]
      ? defaultProductImageUrl
      : FALLBACK_DEFAULT_PRODUCT_IMAGE;
  const markImageFailed = (url: string) => {
    if (!url || url === FALLBACK_DEFAULT_PRODUCT_IMAGE) return;
    setFailedImages((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isAccountOpen, setIsAccountOpen] = useState(false);
  const [isMegaMenuOpen, setIsMegaMenuOpen] = useState(false);
  const [hoveredLink, setHoveredLink] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [categories, setCategories] = useState<Category[]>([]);
  const [suggestedProducts, setSuggestedProducts] = useState<Product[]>([]);
  const [suggestedCategories, setSuggestedCategories] = useState<Category[]>([]);
  const navRef = useRef<HTMLElement | null>(null);
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));
  const [navBottom, setNavBottom] = useState(72);
  
  const { user } = useSelector((state: RootState) => state.auth);
  const { items } = useSelector((state: RootState) => state.cart);
  const { items: wishlistItems } = useSelector((state: RootState) => state.wishlist);
  const location = useLocation();
  const navigate = useNavigate();

  const cartCount = items.reduce((acc, item) => acc + item.quantity, 0);
  const wishlistCount = wishlistItems.length;
  const isAdmin = user?.role === 'admin' || user?.email === 'ibryxx@gmail.com';

  useEffect(() => {
    const fetchCategories = async () => {
      try {
        const snapshot = await getDocs(collection(db, 'categories'));
        const data = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Category));
        setCategories(data);
      } catch (error) {
        console.error("Error fetching categories for navbar:", error);
      }
    };
    fetchCategories();
  }, []);

  const updateLayoutMetrics = useCallback(() => {
    setViewport({
      width: window.innerWidth,
      height: window.innerHeight,
    });
    if (navRef.current) {
      const rect = navRef.current.getBoundingClientRect();
      if (rect.bottom > 0) {
        setNavBottom(Math.round(rect.bottom));
      }
    }
  }, []);

  useEffect(() => {
    const handleScroll = () => {
      setIsScrolled(window.scrollY > 20);
      if (navRef.current) {
        const rect = navRef.current.getBoundingClientRect();
        if (rect.bottom > 0) {
          setNavBottom(Math.round(rect.bottom));
        }
      }
    };
    updateLayoutMetrics();
    window.addEventListener('scroll', handleScroll);
    window.addEventListener('resize', updateLayoutMetrics);
    return () => {
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', updateLayoutMetrics);
    };
  }, [updateLayoutMetrics]);

  useEffect(() => {
    if (isMegaMenuOpen) {
      updateLayoutMetrics();
    }
  }, [isMegaMenuOpen, updateLayoutMetrics]);

  const megaMenuLayout = useMemo(
    () => computeMegaMenuLayout(categories.length, viewport.width, viewport.height, navBottom),
    [categories.length, viewport.width, viewport.height, navBottom]
  );

  useEffect(() => {
    if (searchQuery.length > 1) {
      const fetchSuggestions = async () => {
        try {
          const productsRef = collection(db, 'products');
          const productsSnapshot = await getDocs(productsRef);
          const allProducts = productsSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Product));
          
          const filteredProducts = allProducts.filter(p => 
            p.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
            p.description?.toLowerCase().includes(searchQuery.toLowerCase())
          ).slice(0, 5);
          
          setSuggestedProducts(filteredProducts);
          
          const filteredCategories = categories.filter(c => 
            c.name.toLowerCase().includes(searchQuery.toLowerCase())
          ).slice(0, 5);
          
          setSuggestedCategories(filteredCategories);
        } catch (error) {
          console.error("Error fetching suggestions:", error);
        }
      };
      
      const timer = setTimeout(fetchSuggestions, 300);
      return () => clearTimeout(timer);
    } else {
      setSuggestedProducts([]);
      setSuggestedCategories([]);
    }
  }, [searchQuery, categories]);

  // Close menus on route or query parameter change
  useEffect(() => {
    setIsMobileMenuOpen(false);
    setIsMegaMenuOpen(false);
    setIsAccountOpen(false);
    setIsSearchOpen(false);
  }, [location.pathname, location.search]);

  const handleLogout = () => {
    auth.signOut();
    setIsAccountOpen(false);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (searchQuery.trim()) {
      navigate(`/products?search=${encodeURIComponent(searchQuery)}`);
      setIsSearchOpen(false);
      setSearchQuery('');
    }
  };

  const navLinks = [
    { 
      name: 'New Arrivals', 
      path: '/products?sort=newest',
      hasDropdown: true,
      dropdownItems: [
        { name: 'All New Arrivals', path: '/products?sort=newest' },
        ...categories.slice(0, 3).map(cat => ({
          name: `New in ${cat.name}`,
          path: `/products?category=${cat.name}&sort=newest`
        }))
      ]
    },
    { name: 'Collections', path: '/products', hasMegaMenu: true },
    { 
      name: 'Best Sellers', 
      path: '/products?sort=popular',
      hasDropdown: true,
      dropdownItems: [
        { name: 'All Best Sellers', path: '/products?sort=popular' },
        { name: 'Trending Now', path: '/products?isTrending=true' },
        { name: 'Most Popular', path: '/products?sort=popular' },
      ]
    },
    { name: 'Community', path: '/' },
  ];

  const isHomePage = location.pathname === '/';
  const navTextColor = isScrolled || !isHomePage ? 'text-luxury-ink' : 'text-white';
  const navLinkColor = isScrolled || !isHomePage ? 'text-luxury-ink/60 hover:text-luxury-ink' : 'text-white/70 hover:text-white';
  const navBgColor = isScrolled || !isHomePage ? 'bg-luxury-bg/80 backdrop-blur-xl border-b border-luxury-ink/5' : 'bg-transparent';

  return (
    <>
      <motion.nav
        ref={navRef}
        initial={{ y: -100 }}
        animate={{ y: 0 }}
        transition={{ duration: 0.8, ease: [0.22, 1, 0.36, 1] }}
        className={`fixed top-0 left-0 right-0 z-[100] transition-all duration-500 ${navBgColor}`}
      >
        <BannerDisplay placement="global_header" />
        <div className={`max-w-7xl mx-auto px-6 sm:px-8 lg:px-12 transition-all duration-500 ${isScrolled || !isHomePage ? 'py-4' : 'py-8'}`}>
          <div className="flex justify-between items-center">
            {/* Left: Mobile Menu Toggle */}
            <div className="flex items-center lg:hidden">
              <button 
                onClick={() => setIsMobileMenuOpen(true)}
                className={`p-2 -ml-2 transition-colors ${navTextColor}`}
              >
                <Menu size={22} strokeWidth={1.2} />
              </button>
            </div>

            {/* Center: Logo (Serif Typography) */}
            <div className="absolute left-1/2 -translate-x-1/2 lg:static lg:translate-x-0">
              <Link 
                to="/" 
                className={`text-2xl sm:text-3xl font-serif italic tracking-tighter transition-colors duration-500 ${navTextColor}`}
              >
                NalaLuxe
              </Link>
            </div>

            {/* Center: Desktop Nav Links (Minimalist) */}
            <div className="hidden lg:flex items-center space-x-16">
              {navLinks.map((link) => (
                <div 
                  key={link.name}
                  className="relative group"
                  onMouseEnter={() => {
                    setHoveredLink(link.name);
                    if (link.hasMegaMenu) setIsMegaMenuOpen(true);
                  }}
                  onMouseLeave={() => {
                    setHoveredLink(null);
                    if (link.hasMegaMenu) setIsMegaMenuOpen(false);
                  }}
                >
                  <Link 
                    to={link.path}
                    onClick={() => {
                      if (link.hasMegaMenu) setIsMegaMenuOpen(false);
                    }}
                    className={`text-[10px] font-medium uppercase tracking-[0.4em] transition-all duration-500 py-2 flex items-center gap-1 ${navLinkColor}`}
                  >
                    {link.name}
                  </Link>
                  {location.pathname === link.path && (
                    <motion.div 
                      layoutId="nav-underline"
                      className={`absolute -bottom-1 left-0 right-0 h-[1px] ${isScrolled || !isHomePage ? 'bg-luxury-ink' : 'bg-white'}`}
                    />
                  )}
                </div>
              ))}
            </div>

            {/* Right: Functional Icons (Minimalist) */}
            <div className="flex items-center gap-1 sm:gap-2">
              {/* Search Icon Only - Hidden on mobile */}
              <button 
                onClick={() => setIsSearchOpen(!isSearchOpen)}
                className={`hidden lg:block p-2 transition-colors duration-500 ${navTextColor}`}
              >
                <Search size={18} strokeWidth={1.5} />
              </button>

              {/* Account */}
              <div className="relative">
                <button 
                  onClick={() => {
                    if (user) {
                      setIsAccountOpen(!isAccountOpen);
                    } else {
                      navigate('/login');
                    }
                  }}
                  className={`p-2 transition-colors duration-500 ${navTextColor}`}
                >
                  <User size={18} strokeWidth={1.5} />
                </button>

                <AnimatePresence>
                  {isAccountOpen && user && (
                    <motion.div
                      initial={{ opacity: 0, y: 10, scale: 0.95 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: 10, scale: 0.95 }}
                      className="absolute right-0 mt-2 w-64 bg-white rounded-2xl shadow-2xl border border-gray-100 py-4 z-[110] overflow-hidden"
                    >
                      <div className="px-6 py-4 border-b border-gray-50 mb-2">
                        <p className="text-xs text-gray-400 uppercase tracking-widest font-bold mb-1">Account</p>
                        <p className="text-sm font-bold truncate">{user.email}</p>
                      </div>
                      
                      <div className="px-2">
                        {isAdmin && (
                          <Link 
                            to="/admin" 
                            className="flex items-center space-x-3 px-4 py-3 rounded-xl hover:bg-gray-50 transition-colors text-sm font-medium text-black"
                            onClick={() => setIsAccountOpen(false)}
                          >
                            <LayoutDashboard size={16} className="text-gray-400" />
                            <span>Admin Dashboard</span>
                          </Link>
                        )}
                        
                        <Link 
                          to="/profile" 
                          className="flex items-center space-x-3 px-4 py-3 rounded-xl hover:bg-gray-50 transition-colors text-sm font-medium text-black"
                          onClick={() => setIsAccountOpen(false)}
                        >
                          <UserCircle size={16} className="text-gray-400" />
                          <span>My Profile</span>
                        </Link>

                        <Link 
                          to="/profile?tab=My Orders" 
                          className="flex items-center space-x-3 px-4 py-3 rounded-xl hover:bg-gray-50 transition-colors text-sm font-medium text-black"
                          onClick={() => setIsAccountOpen(false)}
                        >
                          <Package size={16} className="text-gray-400" />
                          <span>My Orders</span>
                        </Link>

                        <Link 
                          to="/profile?tab=Wishlist" 
                          className="flex items-center space-x-3 px-4 py-3 rounded-xl hover:bg-gray-50 transition-colors text-sm font-medium text-black"
                          onClick={() => setIsAccountOpen(false)}
                        >
                          <Heart size={16} className="text-gray-400" />
                          <span>Wishlist</span>
                        </Link>

                        <div className="h-px bg-gray-50 my-2 mx-4" />

                        <button 
                          onClick={handleLogout}
                          className="w-full flex items-center space-x-3 px-4 py-3 rounded-xl hover:bg-red-50 text-red-600 transition-colors text-sm font-medium"
                        >
                          <LogOut size={16} />
                          <span>Logout</span>
                        </button>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {/* Cart */}
              <Link 
                to="/cart" 
                className={`relative p-2 transition-colors duration-500 ${navTextColor}`}
              >
                <ShoppingBag size={18} strokeWidth={1.5} />
                {cartCount > 0 && (
                  <span className="absolute top-1 right-1 bg-black text-white text-[8px] font-bold w-3.5 h-3.5 flex items-center justify-center rounded-full">
                    {cartCount}
                  </span>
                )}
              </Link>
            </div>
          </div>
        </div>
      </motion.nav>

      {/* Search Bar Overlay */}
      <AnimatePresence>
        {isSearchOpen && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="fixed top-0 left-0 right-0 bg-luxury-bg z-[150] shadow-2xl py-12 px-8 sm:px-20"
          >
            <div className="max-w-5xl mx-auto">
              <form onSubmit={handleSearchSubmit} className="relative">
                <Search className="absolute left-0 top-1/2 -translate-y-1/2 text-luxury-ink/20" size={28} strokeWidth={1} />
                <input
                  autoFocus
                  type="text"
                  placeholder="Search for products, collections..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full pl-12 pr-12 py-6 text-3xl sm:text-5xl font-serif font-light border-b border-luxury-ink/10 focus:outline-none focus:border-luxury-ink transition-colors bg-transparent placeholder:text-luxury-ink/10"
                />
                <button
                  type="button"
                  onClick={() => setIsSearchOpen(false)}
                  className="absolute right-0 top-1/2 -translate-y-1/2 p-3 hover:bg-luxury-ink/5 rounded-full transition-all"
                >
                  <X size={28} strokeWidth={1} />
                </button>
              </form>

              {/* Suggestions Dropdown */}
              {searchQuery.length > 1 && (
                <div className="mt-16 grid grid-cols-1 md:grid-cols-2 gap-20">
                  {/* Category Suggestions */}
                  <div>
                    <p className="text-[10px] font-medium text-luxury-ink/30 uppercase tracking-[0.4em] mb-8">Collections</p>
                    <div className="space-y-4">
                      {suggestedCategories.map(cat => (
                        <Link
                          key={cat.id}
                          to={`/products?category=${cat.name}`}
                          className="block text-2xl font-serif hover:text-luxury-gold transition-colors"
                          onClick={() => setIsSearchOpen(false)}
                        >
                          {cat.name}
                        </Link>
                      ))}
                      {suggestedCategories.length === 0 && <p className="text-sm text-luxury-ink/40 font-serif italic">No collections found</p>}
                    </div>
                  </div>

                  {/* Product Suggestions */}
                  <div>
                    <p className="text-[10px] font-medium text-luxury-ink/30 uppercase tracking-[0.4em] mb-8">Products</p>
                    <div className="space-y-6">
                      {suggestedProducts.map(product => (
                        <Link
                          key={product.id}
                          to={`/product/${product.id}`}
                          className="flex items-center gap-6 group"
                          onClick={() => setIsSearchOpen(false)}
                        >
                          <div className="w-20 h-20 overflow-hidden bg-luxury-sand/20 shrink-0">
                            {(() => {
                              const thumbUrl = getProductImageUrl(product);
                              const resolvedThumb =
                                thumbUrl && !failedImages[thumbUrl] ? thumbUrl : safeDefaultImage;
                              return (
                                <img
                                  src={resolvedThumb}
                                  alt={product.name}
                                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-1000"
                                  referrerPolicy="no-referrer"
                                  loading="lazy"
                                  onError={() => markImageFailed(resolvedThumb)}
                                />
                              );
                            })()}
                          </div>
                          <div>
                            <p className="font-medium text-base group-hover:text-luxury-gold transition-colors uppercase tracking-wide">{product.name}</p>
                            <p className="text-sm text-luxury-ink/40">MVR {product.price}</p>
                          </div>
                        </Link>
                      ))}
                      {suggestedProducts.length === 0 && <p className="text-sm text-luxury-ink/40 font-serif italic">No products found</p>}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Mega Menu: Collections */}
      <AnimatePresence>
        {isMegaMenuOpen && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            onMouseEnter={() => setIsMegaMenuOpen(true)}
            onMouseLeave={() => setIsMegaMenuOpen(false)}
            style={{
              top: `${navBottom}px`,
              maxHeight: `${megaMenuLayout.maxPanelHeight}px`,
              paddingTop: `${megaMenuLayout.verticalPadding}px`,
              paddingBottom: `${megaMenuLayout.verticalPadding}px`,
            }}
            className={`fixed left-0 right-0 bg-white/95 backdrop-blur-xl border-b border-gray-100 shadow-2xl z-[90] overflow-x-hidden ${
              megaMenuLayout.needsScroll ? 'overflow-y-auto' : 'overflow-y-hidden'
            }`}
          >
            <div
              className="mx-auto"
              style={{
                maxWidth: `${megaMenuLayout.maxContainerWidth}px`,
                paddingLeft: `${megaMenuLayout.horizontalPadding}px`,
                paddingRight: `${megaMenuLayout.horizontalPadding}px`,
              }}
            >
              {categories.length > 0 ? (
                <div
                  className="grid justify-center"
                  style={{
                    gridTemplateColumns: `repeat(${megaMenuLayout.columns}, minmax(0, ${megaMenuLayout.tileWidth}px))`,
                    gap: `${megaMenuLayout.gap}px`,
                  }}
                >
                  {categories.map((category) => (
                    <Link
                      key={category.id}
                      to={`/products?category=${category.name}`}
                      onClick={() => setIsMegaMenuOpen(false)}
                      className="group block w-full min-w-0"
                    >
                      <div
                        className="relative aspect-[4/5] rounded-2xl overflow-hidden"
                        style={{ marginBottom: `${megaMenuLayout.labelMargin}px` }}
                      >
                        <img
                          src={category.image || 'https://picsum.photos/seed/category/400/500'}
                          alt={category.name}
                          className="w-full h-full object-cover transition-transform duration-700 group-hover:scale-110"
                        />
                        <div className="absolute inset-0 bg-black/20 group-hover:bg-black/40 transition-colors duration-500" />
                        <div className="absolute inset-0 flex items-center justify-center">
                          <span
                            className="text-white font-bold tracking-widest uppercase opacity-0 group-hover:opacity-100 transition-opacity duration-500"
                            style={{ fontSize: `${megaMenuLayout.exploreFontSize}px` }}
                          >
                            Explore
                          </span>
                        </div>
                      </div>
                      <h4
                        className="font-bold tracking-widest uppercase text-center leading-snug line-clamp-2 group-hover:text-black transition-colors"
                        style={{ fontSize: `${megaMenuLayout.labelFontSize}px` }}
                      >
                        {category.name}
                      </h4>
                    </Link>
                  ))}
                </div>
              ) : (
                <div className="text-center py-12">
                  <p className="text-gray-400">No collections available.</p>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Mobile Menu Drawer */}
      <AnimatePresence>
        {isMobileMenuOpen && (
          <>
            {/* Overlay */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsMobileMenuOpen(false)}
              className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[110]"
            />
            {/* Drawer */}
            <motion.div
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', damping: 25, stiffness: 200 }}
              className="fixed top-0 left-0 bottom-0 w-[85%] max-w-sm bg-white z-[120] shadow-2xl flex flex-col"
            >
              <div className="p-6 flex justify-between items-center border-b border-gray-50">
                <span className="text-xl font-bold tracking-tighter">NalaLuxe</span>
                <button 
                  onClick={() => setIsMobileMenuOpen(false)}
                  className="p-2 hover:bg-gray-100 rounded-full transition-colors"
                >
                  <X size={24} />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto py-8 px-6 space-y-8">
                {/* Mobile Search */}
                <div className="space-y-4">
                  <div className="relative">
                    <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
                    <input
                      type="text"
                      placeholder="Search..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleSearchSubmit(e)}
                      className="w-full pl-11 pr-4 py-3 bg-gray-50 border-none rounded-xl text-sm focus:ring-1 focus:ring-black/5 transition-all"
                    />
                  </div>
                  {searchQuery.length > 1 && (suggestedProducts.length > 0 || suggestedCategories.length > 0) && (
                    <div className="bg-gray-50 rounded-2xl p-4 space-y-4">
                      {suggestedCategories.length > 0 && (
                        <div className="space-y-2">
                          <p className="text-[9px] font-bold text-gray-400 uppercase tracking-widest">Categories</p>
                          {suggestedCategories.map(cat => (
                            <Link
                              key={cat.id}
                              to={`/products?category=${cat.name}`}
                              className="block text-sm font-bold"
                              onClick={() => setIsMobileMenuOpen(false)}
                            >
                              {cat.name}
                            </Link>
                          ))}
                        </div>
                      )}
                      {suggestedProducts.length > 0 && (
                        <div className="space-y-3">
                          <p className="text-[9px] font-bold text-gray-400 uppercase tracking-widest">Products</p>
                          {suggestedProducts.map(product => (
                            <Link
                              key={product.id}
                              to={`/product/${product.id}`}
                              className="flex items-center gap-3"
                              onClick={() => setIsMobileMenuOpen(false)}
                            >
                              <div className="w-10 h-10 rounded-lg overflow-hidden bg-gray-100 shrink-0">
                                {(() => {
                                  const thumbUrl = getProductImageUrl(product);
                                  const resolvedThumb =
                                    thumbUrl && !failedImages[thumbUrl]
                                      ? thumbUrl
                                      : safeDefaultImage;
                                  return (
                                    <img
                                      src={resolvedThumb}
                                      alt={product.name}
                                      className="w-full h-full object-cover"
                                      referrerPolicy="no-referrer"
                                      loading="lazy"
                                      onError={() => markImageFailed(resolvedThumb)}
                                    />
                                  );
                                })()}
                              </div>
                              <p className="text-xs font-bold line-clamp-1">{product.name}</p>
                            </Link>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="space-y-6">
                  <p className="text-[10px] font-bold text-gray-400 uppercase tracking-[0.2em]">Menu</p>
                  {navLinks.map((link) => (
                    <Link
                      key={link.name}
                      to={link.path}
                      onClick={() => setIsMobileMenuOpen(false)}
                      className="block text-2xl font-bold tracking-tight hover:text-gray-600 transition-colors"
                    >
                      {link.name}
                    </Link>
                  ))}
                </div>

                <div className="space-y-6">
                  <p className="text-[10px] font-bold text-gray-400 uppercase tracking-[0.2em]">Categories</p>
                  <div
                    className="grid gap-3"
                    style={{
                      gridTemplateColumns: `repeat(${categories.length > BASELINE_MAX_CATEGORIES ? 3 : 2}, minmax(0, 1fr))`,
                    }}
                  >
                    {categories.map((cat) => (
                      <Link 
                        key={cat.id}
                        to={`/products?category=${cat.name}`}
                        onClick={() => setIsMobileMenuOpen(false)}
                        className="relative aspect-square rounded-xl overflow-hidden group"
                      >
                        <img src={cat.image || 'https://picsum.photos/seed/category/400/400'} alt={cat.name} className="w-full h-full object-cover" />
                        <div className="absolute inset-0 bg-black/30 flex items-center justify-center p-1.5">
                          <span
                            className={`text-white font-bold uppercase tracking-widest text-center leading-tight line-clamp-2 ${
                              categories.length > BASELINE_MAX_CATEGORIES ? 'text-[10px]' : 'text-xs'
                            }`}
                          >
                            {cat.name}
                          </span>
                        </div>
                      </Link>
                    ))}
                  </div>
                </div>
              </div>

              <div className="p-6 border-t border-gray-50 space-y-4">
                {user ? (
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center">
                        <User size={20} />
                      </div>
                      <div>
                        <p className="text-sm font-bold truncate max-w-[150px]">{user.email}</p>
                        <div className="flex flex-wrap gap-3 mt-1">
                          <Link to="/profile" className="text-xs text-gray-500 hover:text-black transition-colors" onClick={() => setIsMobileMenuOpen(false)}>View Profile</Link>
                          <span className="text-gray-300 text-xs">•</span>
                          <Link to="/profile?tab=My Orders" className="text-xs text-gray-500 hover:text-black transition-colors" onClick={() => setIsMobileMenuOpen(false)}>My Orders</Link>
                          <span className="text-gray-300 text-xs">•</span>
                          <Link to="/profile?tab=Wishlist" className="text-xs text-gray-500 hover:text-black transition-colors" onClick={() => setIsMobileMenuOpen(false)}>Wishlist</Link>
                        </div>
                      </div>
                    </div>
                    <button onClick={handleLogout} className="p-2 text-red-600 hover:bg-red-50 rounded-full transition-colors">
                      <LogOut size={20} />
                    </button>
                  </div>
                ) : (
                  <Link 
                    to="/login"
                    className="block w-full bg-black text-white text-center py-4 rounded-2xl font-bold hover:bg-gray-800 transition-colors"
                  >
                    Sign In
                  </Link>
                )}
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </>
  );
}
