import React, { useState, useEffect } from 'react';
import { collection, query, orderBy, getDocs, addDoc, updateDoc, deleteDoc, doc, Timestamp } from 'firebase/firestore';
import { db } from '../../firebase';
import { Plus, Trash2, Edit2, X, Search, Percent, Calendar, Check, AlertCircle, Filter, ArrowUpDown, Tag, Clock, Info } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';

interface DiscountCode {
  id: string;
  code: string;
  type: 'percentage' | 'fixed';
  value: number;
  startDate: any;
  endDate: any;
  isActive: boolean;
  usageLimit?: number | null;
  usageCount?: number;
  minOrderAmount?: number | null;
}

export default function AdminDiscounts() {
  const [discounts, setDiscounts] = useState<DiscountCode[]>([]);
  const [loading, setLoading] = useState(true);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingDiscount, setEditingDiscount] = useState<DiscountCode | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [formData, setFormData] = useState({
    code: '',
    type: 'percentage' as 'percentage' | 'fixed',
    value: 0,
    startDate: '',
    endDate: '',
    isActive: true,
    usageLimit: '',
    minOrderAmount: ''
  });

  useEffect(() => {
    fetchDiscounts();
  }, []);

  const fetchDiscounts = async () => {
    try {
      const q = query(collection(db, 'discountCodes'), orderBy('code'));
      const snapshot = await getDocs(q);
      const data = snapshot.docs.map(doc => ({ 
        id: doc.id, 
        ...doc.data() 
      } as DiscountCode));
      setDiscounts(data);
    } catch (error) {
      console.error("Error fetching discounts:", error);
    } finally {
      setLoading(false);
    }
  };

  const handleOpenModal = (discount?: DiscountCode) => {
    if (discount) {
      setEditingDiscount(discount);
      setFormData({
        code: discount.code,
        type: discount.type,
        value: discount.value,
        startDate: new Date(discount.startDate.seconds * 1000).toISOString().slice(0, 16),
        endDate: new Date(discount.endDate.seconds * 1000).toISOString().slice(0, 16),
        isActive: discount.isActive,
        usageLimit: discount.usageLimit?.toString() || '',
        minOrderAmount: discount.minOrderAmount?.toString() || ''
      });
    } else {
      setEditingDiscount(null);
      setFormData({
        code: '',
        type: 'percentage',
        value: 0,
        startDate: new Date().toISOString().slice(0, 16),
        endDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 16),
        isActive: true,
        usageLimit: '',
        minOrderAmount: ''
      });
    }
    setIsModalOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const data = {
      ...formData,
      code: formData.code.toUpperCase(),
      value: Number(formData.value),
      startDate: Timestamp.fromDate(new Date(formData.startDate)),
      endDate: Timestamp.fromDate(new Date(formData.endDate)),
      usageLimit: formData.usageLimit ? Number(formData.usageLimit) : null,
      minOrderAmount: formData.minOrderAmount ? Number(formData.minOrderAmount) : null,
      usageCount: editingDiscount ? editingDiscount.usageCount : 0
    };

    try {
      if (editingDiscount) {
        await updateDoc(doc(db, 'discountCodes', editingDiscount.id), data);
      } else {
        await addDoc(collection(db, 'discountCodes'), data);
      }
      fetchDiscounts();
      setIsModalOpen(false);
    } catch (error) {
      console.error("Error saving discount:", error);
    }
  };

  const handleDelete = async (id: string) => {
    if (window.confirm("Are you sure you want to delete this discount code?")) {
      try {
        await deleteDoc(doc(db, 'discountCodes', id));
        fetchDiscounts();
      } catch (error) {
        console.error("Error deleting discount:", error);
      }
    }
  };

  const toggleStatus = async (discount: DiscountCode) => {
    try {
      await updateDoc(doc(db, 'discountCodes', discount.id), {
        isActive: !discount.isActive
      });
      fetchDiscounts();
    } catch (error) {
      console.error("Error toggling status:", error);
    }
  };

  const filteredDiscounts = discounts.filter(d => 
    d.code.toLowerCase().includes(searchTerm.toLowerCase())
  );

  return (
    <div className="space-y-10 pb-10">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
        <div>
          <h1 className="text-4xl font-bold tracking-tight text-zinc-900">Discounts</h1>
          <p className="text-zinc-500 mt-2 text-lg">Manage promotional offers and customer coupons.</p>
        </div>
        <button 
          onClick={() => handleOpenModal()}
          className="flex items-center justify-center space-x-3 px-8 py-4 bg-zinc-900 text-white rounded-2xl font-bold text-sm hover:bg-zinc-800 transition-all active:scale-[0.98] shadow-lg shadow-zinc-200"
        >
          <Plus size={20} />
          <span>Create Discount</span>
        </button>
      </div>

      <div className="bg-white rounded-[40px] border border-zinc-200 shadow-sm overflow-hidden">
        <div className="p-8 border-b border-zinc-100 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="relative w-full md:w-96">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-zinc-400" size={20} />
            <input 
              type="text" 
              placeholder="Search by Code..." 
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-12 pr-6 py-3.5 bg-zinc-50 border border-zinc-100 rounded-2xl text-sm focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all"
            />
          </div>
          <div className="flex items-center space-x-3">
            <button className="flex items-center space-x-2 px-4 py-3.5 bg-white border border-zinc-200 rounded-2xl text-sm font-bold text-zinc-600 hover:bg-zinc-50 transition-all">
              <Filter size={18} />
              <span>Filter</span>
            </button>
            <button className="flex items-center space-x-2 px-4 py-3.5 bg-white border border-zinc-200 rounded-2xl text-sm font-bold text-zinc-600 hover:bg-zinc-50 transition-all">
              <ArrowUpDown size={18} />
              <span>Sort</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 border-b border-zinc-50">
                <th className="px-8 py-6">Discount Code</th>
                <th className="px-8 py-6">Value</th>
                <th className="px-8 py-6">Validity</th>
                <th className="px-8 py-6">Usage</th>
                <th className="px-8 py-6">Status</th>
                <th className="px-8 py-6 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-50">
              {loading ? (
                [1, 2, 3].map(i => (
                  <tr key={i} className="animate-pulse">
                    <td className="px-8 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-32" /></td>
                    <td className="px-8 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-24" /></td>
                    <td className="px-8 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-48" /></td>
                    <td className="px-8 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-32" /></td>
                    <td className="px-8 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-28" /></td>
                    <td className="px-8 py-6"><div className="h-10 bg-zinc-50 rounded-xl w-16 ml-auto" /></td>
                  </tr>
                ))
              ) : filteredDiscounts.length > 0 ? (
                filteredDiscounts.map((discount) => {
                  const isExpired = new Date(discount.endDate.seconds * 1000) < new Date();
                  return (
                    <tr key={discount.id} className="group hover:bg-zinc-50/50 transition-all duration-200">
                      <td className="px-8 py-6">
                        <div className="flex items-center space-x-3">
                          <div className="p-2.5 bg-zinc-100 text-zinc-900 rounded-xl group-hover:bg-zinc-900 group-hover:text-white transition-all duration-300">
                            <Tag size={16} />
                          </div>
                          <span className="font-mono font-bold text-zinc-900 text-sm tracking-widest uppercase">
                            {discount.code}
                          </span>
                        </div>
                      </td>
                      <td className="px-8 py-6">
                        <div className="flex flex-col">
                          <span className="text-sm font-bold text-zinc-900">
                            {discount.type === 'percentage' ? `${discount.value}%` : `MVR ${discount.value.toLocaleString()}`}
                          </span>
                          <span className="text-[10px] text-zinc-400 font-bold uppercase tracking-wider mt-1">
                            {discount.type === 'percentage' ? 'Percentage Off' : 'Fixed Amount'}
                          </span>
                        </div>
                      </td>
                      <td className="px-8 py-6">
                        <div className="flex flex-col">
                          <div className="flex items-center space-x-2 text-zinc-500">
                            <Clock size={12} />
                            <span className="text-xs font-medium">
                              {new Date(discount.startDate.seconds * 1000).toLocaleDateString()}
                            </span>
                          </div>
                          <div className={`flex items-center space-x-2 mt-1 ${isExpired ? 'text-red-500' : 'text-zinc-400'}`}>
                            <div className={`w-1 h-1 rounded-full ${isExpired ? 'bg-red-500' : 'bg-zinc-300'}`} />
                            <span className="text-xs font-medium">
                              {new Date(discount.endDate.seconds * 1000).toLocaleDateString()}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className="px-8 py-6">
                        <div className="flex flex-col">
                          <div className="flex items-center space-x-2">
                            <span className="text-sm font-bold text-zinc-900">
                              {discount.usageCount || 0}
                            </span>
                            <span className="text-zinc-300">/</span>
                            <span className="text-xs font-medium text-zinc-500">
                              {discount.usageLimit || '∞'}
                            </span>
                          </div>
                          {discount.minOrderAmount && (
                            <span className="text-[10px] text-zinc-400 font-bold uppercase tracking-wider mt-1">
                              Min: MVR {discount.minOrderAmount.toLocaleString()}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-8 py-6">
                        <button 
                          onClick={() => toggleStatus(discount)}
                          className={`flex items-center space-x-2 px-3 py-2 rounded-xl border text-[10px] font-bold uppercase tracking-widest transition-all ${
                            discount.isActive && !isExpired
                              ? 'bg-emerald-50 text-emerald-600 border-emerald-100 hover:bg-emerald-100' 
                              : 'bg-zinc-50 text-zinc-400 border-zinc-100 hover:bg-zinc-100'
                          }`}
                        >
                          <div className={`w-1.5 h-1.5 rounded-full ${discount.isActive && !isExpired ? 'bg-emerald-500' : 'bg-zinc-300'}`} />
                          <span>{isExpired ? 'Expired' : discount.isActive ? 'Active' : 'Inactive'}</span>
                        </button>
                      </td>
                      <td className="px-8 py-6 text-right">
                        <div className="flex items-center justify-end space-x-2 opacity-0 group-hover:opacity-100 transition-all duration-200">
                          <button 
                            onClick={() => handleOpenModal(discount)}
                            className="p-3 bg-white border border-zinc-200 text-zinc-400 hover:text-blue-600 hover:border-blue-600 rounded-xl transition-all shadow-sm"
                          >
                            <Edit2 size={16} />
                          </button>
                          <button 
                            onClick={() => handleDelete(discount.id)}
                            className="p-3 bg-white border border-zinc-200 text-zinc-400 hover:text-red-600 hover:border-red-600 rounded-xl transition-all shadow-sm"
                          >
                            <Trash2 size={16} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr key="empty-discounts">
                  <td colSpan={6} className="px-8 py-20 text-center">
                    <div className="flex flex-col items-center max-w-xs mx-auto">
                      <div className="w-20 h-20 bg-zinc-50 rounded-[32px] flex items-center justify-center text-zinc-200 mb-6">
                        <Percent size={40} />
                      </div>
                      <h3 className="text-xl font-bold text-zinc-900 mb-2">No discounts found</h3>
                      <p className="text-zinc-500 text-sm">Create your first discount code to start promoting your products.</p>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create/Edit Modal */}
      <AnimatePresence>
        {isModalOpen && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsModalOpen(false)}
              className="absolute inset-0 bg-zinc-900/40 backdrop-blur-md"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative bg-white rounded-[40px] shadow-2xl p-10 max-w-2xl w-full overflow-hidden border border-zinc-100"
            >
              <div className="flex justify-between items-center mb-10">
                <div className="flex items-center space-x-4">
                  <div className="w-12 h-12 bg-zinc-900 text-white rounded-2xl flex items-center justify-center">
                    <Tag size={24} />
                  </div>
                  <div>
                    <h2 className="text-2xl font-bold text-zinc-900">{editingDiscount ? 'Edit Discount' : 'New Discount Code'}</h2>
                    <p className="text-zinc-400 text-sm font-medium">Configure your promotional offer</p>
                  </div>
                </div>
                <button onClick={() => setIsModalOpen(false)} className="p-3 hover:bg-zinc-50 rounded-2xl transition-colors text-zinc-400">
                  <X size={24} />
                </button>
              </div>

              <form onSubmit={handleSubmit} className="space-y-8">
                <div className="grid grid-cols-2 gap-8">
                  <div className="space-y-3">
                    <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Discount Code</label>
                    <input 
                      type="text"
                      required
                      value={formData.code}
                      onChange={e => setFormData({ ...formData, code: e.target.value.toUpperCase() })}
                      placeholder="SUMMER20"
                      className="w-full px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-mono font-bold text-zinc-900 tracking-widest"
                    />
                  </div>
                  <div className="space-y-3">
                    <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Discount Type</label>
                    <select 
                      value={formData.type}
                      onChange={e => setFormData({ ...formData, type: e.target.value as 'percentage' | 'fixed' })}
                      className="w-full px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-bold text-zinc-900"
                    >
                      <option value="percentage">Percentage (%)</option>
                      <option value="fixed">Fixed Amount (MVR)</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-8">
                  <div className="space-y-3">
                    <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Value</label>
                    <div className="relative">
                      <input 
                        type="number"
                        required
                        min="0"
                        value={formData.value}
                        onChange={e => setFormData({ ...formData, value: Number(e.target.value) })}
                        className="w-full px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-bold text-zinc-900"
                      />
                      <div className="absolute right-6 top-1/2 -translate-y-1/2 text-zinc-400 font-bold text-sm">
                        {formData.type === 'percentage' ? '%' : 'MVR'}
                      </div>
                    </div>
                  </div>
                  <div className="space-y-3">
                    <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Min. Order Amount</label>
                    <div className="relative">
                      <input 
                        type="number"
                        min="0"
                        value={formData.minOrderAmount}
                        onChange={e => setFormData({ ...formData, minOrderAmount: e.target.value })}
                        placeholder="No minimum"
                        className="w-full px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-bold text-zinc-900"
                      />
                      <div className="absolute right-6 top-1/2 -translate-y-1/2 text-zinc-400 font-bold text-sm">MVR</div>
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

                <div className="grid grid-cols-2 gap-8">
                  <div className="space-y-3">
                    <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400 ml-1">Usage Limit</label>
                    <input 
                      type="number"
                      min="0"
                      value={formData.usageLimit}
                      onChange={e => setFormData({ ...formData, usageLimit: e.target.value })}
                      placeholder="Unlimited usage"
                      className="w-full px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl focus:outline-none focus:ring-2 focus:ring-zinc-900/5 transition-all font-bold text-zinc-900"
                    />
                  </div>
                  <div className="flex items-center justify-between px-6 py-4 bg-zinc-50 border border-zinc-100 rounded-2xl mt-auto">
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
                </div>

                <div className="pt-6 flex gap-4">
                  <button 
                    type="submit"
                    className="flex-grow bg-zinc-900 text-white font-bold py-5 rounded-2xl hover:bg-zinc-800 transition-all active:scale-[0.98] shadow-lg shadow-zinc-100"
                  >
                    {editingDiscount ? 'Update Discount' : 'Create Discount'}
                  </button>
                  <button 
                    type="button"
                    onClick={() => setIsModalOpen(false)}
                    className="px-10 bg-zinc-100 text-zinc-600 font-bold py-5 rounded-2xl hover:bg-zinc-200 transition-all"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
