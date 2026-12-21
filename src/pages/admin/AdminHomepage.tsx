import React, { useState, useEffect } from 'react';
import { collection, query, orderBy, getDocs, doc, updateDoc, deleteDoc, addDoc } from 'firebase/firestore';
import { db, auth } from '../../firebase';
import { Plus, Trash2, GripVertical, Eye, EyeOff, Save, Edit2, X, Search, Upload, User, AlertTriangle } from 'lucide-react';
import { motion, AnimatePresence, Reorder } from 'motion/react';
import { useSelector, useDispatch } from 'react-redux';
import { RootState } from '../../redux/store';
import { setIsDirty } from '../../redux/slices/uiSlice';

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

interface HeroSlide {
  id: string;
  title: string;
  subtitle: string;
  imageUrl: string;
  link: string;
  order: number;
  isVisible: boolean;
}

interface CarouselItem {
  id: string;
  productId: string;
  order: number;
  isVisible: boolean;
}

interface BentoItem {
  id: string;
  title: string;
  subtitle: string;
  imageUrl: string;
  link: string;
  span: 'small' | 'medium' | 'large';
  order: number;
  isVisible: boolean;
}

interface OnSaleItem {
  id: string;
  productId: string;
  order: number;
  isVisible: boolean;
}

interface SocialFeedItem {
  id: string;
  imageUrl: string;
  username: string;
  user_avatar_url?: string;
  productId?: string;
  categoryId?: string;
  linkType: 'product' | 'category';
  instagramUrl: string;
  order: number;
  isVisible: boolean;
}

import { Product, Category } from '../../types';
import { getProductImageUrl } from '../../utils/productUtils';

export default function AdminHomepage() {
  const [heroSlides, setHeroSlides] = useState<HeroSlide[]>([]);
  const [carouselItems, setCarouselItems] = useState<CarouselItem[]>([]);
  const [onSaleItems, setOnSaleItems] = useState<OnSaleItem[]>([]);
  const [socialFeedItems, setSocialFeedItems] = useState<SocialFeedItem[]>([]);
  const [bentoItems, setBentoItems] = useState<BentoItem[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editingSlide, setEditingSlide] = useState<HeroSlide | null>(null);
  const [editingCarouselItem, setEditingCarouselItem] = useState<CarouselItem | null>(null);
  const [editingOnSaleItem, setEditingOnSaleItem] = useState<OnSaleItem | null>(null);
  const [editingSocialFeedItem, setEditingSocialFeedItem] = useState<SocialFeedItem | null>(null);
  const [editingBentoItem, setEditingBentoItem] = useState<BentoItem | null>(null);
  const [itemToDelete, setItemToDelete] = useState<{ id: string, type: 'hero' | 'carousel' | 'onsale' | 'social' | 'bento' } | null>(null);
  const [activeTab, setActiveTab] = useState('hero');
  const [pendingTab, setPendingTab] = useState<string | null>(null);
  const [productSearch, setProductSearch] = useState('');
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [fetchingInstagram, setFetchingInstagram] = useState(false);
  const [showManualSocialFields, setShowManualSocialFields] = useState(false);
  
  const dispatch = useDispatch();
  const { isDirty } = useSelector((state: RootState) => state.ui);

  const [categories, setCategories] = useState<Category[]>([]);

  useEffect(() => {
    fetchData();
  }, []);

  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isDirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    if (editingCarouselItem) {
      const product = products.find(p => p.id === editingCarouselItem.productId);
      setProductSearch(product?.name || '');
    } else if (editingOnSaleItem) {
      const product = products.find(p => p.id === editingOnSaleItem.productId);
      setProductSearch(product?.name || '');
    } else if (editingSocialFeedItem && editingSocialFeedItem.linkType === 'product') {
      const product = products.find(p => p.id === editingSocialFeedItem.productId);
      setProductSearch(product?.name || '');
    } else {
      setProductSearch('');
      setIsDropdownOpen(false);
    }
  }, [editingCarouselItem, editingOnSaleItem, editingSocialFeedItem, products]);

  const fetchData = async () => {
    try {
      const [heroSnap, carouselSnap, onSaleSnap, bentoSnap, socialSnap, productsSnap, categoriesSnap] = await Promise.all([
        getDocs(query(collection(db, 'homepage_hero'), orderBy('order'))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_hero')),
        getDocs(query(collection(db, 'homepage_carousel'), orderBy('order'))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_carousel')),
        getDocs(query(collection(db, 'homepage_onsale'), orderBy('order'))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_onsale')),
        getDocs(query(collection(db, 'homepage_bento'), orderBy('order'))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_bento')),
        getDocs(query(collection(db, 'homepage_social_feed'), orderBy('order'))).catch(e => handleFirestoreError(e, OperationType.LIST, 'homepage_social_feed')),
        getDocs(collection(db, 'products')).catch(e => handleFirestoreError(e, OperationType.LIST, 'products')),
        getDocs(collection(db, 'categories')).catch(e => handleFirestoreError(e, OperationType.LIST, 'categories'))
      ]) as any[];

      setHeroSlides(heroSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as HeroSlide)));
      setCarouselItems(carouselSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as CarouselItem)));
      setOnSaleItems(onSaleSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as OnSaleItem)));
      setBentoItems(bentoSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as BentoItem)));
      setSocialFeedItems(socialSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as SocialFeedItem)));
      setProducts(productsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Product)));
      setCategories(categoriesSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Category)));
    } catch (error) {
      console.error('Error fetching homepage data:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleAddSlide = async () => {
    const newSlide = {
      title: 'New Slide',
      subtitle: 'Slide Description',
      imageUrl: 'https://images.unsplash.com/photo-1490481651871-ab68de25d43d?auto=format&fit=crop&q=80&w=2000',
      link: '/products',
      order: heroSlides.length,
      isVisible: true
    };
    try {
      const docRef = await addDoc(collection(db, 'homepage_hero'), newSlide);
      setHeroSlides([...heroSlides, { ...newSlide, id: docRef.id }]);
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error adding slide:', error);
    }
  };

  const handleDeleteSlide = (id: string) => {
    setItemToDelete({ id, type: 'hero' });
  };

  const confirmDeleteSlide = async (id: string) => {
    try {
      await deleteDoc(doc(db, 'homepage_hero', id));
      setHeroSlides(heroSlides.filter(s => s.id !== id));
      setItemToDelete(null);
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error deleting slide:', error);
    }
  };

  const handleUpdateSlide = (id: string, updates: Partial<HeroSlide>) => {
    setHeroSlides(heroSlides.map(s => s.id === id ? { ...s, ...updates } : s));
    dispatch(setIsDirty(true));
  };

  const handleAddCarouselItem = async () => {
    const newItem = {
      productId: products[0]?.id || '',
      order: carouselItems.length,
      isVisible: true
    };
    try {
      const docRef = await addDoc(collection(db, 'homepage_carousel'), newItem);
      setCarouselItems([...carouselItems, { ...newItem, id: docRef.id }]);
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error adding carousel item:', error);
    }
  };

  const handleDeleteCarouselItem = (id: string) => {
    setItemToDelete({ id, type: 'carousel' });
  };

  const confirmDeleteCarouselItem = async (id: string) => {
    try {
      await deleteDoc(doc(db, 'homepage_carousel', id));
      setCarouselItems(carouselItems.filter(item => item.id !== id));
      setItemToDelete(null);
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error deleting carousel item:', error);
    }
  };

  const handleUpdateCarouselItem = (id: string, updates: Partial<CarouselItem>) => {
    setCarouselItems(carouselItems.map(item => item.id === id ? { ...item, ...updates } : item));
    dispatch(setIsDirty(true));
  };

  const handleAddOnSaleItem = async () => {
    const newItem = {
      productId: products[0]?.id || '',
      order: onSaleItems.length,
      isVisible: true
    };
    try {
      const docRef = await addDoc(collection(db, 'homepage_onsale'), newItem);
      setOnSaleItems([...onSaleItems, { ...newItem, id: docRef.id }]);
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error adding on-sale item:', error);
    }
  };

  const handleDeleteOnSaleItem = (id: string) => {
    setItemToDelete({ id, type: 'onsale' });
  };

  const confirmDeleteOnSaleItem = async (id: string) => {
    try {
      await deleteDoc(doc(db, 'homepage_onsale', id));
      setOnSaleItems(onSaleItems.filter(item => item.id !== id));
      setItemToDelete(null);
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error deleting on-sale item:', error);
    }
  };

  const handleUpdateOnSaleItem = (id: string, updates: Partial<OnSaleItem>) => {
    setOnSaleItems(onSaleItems.map(item => item.id === id ? { ...item, ...updates } : item));
    dispatch(setIsDirty(true));
  };

  const handleAddSocialFeedItem = async () => {
    const newItem = {
      imageUrl: '',
      username: '',
      user_avatar_url: '',
      productId: '',
      categoryId: '',
      linkType: 'product' as const,
      instagramUrl: '',
      order: socialFeedItems.length,
      isVisible: true
    };
    try {
      const docRef = await addDoc(collection(db, 'homepage_social_feed'), newItem);
      setSocialFeedItems([...socialFeedItems, { ...newItem, id: docRef.id }]);
      setEditingSocialFeedItem({ ...newItem, id: docRef.id });
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error adding social feed item:', error);
    }
  };

  const handleFetchInstagram = async (url: string) => {
    if (!url) return;
    setFetchingInstagram(true);
    setShowManualSocialFields(false);
    try {
      const { authFetch } = await import('../../utils/apiClient');
      const response = await authFetch('/api/fetch-instagram', {
        method: 'POST',
        body: JSON.stringify({ url })
      });
      const data = await response.json();
      
      if (data.errorCode === 'NEEDS_MANUAL_UPLOAD') {
        setShowManualSocialFields(true);
        if (editingSocialFeedItem) {
          setEditingSocialFeedItem({
            ...editingSocialFeedItem,
            instagramUrl: url
          });
        }
        return;
      }

      if (data.error) throw new Error(data.error);
      
      if (editingSocialFeedItem) {
        setEditingSocialFeedItem({
          ...editingSocialFeedItem,
          imageUrl: data.imageUrl || editingSocialFeedItem.imageUrl,
          username: data.username || editingSocialFeedItem.username,
          user_avatar_url: data.user_avatar_url || editingSocialFeedItem.user_avatar_url,
          instagramUrl: url
        });
        dispatch(setIsDirty(true));
      }
    } catch (error) {
      console.error("Error fetching Instagram data:", error);
      setShowManualSocialFields(true);
    } finally {
      setFetchingInstagram(false);
    }
  };

  const handleSocialFileChange = (e: React.ChangeEvent<HTMLInputElement>, type: 'post' | 'avatar' = 'post') => {
    const file = e.target.files?.[0];
    if (!file || !editingSocialFeedItem) return;

    const reader = new FileReader();
    reader.onloadend = () => {
      if (type === 'post') {
        setEditingSocialFeedItem({
          ...editingSocialFeedItem,
          imageUrl: reader.result as string
        });
      } else {
        setEditingSocialFeedItem({
          ...editingSocialFeedItem,
          user_avatar_url: reader.result as string
        });
      }
      dispatch(setIsDirty(true));
    };
    reader.readAsDataURL(file);
  };

  const handleDeleteSocialFeedItem = (id: string) => {
    setItemToDelete({ id, type: 'social' });
  };

  const confirmDeleteSocialFeedItem = async (id: string) => {
    try {
      await deleteDoc(doc(db, 'homepage_social_feed', id));
      setSocialFeedItems(socialFeedItems.filter(item => item.id !== id));
      setItemToDelete(null);
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error deleting social feed item:', error);
    }
  };

  const handleUpdateSocialFeedItem = (id: string, updates: Partial<SocialFeedItem>) => {
    setSocialFeedItems(socialFeedItems.map(item => item.id === id ? { ...item, ...updates } : item));
    dispatch(setIsDirty(true));
  };

  const handleAddBentoItem = async () => {
    const newItem = {
      title: 'New Bento Item',
      subtitle: 'Description',
      imageUrl: 'https://images.unsplash.com/photo-1441986300917-64674bd600d8?auto=format&fit=crop&q=80&w=1000',
      link: '/products',
      span: 'small' as const,
      order: bentoItems.length,
      isVisible: true
    };
    try {
      const docRef = await addDoc(collection(db, 'homepage_bento'), newItem);
      setBentoItems([...bentoItems, { ...newItem, id: docRef.id }]);
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error adding bento item:', error);
    }
  };

  const handleDeleteBentoItem = (id: string) => {
    setItemToDelete({ id, type: 'bento' });
  };

  const confirmDeleteBentoItem = async (id: string) => {
    try {
      await deleteDoc(doc(db, 'homepage_bento', id));
      setBentoItems(bentoItems.filter(item => item.id !== id));
      setItemToDelete(null);
      dispatch(setIsDirty(true));
    } catch (error) {
      console.error('Error deleting bento item:', error);
    }
  };

  const handleUpdateBentoItem = (id: string, updates: Partial<BentoItem>) => {
    setBentoItems(bentoItems.map(item => item.id === id ? { ...item, ...updates } : item));
    dispatch(setIsDirty(true));
  };

  const handleSaveAll = async () => {
    setSaving(true);
    try {
      const heroPromises = heroSlides.map((slide, index) => {
        const { id, ...data } = slide;
        return updateDoc(doc(db, 'homepage_hero', id), { ...data, order: index });
      });
      const carouselPromises = carouselItems.map((item, index) => {
        const { id, ...data } = item;
        return updateDoc(doc(db, 'homepage_carousel', id), { ...data, order: index });
      });
      const onSalePromises = onSaleItems.map((item, index) => {
        const { id, ...data } = item;
        return updateDoc(doc(db, 'homepage_onsale', id), { ...data, order: index });
      });
      const bentoPromises = bentoItems.map((item, index) => {
        const { id, ...data } = item;
        return updateDoc(doc(db, 'homepage_bento', id), { ...data, order: index });
      });
      const socialPromises = socialFeedItems.map((item, index) => {
        const { id, ...data } = item;
        return updateDoc(doc(db, 'homepage_social_feed', id), { ...data, order: index });
      });
      await Promise.all([...heroPromises, ...carouselPromises, ...onSalePromises, ...bentoPromises, ...socialPromises]);
      dispatch(setIsDirty(false));
      // Success - could add a toast here
    } catch (error) {
      console.error('Error saving changes:', error);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="p-8">Loading...</div>;

  const filteredProducts = products.filter(p => 
    p.name.toLowerCase().includes(productSearch.toLowerCase())
  );

  const selectedProduct = products.find(p => 
    p.id === (editingCarouselItem?.productId || editingOnSaleItem?.productId || (editingSocialFeedItem?.linkType === 'product' ? editingSocialFeedItem?.productId : ''))
  );

  const tabs = [
    { id: 'hero', label: 'Hero Banner' },
    { id: 'carousel', label: 'Featured Carousels' },
    { id: 'onsale', label: 'On Sale Band' },
    { id: 'social', label: 'Social Feed' },
    { id: 'bento', label: 'Bento Grid' },
  ];

  return (
    <div className="p-8 max-w-5xl mx-auto">
      <div className="flex justify-between items-center mb-8">
        <div>
          <h1 className="text-2xl font-bold">Homepage Management</h1>
          <p className="text-gray-500">Manage hero banners, carousels, and bento grid.</p>
        </div>
        <div className="flex gap-4">
          <button 
            onClick={handleSaveAll}
            disabled={saving}
            className="flex items-center gap-2 bg-emerald-600 text-white px-4 py-2 rounded-lg hover:bg-emerald-700 transition-colors disabled:opacity-50 relative"
          >
            <Save size={20} />
            {saving ? 'Saving...' : 'Save Changes'}
            {isDirty && !saving && (
              <span className="absolute -top-1 -right-1 w-3 h-3 bg-red-500 border-2 border-white rounded-full animate-pulse" />
            )}
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex border-b border-gray-200 mb-8 overflow-x-auto no-scrollbar">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => {
              if (isDirty && activeTab !== tab.id) {
                setPendingTab(tab.id);
              } else {
                setActiveTab(tab.id);
              }
            }}
            className={`px-6 py-3 text-sm font-bold transition-all border-b-2 whitespace-nowrap relative ${
              activeTab === tab.id 
                ? 'border-black text-black' 
                : 'border-transparent text-gray-400 hover:text-gray-600'
            }`}
          >
            {tab.label}
            {isDirty && activeTab === tab.id && (
              <span className="absolute top-2 right-2 w-1.5 h-1.5 bg-red-500 rounded-full" />
            )}
          </button>
        ))}
      </div>

      {activeTab === 'hero' && (
        <section className="mb-12">
          <h2 className="text-lg font-bold mb-4 flex items-center gap-2">
            Dynamic Hero Banner
            <span className="text-xs font-normal text-gray-400">(Drag to reorder)</span>
            <button 
              onClick={handleAddSlide}
              className="ml-auto flex items-center gap-1 text-xs bg-black text-white px-3 py-1 rounded-full hover:bg-gray-800 transition-colors"
            >
              <Plus size={14} />
              Add Hero Slide
            </button>
          </h2>
          
          <Reorder.Group axis="y" values={heroSlides} onReorder={(newOrder) => { setHeroSlides(newOrder); dispatch(setIsDirty(true)); }} className="space-y-4">
            {heroSlides.map((slide) => (
              <Reorder.Item 
                key={slide.id} 
                value={slide}
                className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm flex gap-4 items-center"
              >
                <div className="cursor-grab active:cursor-grabbing text-gray-300">
                  <GripVertical size={20} />
                </div>
                
                <div className="w-32 h-20 rounded-lg overflow-hidden bg-gray-100 flex-shrink-0">
                  {slide.imageUrl?.trim() ? (
                    <img src={slide.imageUrl.trim()} alt="" className="w-full h-full object-cover" />
                  ) : null}
                </div>

                <div className="flex-grow">
                  <h3 className="font-bold text-sm">{slide.title}</h3>
                  <p className="text-xs text-gray-500 line-clamp-1">{slide.subtitle}</p>
                </div>

                <div className="flex items-center gap-2">
                  <button 
                    onClick={() => setEditingSlide(slide)}
                    className="p-2 text-blue-600 bg-blue-50 rounded-lg hover:bg-blue-100 transition-colors"
                    title="Edit Slide"
                  >
                    <Edit2 size={18} />
                  </button>
                  <button 
                    onClick={() => handleUpdateSlide(slide.id, { isVisible: !slide.isVisible })}
                    className={`p-2 rounded-lg transition-colors ${slide.isVisible ? 'text-emerald-600 bg-emerald-50' : 'text-gray-400 bg-gray-50'}`}
                    title={slide.isVisible ? 'Hide Slide' : 'Show Slide'}
                  >
                    {slide.isVisible ? <Eye size={18} /> : <EyeOff size={18} />}
                  </button>
                  <button 
                    onClick={() => handleDeleteSlide(slide.id)}
                    className="p-2 text-red-600 bg-red-50 rounded-lg hover:bg-red-100 transition-colors"
                    title="Delete Slide"
                  >
                    <Trash2 size={18} />
                  </button>
                </div>
              </Reorder.Item>
            ))}
          </Reorder.Group>
        </section>
      )}

      {activeTab === 'carousel' && (
        <section className="mb-12">
          <h2 className="text-lg font-bold mb-4 flex items-center gap-2">
            Featured Product Carousel
            <span className="text-xs font-normal text-gray-400">(Drag to reorder)</span>
            <button 
              onClick={handleAddCarouselItem}
              className="ml-auto flex items-center gap-1 text-xs bg-black text-white px-3 py-1 rounded-full hover:bg-gray-800 transition-colors"
            >
              <Plus size={14} />
              Add Product
            </button>
          </h2>
          
          <Reorder.Group axis="y" values={carouselItems} onReorder={(newOrder) => { setCarouselItems(newOrder); dispatch(setIsDirty(true)); }} className="space-y-4">
            {carouselItems.map((item) => {
              const product = products.find(p => p.id === item.productId);
              return (
                <Reorder.Item 
                  key={item.id} 
                  value={item}
                  className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm flex gap-4 items-center"
                >
                  <div className="cursor-grab active:cursor-grabbing text-gray-300">
                    <GripVertical size={20} />
                  </div>
                  
                  <div className="w-16 h-16 rounded-lg overflow-hidden bg-gray-100 flex-shrink-0">
                    {product && getProductImageUrl(product) ? (
                      <img src={getProductImageUrl(product)} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-gray-400">
                        <X size={20} />
                      </div>
                    )}
                  </div>

                  <div className="flex-grow">
                    <h3 className="font-bold text-sm">{product?.name || 'Unknown Product'}</h3>
                    <p className="text-xs text-gray-500">{product ? `$${product.price}` : 'Product not found'}</p>
                  </div>

                  <div className="flex items-center gap-2">
                    <button 
                      onClick={() => setEditingCarouselItem(item)}
                      className="p-2 text-blue-600 bg-blue-50 rounded-lg hover:bg-blue-100 transition-colors"
                      title="Edit Carousel Item"
                    >
                      <Edit2 size={18} />
                    </button>
                    <button 
                      onClick={() => handleUpdateCarouselItem(item.id, { isVisible: !item.isVisible })}
                      className={`p-2 rounded-lg transition-colors ${item.isVisible ? 'text-emerald-600 bg-emerald-50' : 'text-gray-400 bg-gray-50'}`}
                      title={item.isVisible ? 'Hide Item' : 'Show Item'}
                    >
                      {item.isVisible ? <Eye size={18} /> : <EyeOff size={18} />}
                    </button>
                    <button 
                      onClick={() => handleDeleteCarouselItem(item.id)}
                      className="p-2 text-red-600 bg-red-50 rounded-lg hover:bg-red-100 transition-colors"
                      title="Delete Item"
                    >
                      <Trash2 size={18} />
                    </button>
                  </div>
                </Reorder.Item>
              );
            })}
          </Reorder.Group>
        </section>
      )}

      {activeTab === 'onsale' && (
        <section className="mb-12">
          <h2 className="text-lg font-bold mb-4 flex items-center gap-2">
            "On Sale" Value Band
            <span className="text-xs font-normal text-gray-400">(Drag to reorder)</span>
            <button 
              onClick={handleAddOnSaleItem}
              className="ml-auto flex items-center gap-1 text-xs bg-black text-white px-3 py-1 rounded-full hover:bg-gray-800 transition-colors"
            >
              <Plus size={14} />
              Add Sale Product
            </button>
          </h2>
          
          <Reorder.Group axis="y" values={onSaleItems} onReorder={(newOrder) => { setOnSaleItems(newOrder); dispatch(setIsDirty(true)); }} className="space-y-4">
            {onSaleItems.map((item) => {
              const product = products.find(p => p.id === item.productId);
              return (
                <Reorder.Item 
                  key={item.id} 
                  value={item}
                  className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm flex gap-4 items-center"
                >
                  <div className="cursor-grab active:cursor-grabbing text-gray-300">
                    <GripVertical size={20} />
                  </div>
                  
                  <div className="w-16 h-16 rounded-lg overflow-hidden bg-gray-100 flex-shrink-0">
                    {product && getProductImageUrl(product) ? (
                      <img src={getProductImageUrl(product)} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-gray-400">
                        <X size={20} />
                      </div>
                    )}
                  </div>

                  <div className="flex-grow">
                    <h3 className="font-bold text-sm">{product?.name || 'Unknown Product'}</h3>
                    <p className="text-xs text-gray-500">{product ? `$${product.price}` : 'Product not found'}</p>
                  </div>

                  <div className="flex items-center gap-2">
                    <button 
                      onClick={() => setEditingOnSaleItem(item)}
                      className="p-2 text-blue-600 bg-blue-50 rounded-lg hover:bg-blue-100 transition-colors"
                      title="Edit On Sale Item"
                    >
                      <Edit2 size={18} />
                    </button>
                    <button 
                      onClick={() => handleUpdateOnSaleItem(item.id, { isVisible: !item.isVisible })}
                      className={`p-2 rounded-lg transition-colors ${item.isVisible ? 'text-emerald-600 bg-emerald-50' : 'text-gray-400 bg-gray-50'}`}
                      title={item.isVisible ? 'Hide Item' : 'Show Item'}
                    >
                      {item.isVisible ? <Eye size={18} /> : <EyeOff size={18} />}
                    </button>
                    <button 
                      onClick={() => handleDeleteOnSaleItem(item.id)}
                      className="p-2 text-red-600 bg-red-50 rounded-lg hover:bg-red-100 transition-colors"
                      title="Delete Item"
                    >
                      <Trash2 size={18} />
                    </button>
                  </div>
                </Reorder.Item>
              );
            })}
          </Reorder.Group>
        </section>
      )}

      {/* Delete Confirmation Modal */}
      <AnimatePresence>
        {itemToDelete && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden p-6 text-center"
            >
              <div className="w-16 h-16 bg-red-50 text-red-600 rounded-full flex items-center justify-center mx-auto mb-4">
                <Trash2 size={32} />
              </div>
              <h3 className="text-xl font-bold mb-2 text-gray-900">Are you sure?</h3>
              <p className="text-gray-500 mb-6 text-sm">
                This action cannot be undone. This item will be permanently removed from the homepage.
              </p>
              <div className="flex gap-3">
                <button 
                  onClick={() => {
                    if (itemToDelete.type === 'hero') confirmDeleteSlide(itemToDelete.id);
                    if (itemToDelete.type === 'carousel') confirmDeleteCarouselItem(itemToDelete.id);
                    if (itemToDelete.type === 'onsale') confirmDeleteOnSaleItem(itemToDelete.id);
                    if (itemToDelete.type === 'social') confirmDeleteSocialFeedItem(itemToDelete.id);
                    if (itemToDelete.type === 'bento') confirmDeleteBentoItem(itemToDelete.id);
                  }}
                  className="flex-grow bg-red-600 text-white font-bold py-3 rounded-xl hover:bg-red-700 transition-all active:scale-[0.98]"
                >
                  Delete
                </button>
                <button 
                  onClick={() => setItemToDelete(null)}
                  className="flex-grow bg-gray-100 text-gray-600 font-bold py-3 rounded-xl hover:bg-gray-200 transition-all"
                >
                  Cancel
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Hero Edit Modal */}
      <AnimatePresence>
        {editingSlide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden"
            >
              <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50/50">
                <h3 className="font-bold text-lg">Edit Hero Slide</h3>
                <button 
                  onClick={() => setEditingSlide(null)}
                  className="p-2 hover:bg-gray-200 rounded-full transition-colors"
                >
                  <X size={20} />
                </button>
              </div>
              
              <div className="p-6 space-y-6">
                <div className="grid gap-4">
                  <div className="space-y-1">
                    <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Title</label>
                    <input 
                      type="text" 
                      value={editingSlide.title || ''}
                      onChange={(e) => { setEditingSlide({ ...editingSlide, title: e.target.value }); dispatch(setIsDirty(true)); }}
                      className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                      placeholder="Enter slide title"
                    />
                  </div>
                  
                  <div className="space-y-1">
                    <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Subtitle</label>
                    <textarea 
                      value={editingSlide.subtitle || ''}
                      onChange={(e) => { setEditingSlide({ ...editingSlide, subtitle: e.target.value }); dispatch(setIsDirty(true)); }}
                      className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all min-h-[100px] resize-none"
                      placeholder="Enter slide description"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Image URL</label>
                    <input 
                      type="text" 
                      value={editingSlide.imageUrl || ''}
                      onChange={(e) => { setEditingSlide({ ...editingSlide, imageUrl: e.target.value }); dispatch(setIsDirty(true)); }}
                      className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                      placeholder="https://images.unsplash.com/..."
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Link URL</label>
                    <input 
                      type="text" 
                      value={editingSlide.link || ''}
                      onChange={(e) => { setEditingSlide({ ...editingSlide, link: e.target.value }); dispatch(setIsDirty(true)); }}
                      className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                      placeholder="/products or https://..."
                    />
                  </div>
                </div>

                <div className="flex gap-3 pt-2">
                  <button 
                    onClick={() => {
                      handleUpdateSlide(editingSlide.id, editingSlide);
                      setEditingSlide(null);
                    }}
                    className="flex-grow bg-black text-white font-bold py-4 rounded-xl hover:bg-gray-800 transition-all active:scale-[0.98]"
                  >
                    Apply Changes
                  </button>
                  <button 
                    onClick={() => setEditingSlide(null)}
                    className="px-6 bg-gray-100 text-gray-600 font-bold py-4 rounded-xl hover:bg-gray-200 transition-all"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Bento Edit Modal */}
      <AnimatePresence>
        {editingSocialFeedItem && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden"
            >
              <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50/50">
                <h3 className="font-bold text-lg">Edit Social Feed Item</h3>
                <button 
                  onClick={() => {
                    setEditingSocialFeedItem(null);
                    setProductSearch('');
                    setIsDropdownOpen(false);
                  }}
                  className="p-2 hover:bg-gray-200 rounded-full transition-colors"
                >
                  <X size={20} />
                </button>
              </div>
              
              <div className="p-6 space-y-6">
                <div className="grid gap-4">
                  <div className="space-y-1">
                    <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Instagram Post URL</label>
                    <div className="flex gap-2">
                      <input 
                        type="text" 
                        value={editingSocialFeedItem.instagramUrl || ''}
                        onChange={(e) => setEditingSocialFeedItem({ ...editingSocialFeedItem, instagramUrl: e.target.value })}
                        className="flex-grow px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                        placeholder="https://www.instagram.com/p/..."
                      />
                      <button 
                        onClick={() => handleFetchInstagram(editingSocialFeedItem.instagramUrl || '')}
                        disabled={fetchingInstagram}
                        className="px-4 bg-black text-white rounded-xl font-bold text-xs uppercase tracking-widest hover:bg-gray-800 transition-all disabled:opacity-50"
                      >
                        {fetchingInstagram ? '...' : 'Fetch'}
                      </button>
                    </div>
                    {showManualSocialFields && (
                      <p className="text-[10px] text-amber-600 font-medium">Instagram blocked automated fetching. Please upload image and enter username manually.</p>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1">
                      <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Image Preview</label>
                      <div className="relative w-full aspect-square bg-gray-100 rounded-xl overflow-hidden border border-gray-200 group">
                        {editingSocialFeedItem.imageUrl ? (
                          <img src={editingSocialFeedItem.imageUrl} alt="" className="w-full h-full object-cover" />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-gray-300">No Image</div>
                        )}
                        <label className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center cursor-pointer transition-opacity">
                          <Upload className="text-white" size={24} />
                          <input type="file" className="hidden" accept="image/*" onChange={handleSocialFileChange} />
                        </label>
                      </div>
                    </div>
                    <div className="space-y-4">
                      <div className="space-y-1">
                        <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Profile Avatar</label>
                        <div className="flex items-center gap-3">
                          <div className="w-12 h-12 rounded-full bg-black flex items-center justify-center text-white border border-gray-100 overflow-hidden relative group/avatar">
                            {editingSocialFeedItem.user_avatar_url ? (
                              <img src={editingSocialFeedItem.user_avatar_url} alt="" className="w-full h-full object-cover" />
                            ) : (
                              <span className="text-[8px] font-bold tracking-tighter">NL</span>
                            )}
                            <label className="absolute inset-0 bg-black/40 opacity-0 group-hover/avatar:opacity-100 flex items-center justify-center cursor-pointer transition-opacity">
                              <Upload className="text-white" size={14} />
                              <input type="file" className="hidden" accept="image/*" onChange={(e) => handleSocialFileChange(e, 'avatar')} />
                            </label>
                          </div>
                          <div className="flex-grow">
                            <input 
                              type="text" 
                              value={editingSocialFeedItem.user_avatar_url || ''}
                              onChange={(e) => { setEditingSocialFeedItem({ ...editingSocialFeedItem, user_avatar_url: e.target.value }); dispatch(setIsDirty(true)); }}
                              className="w-full px-4 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                              placeholder="Avatar URL"
                            />
                          </div>
                        </div>
                      </div>

                      <div className="space-y-1">
                        <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Username</label>
                        <input 
                          type="text" 
                          value={editingSocialFeedItem.username || ''}
                          onChange={(e) => { setEditingSocialFeedItem({ ...editingSocialFeedItem, username: e.target.value }); dispatch(setIsDirty(true)); }}
                          className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                          placeholder="e.g. user123"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Link Type</label>
                        <div className="flex p-1 bg-gray-100 rounded-xl">
                          <button
                            onClick={() => { setEditingSocialFeedItem({ ...editingSocialFeedItem, linkType: 'product' }); dispatch(setIsDirty(true)); }}
                            className={`flex-1 py-2 text-[10px] font-bold uppercase tracking-widest rounded-lg transition-all ${editingSocialFeedItem.linkType === 'product' ? 'bg-white text-black shadow-sm' : 'text-gray-400'}`}
                          >
                            Product
                          </button>
                          <button
                            onClick={() => { setEditingSocialFeedItem({ ...editingSocialFeedItem, linkType: 'category' }); dispatch(setIsDirty(true)); }}
                            className={`flex-1 py-2 text-[10px] font-bold uppercase tracking-widest rounded-lg transition-all ${editingSocialFeedItem.linkType === 'category' ? 'bg-white text-black shadow-sm' : 'text-gray-400'}`}
                          >
                            Category
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {editingSocialFeedItem.linkType === 'product' ? (
                    <div className="space-y-1 relative">
                      <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Linked Product</label>
                      <div className="relative">
                        <div className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">
                          <Search size={18} />
                        </div>
                        <input 
                          type="text" 
                          value={productSearch}
                          onChange={(e) => {
                            setProductSearch(e.target.value);
                            setIsDropdownOpen(true);
                          }}
                          onFocus={() => setIsDropdownOpen(true)}
                          placeholder="Search products..."
                          className="w-full pl-10 pr-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                        />
                        {isDropdownOpen && (
                          <div className="absolute z-10 w-full mt-1 bg-white border border-gray-200 rounded-xl shadow-xl max-h-60 overflow-y-auto">
                            {filteredProducts.length > 0 ? (
                              filteredProducts.map(p => (
                                <button
                                  key={p.id}
                                  onClick={() => {
                                    setEditingSocialFeedItem({ ...editingSocialFeedItem, productId: p.id });
                                    setProductSearch(p.name);
                                    setIsDropdownOpen(false);
                                  }}
                                  className="w-full px-4 py-3 text-left hover:bg-gray-50 flex items-center justify-between transition-colors border-b border-gray-50 last:border-0"
                                >
                                  <div className="flex items-center gap-3">
                                    <div className="w-8 h-8 rounded bg-gray-100 overflow-hidden">
                                      {getProductImageUrl(p) ? (
                                        <img src={getProductImageUrl(p)} alt="" className="w-full h-full object-cover" />
                                      ) : null}
                                    </div>
                                    <span className="font-medium text-sm">{p.name}</span>
                                  </div>
                                  <span className="text-xs text-gray-400">${p.price}</span>
                                </button>
                              ))
                            ) : (
                              <div className="px-4 py-3 text-sm text-gray-500 italic">No products found</div>
                            )}
                          </div>
                        )}
                      </div>
                      
                      {selectedProduct && !isDropdownOpen && (
                        <div className="mt-2 p-3 bg-emerald-50 border border-emerald-100 rounded-xl flex items-center gap-3">
                          <div className="w-10 h-10 rounded bg-white overflow-hidden border border-emerald-200">
                            {getProductImageUrl(selectedProduct) ? (
                              <img src={getProductImageUrl(selectedProduct)} alt="" className="w-full h-full object-cover" />
                            ) : null}
                          </div>
                          <div>
                            <p className="text-xs font-bold text-emerald-800 uppercase tracking-wider">Selected Product</p>
                            <p className="text-sm font-medium text-emerald-900">{selectedProduct.name}</p>
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Linked Category</label>
                      <select 
                        value={editingSocialFeedItem.categoryId || ''}
                        onChange={(e) => { setEditingSocialFeedItem({ ...editingSocialFeedItem, categoryId: e.target.value }); dispatch(setIsDirty(true)); }}
                        className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                      >
                        <option value="">Select a category</option>
                        {categories.map(cat => (
                          <option key={cat.id} value={cat.id}>{cat.name}</option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                <div className="flex gap-3 pt-2">
                  <button 
                    onClick={() => {
                      handleUpdateSocialFeedItem(editingSocialFeedItem.id, editingSocialFeedItem);
                      setEditingSocialFeedItem(null);
                      setProductSearch('');
                      setIsDropdownOpen(false);
                    }}
                    className="flex-grow bg-black text-white font-bold py-4 rounded-xl hover:bg-gray-800 transition-all active:scale-[0.98]"
                  >
                    Apply Changes
                  </button>
                  <button 
                    onClick={() => {
                      setEditingSocialFeedItem(null);
                      setProductSearch('');
                      setIsDropdownOpen(false);
                    }}
                    className="px-6 bg-gray-100 text-gray-600 font-bold py-4 rounded-xl hover:bg-gray-200 transition-all"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {editingBentoItem && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden"
            >
              <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50/50">
                <h3 className="font-bold text-lg">Edit Bento Item</h3>
                <button 
                  onClick={() => setEditingBentoItem(null)}
                  className="p-2 hover:bg-gray-200 rounded-full transition-colors"
                >
                  <X size={20} />
                </button>
              </div>
              
              <div className="p-6 space-y-6">
                <div className="grid gap-4">
                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1">
                      <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Title</label>
                      <input 
                        type="text" 
                        value={editingBentoItem.title || ''}
                        onChange={(e) => { setEditingBentoItem({ ...editingBentoItem, title: e.target.value }); dispatch(setIsDirty(true)); }}
                        className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                        placeholder="Item title"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Grid Span</label>
                      <select 
                        value={editingBentoItem.span || 'small'}
                        onChange={(e) => { setEditingBentoItem({ ...editingBentoItem, span: e.target.value as any }); dispatch(setIsDirty(true)); }}
                        className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                      >
                        <option value="small">Small (1x1)</option>
                        <option value="medium">Medium (2x1)</option>
                        <option value="large">Large (2x2)</option>
                      </select>
                    </div>
                  </div>
                  
                  <div className="space-y-1">
                    <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Subtitle</label>
                    <input 
                      type="text" 
                      value={editingBentoItem.subtitle || ''}
                      onChange={(e) => { setEditingBentoItem({ ...editingBentoItem, subtitle: e.target.value }); dispatch(setIsDirty(true)); }}
                      className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                      placeholder="Short description"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Image URL</label>
                    <input 
                      type="text" 
                      value={editingBentoItem.imageUrl || ''}
                      onChange={(e) => { setEditingBentoItem({ ...editingBentoItem, imageUrl: e.target.value }); dispatch(setIsDirty(true)); }}
                      className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                      placeholder="https://images.unsplash.com/..."
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Link URL</label>
                    <input 
                      type="text" 
                      value={editingBentoItem.link || ''}
                      onChange={(e) => { setEditingBentoItem({ ...editingBentoItem, link: e.target.value }); dispatch(setIsDirty(true)); }}
                      className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                      placeholder="/products or https://..."
                    />
                  </div>
                </div>

                <div className="flex gap-3 pt-2">
                  <button 
                    onClick={() => {
                      handleUpdateBentoItem(editingBentoItem.id, editingBentoItem);
                      setEditingBentoItem(null);
                    }}
                    className="flex-grow bg-black text-white font-bold py-4 rounded-xl hover:bg-gray-800 transition-all active:scale-[0.98]"
                  >
                    Apply Changes
                  </button>
                  <button 
                    onClick={() => setEditingBentoItem(null)}
                    className="px-6 bg-gray-100 text-gray-600 font-bold py-4 rounded-xl hover:bg-gray-200 transition-all"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {(editingCarouselItem || editingOnSaleItem) && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden"
            >
              <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50/50">
                <h3 className="font-bold text-lg">Edit {editingCarouselItem ? 'Carousel' : 'On Sale'} Item</h3>
                <button 
                  onClick={() => {
                    setEditingCarouselItem(null);
                    setEditingOnSaleItem(null);
                  }}
                  className="p-2 hover:bg-gray-200 rounded-full transition-colors"
                >
                  <X size={20} />
                </button>
              </div>
              
              <div className="p-6 space-y-6">
                <div className="grid gap-4">
                  <div className="space-y-1 relative">
                    <label className="text-xs font-bold text-gray-400 uppercase tracking-wider">Select Product</label>
                    <div className="relative">
                      <div className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">
                        <Search size={18} />
                      </div>
                      <input 
                        type="text"
                        placeholder="Search products..."
                        value={productSearch || ''}
                        onChange={(e) => {
                          setProductSearch(e.target.value);
                          setIsDropdownOpen(true);
                          dispatch(setIsDirty(true));
                        }}
                        onFocus={() => setIsDropdownOpen(true)}
                        className="w-full pl-10 pr-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-black focus:border-transparent outline-none transition-all"
                      />
                    </div>
                    
                    {isDropdownOpen && (
                      <div className="absolute z-10 w-full mt-1 bg-white border border-gray-200 rounded-xl shadow-xl max-h-60 overflow-y-auto">
                        {filteredProducts.length > 0 ? (
                          filteredProducts.map(p => (
                            <button
                              key={p.id}
                              onClick={() => {
                                if (editingCarouselItem) {
                                  setEditingCarouselItem({ ...editingCarouselItem, productId: p.id });
                                } else if (editingOnSaleItem) {
                                  setEditingOnSaleItem({ ...editingOnSaleItem, productId: p.id });
                                }
                                setProductSearch(p.name);
                                setIsDropdownOpen(false);
                                dispatch(setIsDirty(true));
                              }}
                              className="w-full px-4 py-3 text-left hover:bg-gray-50 flex items-center justify-between transition-colors border-b border-gray-50 last:border-0"
                            >
                              <div className="flex items-center gap-3">
                                <div className="w-8 h-8 rounded bg-gray-100 overflow-hidden">
                                  {getProductImageUrl(p) ? (
                                    <img src={getProductImageUrl(p)} alt="" className="w-full h-full object-cover" />
                                  ) : null}
                                </div>
                                <span className="font-medium text-sm">{p.name}</span>
                              </div>
                              <span className="text-xs text-gray-400">${p.price}</span>
                            </button>
                          ))
                        ) : (
                          <div className="px-4 py-3 text-sm text-gray-500 italic">No products found</div>
                        )}
                      </div>
                    )}
                    
                    {selectedProduct && !isDropdownOpen && (
                      <div className="mt-2 p-3 bg-emerald-50 border border-emerald-100 rounded-xl flex items-center gap-3">
                        <div className="w-10 h-10 rounded bg-white overflow-hidden border border-emerald-200">
                          {getProductImageUrl(selectedProduct) ? (
                            <img src={getProductImageUrl(selectedProduct)} alt="" className="w-full h-full object-cover" />
                          ) : null}
                        </div>
                        <div>
                          <p className="text-xs font-bold text-emerald-800 uppercase tracking-wider">Selected Product</p>
                          <p className="text-sm font-medium text-emerald-900">{selectedProduct.name}</p>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex gap-3 pt-2">
                  <button 
                    onClick={() => {
                      if (editingCarouselItem) {
                        handleUpdateCarouselItem(editingCarouselItem.id, editingCarouselItem);
                        setEditingCarouselItem(null);
                      } else if (editingOnSaleItem) {
                        handleUpdateOnSaleItem(editingOnSaleItem.id, editingOnSaleItem);
                        setEditingOnSaleItem(null);
                      }
                    }}
                    className="flex-grow bg-black text-white font-bold py-4 rounded-xl hover:bg-gray-800 transition-all active:scale-[0.98]"
                  >
                    Apply Changes
                  </button>
                  <button 
                    onClick={() => {
                      setEditingCarouselItem(null);
                      setEditingOnSaleItem(null);
                    }}
                    className="px-6 bg-gray-100 text-gray-600 font-bold py-4 rounded-xl hover:bg-gray-200 transition-all"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {activeTab === 'social' && (
        <section className="mb-12">
          <h2 className="text-lg font-bold mb-4 flex items-center gap-2">
            Shoppable Social Feed
            <span className="text-xs font-normal text-gray-400">(Drag to reorder)</span>
            <button 
              onClick={handleAddSocialFeedItem}
              className="ml-auto flex items-center gap-1 text-xs bg-black text-white px-3 py-1 rounded-full hover:bg-gray-800 transition-colors"
            >
              <Plus size={14} />
              Add Feed Item
            </button>
          </h2>
          
          <Reorder.Group axis="y" values={socialFeedItems} onReorder={(newOrder) => { setSocialFeedItems(newOrder); dispatch(setIsDirty(true)); }} className="space-y-4">
            {socialFeedItems.map((item) => (
              <Reorder.Item 
                key={item.id} 
                value={item}
                className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm flex gap-4 items-center"
              >
                <div className="cursor-grab active:cursor-grabbing text-gray-300">
                  <GripVertical size={20} />
                </div>
                
                <div className="w-16 h-16 rounded-lg overflow-hidden bg-gray-100 flex-shrink-0">
                  {item.imageUrl?.trim() ? (
                    <img src={item.imageUrl.trim()} alt="" className="w-full h-full object-cover" />
                  ) : null}
                </div>

                <div className="flex-grow">
                  <h3 className="font-bold text-sm">@{item.username}</h3>
                  <p className="text-xs text-gray-500">
                    {item.linkType === 'category' 
                      ? `Linked Category: ${categories.find(c => c.id === item.categoryId)?.name || 'None'}`
                      : `Linked Product: ${products.find(p => p.id === item.productId)?.name || 'None'}`
                    }
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button 
                    onClick={() => setEditingSocialFeedItem(item)}
                    className="p-2 text-blue-600 bg-blue-50 rounded-lg hover:bg-blue-100 transition-colors"
                    title="Edit Feed Item"
                  >
                    <Edit2 size={18} />
                  </button>
                  <button 
                    onClick={() => handleUpdateSocialFeedItem(item.id, { isVisible: !item.isVisible })}
                    className={`p-2 rounded-lg transition-colors ${item.isVisible ? 'text-emerald-600 bg-emerald-50' : 'text-gray-400 bg-gray-50'}`}
                    title={item.isVisible ? 'Hide Item' : 'Show Item'}
                  >
                    {item.isVisible ? <Eye size={18} /> : <EyeOff size={18} />}
                  </button>
                  <button 
                    onClick={() => handleDeleteSocialFeedItem(item.id)}
                    className="p-2 text-red-600 bg-red-50 rounded-lg hover:bg-red-100 transition-colors"
                    title="Delete Item"
                  >
                    <Trash2 size={18} />
                  </button>
                </div>
              </Reorder.Item>
            ))}
          </Reorder.Group>
        </section>
      )}

      {activeTab === 'bento' && (
        <section className="mb-12">
          <h2 className="text-lg font-bold mb-4 flex items-center gap-2">
            Asymmetric Bento Grid
            <span className="text-xs font-normal text-gray-400">(Drag to reorder)</span>
            <button 
              onClick={handleAddBentoItem}
              className="ml-auto flex items-center gap-1 text-xs bg-black text-white px-3 py-1 rounded-full hover:bg-gray-800 transition-colors"
            >
              <Plus size={14} />
              Add Bento Item
            </button>
          </h2>
          
          <Reorder.Group axis="y" values={bentoItems} onReorder={(newOrder) => { setBentoItems(newOrder); dispatch(setIsDirty(true)); }} className="space-y-4">
            {bentoItems.map((item) => (
              <Reorder.Item 
                key={item.id} 
                value={item}
                className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm flex gap-4 items-center"
              >
                <div className="cursor-grab active:cursor-grabbing text-gray-300">
                  <GripVertical size={20} />
                </div>
                
                <div className="w-24 h-16 rounded-lg overflow-hidden bg-gray-100 flex-shrink-0">
                  {item.imageUrl?.trim() ? (
                    <img src={item.imageUrl.trim()} alt="" className="w-full h-full object-cover" />
                  ) : null}
                </div>

                <div className="flex-grow">
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-sm">{item.title}</h3>
                    <span className="text-[10px] px-2 py-0.5 bg-gray-100 rounded-full font-medium uppercase tracking-wider text-gray-500">
                      {item.span}
                    </span>
                  </div>
                  <p className="text-xs text-gray-500 line-clamp-1">{item.subtitle}</p>
                </div>

                <div className="flex items-center gap-2">
                  <button 
                    onClick={() => setEditingBentoItem(item)}
                    className="p-2 text-blue-600 bg-blue-50 rounded-lg hover:bg-blue-100 transition-colors"
                    title="Edit Bento Item"
                  >
                    <Edit2 size={18} />
                  </button>
                  <button 
                    onClick={() => handleUpdateBentoItem(item.id, { isVisible: !item.isVisible })}
                    className={`p-2 rounded-lg transition-colors ${item.isVisible ? 'text-emerald-600 bg-emerald-50' : 'text-gray-400 bg-gray-50'}`}
                    title={item.isVisible ? 'Hide Item' : 'Show Item'}
                  >
                    {item.isVisible ? <Eye size={18} /> : <EyeOff size={18} />}
                  </button>
                  <button 
                    onClick={() => handleDeleteBentoItem(item.id)}
                    className="p-2 text-red-600 bg-red-50 rounded-lg hover:bg-red-100 transition-colors"
                    title="Delete Item"
                  >
                    <Trash2 size={18} />
                  </button>
                </div>
              </Reorder.Item>
            ))}
          </Reorder.Group>
        </section>
      )}
      {/* Internal Navigation Guard Modal */}
      <AnimatePresence>
        {pendingTab && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setPendingTab(null)}
              className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative bg-white rounded-3xl shadow-2xl p-8 max-w-sm w-full overflow-hidden"
            >
              <div className="flex flex-col items-center text-center">
                <div className="w-16 h-16 bg-red-50 text-red-600 rounded-full flex items-center justify-center mb-6">
                  <AlertTriangle size={32} />
                </div>
                <h3 className="text-xl font-bold text-gray-900 mb-2">Unsaved Changes</h3>
                <p className="text-gray-500 mb-8">
                  You have unsaved changes in this section. Switching tabs will discard these changes.
                </p>
                <div className="flex flex-col w-full gap-3">
                  <button
                    onClick={() => {
                      dispatch(setIsDirty(false));
                      setActiveTab(pendingTab);
                      setPendingTab(null);
                    }}
                    className="w-full py-4 bg-red-600 text-white font-bold rounded-2xl hover:bg-red-700 transition-colors shadow-lg shadow-red-200"
                  >
                    Discard & Switch Tab
                  </button>
                  <button
                    onClick={() => setPendingTab(null)}
                    className="w-full py-4 bg-gray-100 text-gray-700 font-bold rounded-2xl hover:bg-gray-200 transition-colors"
                  >
                    Stay Here
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
