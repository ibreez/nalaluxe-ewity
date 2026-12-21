import React, { useState, useEffect } from 'react';
import { X, Megaphone, Calendar, DollarSign, Layout, Palette, Image as ImageIcon, Link as LinkIcon } from 'lucide-react';
import { collection, getDocs, addDoc, updateDoc, doc, Timestamp } from 'firebase/firestore';
import { db } from '../../firebase';
import { motion } from 'motion/react';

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

interface DiscountCode {
  id: string;
  code: string;
}

interface BannerFormProps {
  banner: Banner | null;
  onClose: () => void;
}

export default function BannerForm({ banner, onClose }: BannerFormProps) {
  const [discountCodes, setDiscountCodes] = useState<DiscountCode[]>([]);
  const [formData, setFormData] = useState({
    title: banner?.title || '',
    discountCodeId: banner?.discountCodeId || '',
    minCartValue: banner?.minCartValue?.toString() || '',
    imageUrl: banner?.imageUrl || '',
    bgColor: banner?.bgColor || '#000000',
    textColor: banner?.textColor || '#FFFFFF',
    placement: banner?.placement || 'global_header',
    isActive: banner?.isActive ?? true,
    startDate: banner?.startDate ? new Date(banner.startDate.seconds * 1000).toISOString().slice(0, 16) : new Date().toISOString().slice(0, 16),
    endDate: banner?.endDate ? new Date(banner.endDate.seconds * 1000).toISOString().slice(0, 16) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 16),
  });

  useEffect(() => {
    const fetchDiscountCodes = async () => {
      const snapshot = await getDocs(collection(db, 'discountCodes'));
      const codes = snapshot.docs.map(doc => ({
        id: doc.id,
        code: doc.data().code
      }));
      setDiscountCodes(codes);
    };
    fetchDiscountCodes();
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const data = {
      ...formData,
      minCartValue: formData.minCartValue ? Number(formData.minCartValue) : null,
      startDate: Timestamp.fromDate(new Date(formData.startDate)),
      endDate: Timestamp.fromDate(new Date(formData.endDate)),
    };

    try {
      if (banner) {
        await updateDoc(doc(db, 'banners', banner.id), data);
      } else {
        await addDoc(collection(db, 'banners'), data);
      }
      onClose();
    } catch (error) {
      console.error('Error saving banner:', error);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={onClose}
        className="absolute inset-0 bg-zinc-900/40 backdrop-blur-md"
      />
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 20 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 20 }}
        className="relative bg-white rounded-[40px] shadow-2xl p-10 max-w-2xl w-full overflow-y-auto max-h-[90vh] border border-zinc-100 custom-scrollbar"
      >
        <div className="flex justify-between items-center mb-10">
          <div className="flex items-center space-x-4">
            <div className="w-12 h-12 bg-zinc-900 text-white rounded-2xl flex items-center justify-center">
              <Megaphone size={24} />
            </div>
            <div>
              <h2 className="text-2xl font-bold text-zinc-900">{banner ? 'Edit Banner' : 'New Banner'}</h2>
              <p className="text-zinc-400 text-sm font-medium">Configure your promotional message</p>
            </div>
          </div>
          <button onClick={onClose} className="p-3 hover:bg-zinc-50 rounded-2xl transition-colors text-zinc-400">
            <X size={24} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-8">
          <div className="space-y-3">
            <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Banner Title / Caption</label>
            <input 
              type="text"
              required
              value={formData.title}
              onChange={e => setFormData({ ...formData, title: e.target.value })}
              placeholder="Get 20% off on your first order!"
              className="w-full px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-bold text-zinc-900"
            />
          </div>

          <div className="grid grid-cols-2 gap-8">
            <div className="space-y-3">
              <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Linked Discount Code</label>
              <div className="relative">
                <LinkIcon className="absolute left-6 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
                <select 
                  value={formData.discountCodeId}
                  onChange={e => setFormData({ ...formData, discountCodeId: e.target.value })}
                  className="w-full pl-14 pr-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-bold text-zinc-900 appearance-none"
                >
                  <option value="">No Discount Linked</option>
                  {discountCodes.map(code => (
                    <option key={code.id} value={code.id}>{code.code}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="space-y-3">
              <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Min. Cart Value</label>
              <div className="relative">
                <DollarSign className="absolute left-6 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
                <input 
                  type="number"
                  min="0"
                  value={formData.minCartValue}
                  onChange={e => setFormData({ ...formData, minCartValue: e.target.value })}
                  placeholder="0.00"
                  className="w-full pl-14 pr-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-bold text-zinc-900"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-8">
            <div className="space-y-3">
              <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Background Color</label>
              <div className="flex items-center space-x-3">
                <input 
                  type="color"
                  value={formData.bgColor}
                  onChange={e => setFormData({ ...formData, bgColor: e.target.value })}
                  className="w-14 h-14 rounded-2xl border-none cursor-pointer p-0 overflow-hidden"
                />
                <input 
                  type="text"
                  value={formData.bgColor}
                  onChange={e => setFormData({ ...formData, bgColor: e.target.value })}
                  className="flex-1 px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-mono font-bold text-zinc-900"
                />
              </div>
            </div>
            <div className="space-y-3">
              <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Text Color</label>
              <div className="flex items-center space-x-3">
                <input 
                  type="color"
                  value={formData.textColor}
                  onChange={e => setFormData({ ...formData, textColor: e.target.value })}
                  className="w-14 h-14 rounded-2xl border-none cursor-pointer p-0 overflow-hidden"
                />
                <input 
                  type="text"
                  value={formData.textColor}
                  onChange={e => setFormData({ ...formData, textColor: e.target.value })}
                  className="flex-1 px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-mono font-bold text-zinc-900"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-8">
            <div className="space-y-3">
              <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Placement</label>
              <div className="relative">
                <Layout className="absolute left-6 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
                <select 
                  value={formData.placement}
                  onChange={e => setFormData({ ...formData, placement: e.target.value as any })}
                  className="w-full pl-14 pr-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-bold text-zinc-900 appearance-none"
                >
                  <option value="global_header">Global Header</option>
                  <option value="cart_page">Cart Page</option>
                  <option value="category_page">Category Pages</option>
                </select>
              </div>
            </div>
            <div className="space-y-3">
              <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Banner Image URL (Optional)</label>
              <div className="relative">
                <ImageIcon className="absolute left-6 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
                <input 
                  type="url"
                  value={formData.imageUrl}
                  onChange={e => setFormData({ ...formData, imageUrl: e.target.value })}
                  placeholder="https://example.com/image.png"
                  className="w-full pl-14 pr-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-bold text-zinc-900"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-8">
            <div className="space-y-3">
              <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Start Date</label>
              <div className="relative">
                <Calendar className="absolute left-6 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
                <input 
                  type="datetime-local"
                  required
                  value={formData.startDate}
                  onChange={e => setFormData({ ...formData, startDate: e.target.value })}
                  className="w-full pl-14 pr-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all text-sm font-bold text-zinc-900"
                />
              </div>
            </div>
            <div className="space-y-3">
              <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">End Date</label>
              <div className="relative">
                <Calendar className="absolute left-6 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
                <input 
                  type="datetime-local"
                  required
                  value={formData.endDate}
                  onChange={e => setFormData({ ...formData, endDate: e.target.value })}
                  className="w-full pl-14 pr-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all text-sm font-bold text-zinc-900"
                />
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl">
            <div className="flex items-center space-x-3">
              <div className={`w-2 h-2 rounded-full ${formData.isActive ? 'bg-emerald-500' : 'bg-zinc-300'}`} />
              <span className="text-sm font-bold text-zinc-900">Active Status</span>
            </div>
            <button
              type="button"
              onClick={() => setFormData({ ...formData, isActive: !formData.isActive })}
              className={`w-12 h-6 rounded-full transition-all relative ${formData.isActive ? 'bg-zinc-900' : 'bg-zinc-200'}`}
            >
              <motion.div 
                animate={{ x: formData.isActive ? 26 : 2 }}
                className="absolute top-1 left-0 w-4 h-4 bg-white rounded-full shadow-sm"
              />
            </button>
          </div>

          <div className="pt-6 flex gap-4">
            <button 
              type="submit"
              className="flex-grow bg-zinc-900 text-white font-bold py-5 rounded-2xl hover:bg-zinc-800 transition-all active:scale-[0.98] shadow-lg shadow-zinc-100"
            >
              {banner ? 'Update Banner' : 'Create Banner'}
            </button>
            <button 
              type="button"
              onClick={onClose}
              className="px-10 bg-zinc-100 text-zinc-600 font-bold py-5 rounded-2xl hover:bg-zinc-200 transition-all"
            >
              Cancel
            </button>
          </div>
        </form>
      </motion.div>
    </div>
  );
}
