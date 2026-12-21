import React, { useState, useEffect } from 'react';
import { Plus, Edit2, Trash2, ToggleLeft, ToggleRight, Megaphone, Calendar, DollarSign, Layout, Palette } from 'lucide-react';
import { collection, query, onSnapshot, deleteDoc, doc, updateDoc, getDocs } from 'firebase/firestore';
import { db } from '../../firebase';
import { motion, AnimatePresence } from 'motion/react';
import BannerForm from './BannerForm';

interface Banner {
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

export default function AdminBanners() {
  const [banners, setBanners] = useState<Banner[]>([]);
  const [loading, setLoading] = useState(true);
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingBanner, setEditingBanner] = useState<Banner | null>(null);

  useEffect(() => {
    const q = query(collection(db, 'banners'));
    const unsubscribe = onSnapshot(q, (snapshot) => {
      const bannerData = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as Banner[];
      setBanners(bannerData);
      setLoading(false);
    });

    return () => unsubscribe();
  }, []);

  const handleDelete = async (id: string) => {
    if (window.confirm('Are you sure you want to delete this banner?')) {
      try {
        await deleteDoc(doc(db, 'banners', id));
      } catch (error) {
        console.error('Error deleting banner:', error);
      }
    }
  };

  const toggleStatus = async (banner: Banner) => {
    try {
      await updateDoc(doc(db, 'banners', banner.id), {
        isActive: !banner.isActive
      });
    } catch (error) {
      console.error('Error toggling banner status:', error);
    }
  };

  const openAddForm = () => {
    setEditingBanner(null);
    setIsFormOpen(true);
  };

  const openEditForm = (banner: Banner) => {
    setEditingBanner(banner);
    setIsFormOpen(true);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-zinc-900"></div>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <div className="flex justify-between items-end">
        <div>
          <h1 className="text-4xl font-bold tracking-tight text-zinc-900">Banner Management</h1>
          <p className="text-zinc-500 mt-2">Create and manage promotional banners for your store.</p>
        </div>
        <button
          onClick={openAddForm}
          className="flex items-center space-x-2 bg-zinc-900 text-white px-6 py-3 rounded-2xl font-bold hover:bg-zinc-800 transition-all shadow-lg shadow-zinc-200 active:scale-95"
        >
          <Plus size={20} />
          <span>Create Banner</span>
        </button>
      </div>

      <div className="grid grid-cols-1 gap-6">
        {banners.length === 0 ? (
          <div className="bg-white rounded-[32px] border-2 border-dashed border-zinc-200 p-20 text-center">
            <div className="w-20 h-20 bg-zinc-50 rounded-full flex items-center justify-center mx-auto mb-6">
              <Megaphone size={40} className="text-zinc-300" />
            </div>
            <h3 className="text-xl font-bold text-zinc-900 mb-2">No Banners Found</h3>
            <p className="text-zinc-500 mb-8">Start by creating your first promotional banner.</p>
            <button
              onClick={openAddForm}
              className="text-zinc-900 font-bold hover:underline"
            >
              Create Banner
            </button>
          </div>
        ) : (
          banners.map((banner) => (
            <motion.div
              layout
              key={banner.id}
              className="bg-white rounded-[32px] border border-zinc-200 p-8 shadow-sm hover:shadow-md transition-all group"
            >
              <div className="flex items-start justify-between">
                <div className="flex items-start space-x-6">
                  <div 
                    className="w-16 h-16 rounded-2xl flex items-center justify-center shadow-inner"
                    style={{ backgroundColor: banner.bgColor || '#F4F4F5' }}
                  >
                    <Megaphone size={24} style={{ color: banner.textColor || '#18181B' }} />
                  </div>
                  <div className="space-y-2">
                    <div className="flex items-center space-x-3">
                      <h3 className="text-xl font-bold text-zinc-900">{banner.title}</h3>
                      <span className={`px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider ${
                        banner.isActive ? 'bg-emerald-50 text-emerald-600' : 'bg-zinc-100 text-zinc-500'
                      }`}>
                        {banner.isActive ? 'Active' : 'Inactive'}
                      </span>
                    </div>
                    
                    <div className="flex flex-wrap gap-4 text-sm text-zinc-500">
                      <div className="flex items-center space-x-1.5">
                        <Layout size={14} />
                        <span className="capitalize">{banner.placement.replace('_', ' ')}</span>
                      </div>
                      {banner.minCartValue && (
                        <div className="flex items-center space-x-1.5">
                          <DollarSign size={14} />
                          <span>Min: ${banner.minCartValue}</span>
                        </div>
                      )}
                      <div className="flex items-center space-x-1.5">
                        <Calendar size={14} />
                        <span>
                          {new Date(banner.startDate.seconds * 1000).toLocaleDateString()} - {new Date(banner.endDate.seconds * 1000).toLocaleDateString()}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex items-center space-x-2">
                  <button
                    onClick={() => toggleStatus(banner)}
                    className={`p-3 rounded-xl transition-all ${
                      banner.isActive ? 'text-emerald-600 bg-emerald-50 hover:bg-emerald-100' : 'text-zinc-400 bg-zinc-50 hover:bg-zinc-100'
                    }`}
                    title={banner.isActive ? 'Deactivate' : 'Activate'}
                  >
                    {banner.isActive ? <ToggleRight size={20} /> : <ToggleLeft size={20} />}
                  </button>
                  <button
                    onClick={() => openEditForm(banner)}
                    className="p-3 text-zinc-400 hover:text-zinc-900 hover:bg-zinc-50 rounded-xl transition-all"
                    title="Edit"
                  >
                    <Edit2 size={20} />
                  </button>
                  <button
                    onClick={() => handleDelete(banner.id)}
                    className="p-3 text-zinc-400 hover:text-red-600 hover:bg-red-50 rounded-xl transition-all"
                    title="Delete"
                  >
                    <Trash2 size={20} />
                  </button>
                </div>
              </div>

              {/* Preview Section */}
              <div className="mt-8 pt-8 border-t border-zinc-100">
                <p className="text-[10px] font-bold text-zinc-400 uppercase tracking-widest mb-4">Live Preview</p>
                <div 
                  className="w-full p-4 rounded-2xl flex items-center justify-center text-center font-medium shadow-sm"
                  style={{ 
                    backgroundColor: banner.bgColor || '#F4F4F5',
                    color: banner.textColor || '#18181B'
                  }}
                >
                  {banner.title}
                </div>
              </div>
            </motion.div>
          ))
        )}
      </div>

      <AnimatePresence>
        {isFormOpen && (
          <BannerForm 
            banner={editingBanner} 
            onClose={() => setIsFormOpen(false)} 
          />
        )}
      </AnimatePresence>
    </div>
  );
}
