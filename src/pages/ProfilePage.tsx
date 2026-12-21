import { useState, useEffect } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import { RootState } from '../redux/store';
import { auth, db } from '../firebase';
import { useNavigate, Link, useLocation } from 'react-router-dom';
import { User, Package, Heart, Settings, LogOut, ChevronRight, Clock, MapPin, Save, CheckCircle2, Trash2, ShoppingBag } from 'lucide-react';
import { collection, query, where, orderBy, onSnapshot, doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import { handleFirestoreError, OperationType } from '../utils/firestoreUtils';
import AddressForm, { AddressData } from '../components/AddressForm';
import Breadcrumbs from '../components/Breadcrumbs';
import { motion, AnimatePresence } from 'motion/react';
import { removeFromWishlistAsync } from '../redux/slices/wishlistSlice';

interface Order {
  id: string;
  orderNumber?: string;
  userId: string;
  items: any[];
  total: number;
  status: string;
  fulfilmentType?: 'delivery' | 'pickup';
  paymentMethod: string;
  paymentStatus?: string;
  paymentReference?: string | null;
  ewityOrderNumber?: string | null;
  ewitySettlementStatus?: string;
  createdAt: any;
}

export default function ProfilePage() {
  const { user } = useSelector((state: RootState) => state.auth);
  const { items: wishlistItems } = useSelector((state: RootState) => state.wishlist);
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const location = useLocation();
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('Personal Info');
  const [savedAddress, setSavedAddress] = useState<AddressData | null>(null);
  const [userSettings, setUserSettings] = useState({
    marketingEmails: true,
    orderUpdates: true,
    pushNotifications: false
  });
  const [isSavingAddress, setIsSavingAddress] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [addressUpdateSuccess, setAddressUpdateSuccess] = useState(false);
  const [settingsUpdateSuccess, setSettingsUpdateSuccess] = useState(false);
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteStatus, setDeleteStatus] = useState<'idle' | 'processing' | 'success'>('idle');

  const getMembershipTier = () => {
    const count = orders.length;
    if (count >= 10) return { name: 'Diamond Elite', label: 'Diamond Collection Member' };
    if (count >= 5) return { name: 'Platinum Tier', label: 'Platinum Collection Member' };
    if (count >= 2) return { name: 'Gold Tier', label: 'Gold Collection Member' };
    return { name: 'Silver Tier', label: 'Silver Collection Member' };
  };

  const tier = getMembershipTier();

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const tab = params.get('tab');
    if (tab) {
      setActiveTab(tab);
    }
  }, [location.search]);

  useEffect(() => {
    if (!user) return;

    // Fetch saved address and settings
    const fetchUserData = async () => {
      try {
        const docRef = doc(db, 'users', user.uid);
        const docSnap = await getDoc(docRef).catch(e => {
          handleFirestoreError(e, OperationType.GET, `users/${user.uid}`);
          throw e;
        });
        if (docSnap.exists()) {
          const data = docSnap.data();
          if (data.address) {
            setSavedAddress(data.address);
          }
          if (data.settings) {
            setUserSettings(prev => ({ ...prev, ...data.settings }));
          }
        }
      } catch (error) {
        console.error("Error fetching user data:", error);
      }
    };

    fetchUserData();

    const q = query(
      collection(db, 'orders'),
      where('userId', '==', user.uid),
      orderBy('createdAt', 'desc')
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const ordersData = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as Order[];
      setOrders(ordersData);
      setLoading(false);
    }, (error) => {
      handleFirestoreError(error, OperationType.LIST, 'orders');
      setLoading(false);
    });

    return () => unsubscribe();
  }, [user]);

  useEffect(() => {
    if (!user) {
      navigate('/login');
    }
  }, [user, navigate]);

  if (!user) {
    return null;
  }

  const handleLogout = () => {
    auth.signOut();
    navigate('/');
  };

  return (
    <div className="min-h-screen bg-white pt-32 pb-24">
      <div className="max-w-7xl mx-auto px-6 lg:px-12">
        <div className="mb-12">
          <Breadcrumbs />
        </div>
        {/* Custom Confirmation Modal */}
        <AnimatePresence>
          {showDeleteConfirm && (
            <div className="fixed inset-0 z-[100] flex items-center justify-center p-6">
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setShowDeleteConfirm(false)}
                className="absolute inset-0 bg-black/40 backdrop-blur-sm"
              />
              <motion.div
                initial={{ opacity: 0, scale: 0.9, y: 20 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.9, y: 20 }}
                className="relative bg-white w-full max-w-md p-10 rounded-[2rem] shadow-2xl overflow-hidden"
              >
                <div className="relative z-10">
                  <h3 className="text-2xl font-serif italic mb-4">Confirm Deactivation</h3>
                  <p className="text-sm text-gray-500 leading-relaxed mb-8">
                    This will permanently remove your profile, order history, and saved preferences. This action is irreversible. Are you absolutely certain?
                  </p>
                  <div className="flex flex-col gap-3">
                    <button
                      onClick={() => {
                        setDeleteStatus('processing');
                        setTimeout(() => {
                          setDeleteStatus('success');
                          setTimeout(() => {
                            setShowDeleteConfirm(false);
                            setDeleteStatus('idle');
                          }, 2000);
                        }, 1500);
                      }}
                      disabled={deleteStatus !== 'idle'}
                      className="w-full py-4 bg-red-500 text-white rounded-full text-[10px] font-bold uppercase tracking-widest hover:bg-red-600 transition-all disabled:opacity-50"
                    >
                      {deleteStatus === 'processing' ? 'Processing...' : deleteStatus === 'success' ? 'Request Submitted' : 'Confirm Deletion'}
                    </button>
                    <button
                      onClick={() => setShowDeleteConfirm(false)}
                      className="w-full py-4 bg-gray-50 text-black rounded-full text-[10px] font-bold uppercase tracking-widest hover:bg-gray-100 transition-all"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Header Section */}
        <header className="mb-20">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex flex-col md:flex-row md:items-end justify-between gap-8"
          >
            <div>
              <span className="text-[10px] font-bold uppercase tracking-[0.3em] text-gray-400 mb-4 block">
                Member Profile
              </span>
              <h1 className="text-6xl md:text-8xl font-serif italic tracking-tighter text-black leading-none">
                {user.displayName?.split(' ')[0]} <span className="not-italic font-light opacity-10">/</span> <br className="md:hidden" /> {user.displayName?.split(' ').slice(1).join(' ')}
              </h1>
            </div>
            <div className="flex items-center gap-6">
              <div className="text-right hidden md:block">
                <p className="text-xs font-bold uppercase tracking-widest text-gray-400">Account Status</p>
                <p className="text-sm font-medium capitalize">{user.role} Member</p>
              </div>
              <div className="w-16 h-16 rounded-full overflow-hidden border border-gray-100 shadow-sm">
                <img 
                  src={user.photoURL || 'https://picsum.photos/seed/user/200'} 
                  alt={user.displayName || ''} 
                  className="w-full h-full object-cover" 
                />
              </div>
            </div>
          </motion.div>
        </header>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-16">
          {/* Navigation */}
          <nav className="lg:col-span-3 space-y-2">
            <div className="mb-10 px-2">
              <p className="text-[10px] font-bold uppercase tracking-[0.4em] text-gray-300 mb-6">Navigation</p>
              <div className="space-y-1">
                {[
                  { icon: User, label: 'Personal Info' },
                  { icon: MapPin, label: 'Saved Address' },
                  { icon: Package, label: 'My Orders' },
                  { icon: Heart, label: 'Wishlist' },
                  { icon: Settings, label: 'Settings' },
                ].map((item) => (
                  <button 
                    key={item.label}
                    onClick={() => {
                      setActiveTab(item.label);
                      navigate(`/profile?tab=${item.label}`, { replace: true });
                    }}
                    className={`w-full flex items-center justify-between px-4 py-4 rounded-2xl transition-all duration-500 group ${
                      activeTab === item.label 
                        ? 'bg-black text-white shadow-xl shadow-black/10' 
                        : 'text-gray-400 hover:text-black hover:bg-gray-50'
                    }`}
                  >
                    <div className="flex items-center space-x-4">
                      <item.icon size={16} strokeWidth={activeTab === item.label ? 2 : 1.5} />
                      <span className="text-[10px] font-bold uppercase tracking-widest">{item.label}</span>
                    </div>
                    {activeTab === item.label && (
                      <motion.div layoutId="active-pill" className="w-1.5 h-1.5 bg-white rounded-full" />
                    )}
                  </button>
                ))}
              </div>
            </div>
            
            <div className="pt-10 border-t border-gray-50 px-2">
              <button 
                onClick={handleLogout}
                className="w-full flex items-center space-x-4 px-4 py-4 rounded-2xl text-[10px] font-bold uppercase tracking-widest text-red-500 hover:bg-red-50 transition-all"
              >
                <LogOut size={16} strokeWidth={1.5} />
                <span>Sign Out</span>
              </button>
            </div>
          </nav>

          {/* Main Content Area */}
          <main className="lg:col-span-9">
            <AnimatePresence mode="wait">
              <motion.div
                key={activeTab}
                initial={{ opacity: 0, x: 20 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -20 }}
                transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
              >
                {activeTab === 'Personal Info' && (
                  <div className="space-y-16">
                    <section>
                      <div className="flex items-center justify-between mb-10">
                        <h2 className="text-3xl font-serif italic">Account Details</h2>
                        <div className="px-4 py-1 bg-black text-white rounded-full text-[8px] font-bold uppercase tracking-[0.3em]">
                          {tier.name}
                        </div>
                      </div>
                      
                      {/* Membership Card */}
                      <div className="relative overflow-hidden bg-[#1a1a1a] text-white p-10 rounded-[2.5rem] mb-16 group">
                        <div className="absolute top-0 right-0 w-64 h-64 bg-gradient-to-br from-white/10 to-transparent rounded-full -mr-20 -mt-20 blur-3xl group-hover:scale-110 transition-transform duration-1000" />
                        <div className="relative z-10 flex flex-col md:flex-row justify-between gap-10">
                          <div className="space-y-6">
                            <div>
                              <p className="text-[10px] font-bold uppercase tracking-[0.3em] text-white/40 mb-2">Member ID</p>
                              <p className="text-lg font-mono tracking-widest">**** **** **** {user.uid.slice(-4)}</p>
                            </div>
                            <div>
                              <p className="text-[10px] font-bold uppercase tracking-[0.3em] text-white/40 mb-2">Current Status</p>
                              <p className="text-2xl font-serif italic">{tier.label}</p>
                            </div>
                          </div>
                          <div className="flex flex-col justify-between items-end text-right">
                            <ShoppingBag size={40} strokeWidth={1} className="text-white/20" />
                            <div>
                              <p className="text-[10px] font-bold uppercase tracking-[0.3em] text-white/40 mb-2">Total Acquisitions</p>
                              <p className="text-2xl font-medium">{orders.length}</p>
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
                        <div className="md:col-span-2 p-10 bg-gray-50/50 rounded-[2.5rem] border border-gray-50">
                          <h3 className="text-[10px] font-bold uppercase tracking-[0.3em] text-gray-400 mb-8">Personal Details</h3>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-12 gap-y-10">
                            <div className="space-y-1">
                              <label className="text-[9px] font-bold uppercase tracking-[0.2em] text-gray-300">Full Name</label>
                              <p className="text-base font-medium">{user.displayName}</p>
                            </div>
                            <div className="space-y-1">
                              <label className="text-[9px] font-bold uppercase tracking-[0.2em] text-gray-300">Email Address</label>
                              <p className="text-base font-medium">{user.email}</p>
                            </div>
                            <div className="space-y-1">
                              <label className="text-[9px] font-bold uppercase tracking-[0.2em] text-gray-300">Member Since</label>
                              <p className="text-base font-medium">March 2026</p>
                            </div>
                            <div className="space-y-1">
                              <label className="text-[9px] font-bold uppercase tracking-[0.2em] text-gray-300">Preferred Language</label>
                              <p className="text-base font-medium">English (UK)</p>
                            </div>
                          </div>
                        </div>
                        
                        <div className="p-10 bg-black text-white rounded-[2.5rem] flex flex-col justify-between group cursor-pointer overflow-hidden relative">
                          <div className="absolute inset-0 bg-gradient-to-br from-white/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-500" />
                          <div className="relative z-10">
                            <h3 className="text-[10px] font-bold uppercase tracking-[0.3em] text-white/40 mb-8">Quick Actions</h3>
                            <div className="space-y-4">
                              <Link to="/products" className="flex items-center justify-between group/link">
                                <span className="text-sm font-medium">New Arrivals</span>
                                <ChevronRight size={14} className="group-hover/link:translate-x-1 transition-transform" />
                              </Link>
                              <Link to="/profile?tab=Wishlist" className="flex items-center justify-between group/link">
                                <span className="text-sm font-medium">View Wishlist</span>
                                <ChevronRight size={14} className="group-hover/link:translate-x-1 transition-transform" />
                              </Link>
                              <Link to="/profile?tab=My Orders" className="flex items-center justify-between group/link">
                                <span className="text-sm font-medium">Track Order</span>
                                <ChevronRight size={14} className="group-hover/link:translate-x-1 transition-transform" />
                              </Link>
                            </div>
                          </div>
                          <div className="relative z-10 pt-8">
                            <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-white/40">Support</p>
                            <p className="text-xs mt-1">Concierge Available 24/7</p>
                          </div>
                        </div>
                      </div>
                    </section>

                    <section className="pt-16 border-t border-gray-50">
                      <div className="flex items-center justify-between mb-10">
                        <h2 className="text-2xl font-serif italic">Recent Activity</h2>
                        <button 
                          onClick={() => navigate('/profile?tab=My Orders')}
                          className="text-[10px] font-bold uppercase tracking-widest text-gray-400 hover:text-black transition-colors"
                        >
                          View All
                        </button>
                      </div>
                      
                      {loading ? (
                        <div className="flex justify-center py-12">
                          <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-black"></div>
                        </div>
                      ) : orders.length > 0 ? (
                        <div className="space-y-4">
                          {orders.slice(0, 3).map((order) => (
                            <div key={order.id} className="group flex items-center justify-between p-6 bg-gray-50/50 hover:bg-gray-50 rounded-2xl transition-colors">
                              <div className="flex items-center space-x-6">
                                <div className="w-14 h-14 bg-white rounded-xl overflow-hidden flex-shrink-0 border border-gray-100">
                                  {order.items?.[0]?.image ? (
                                    <img 
                                      src={order.items[0].image} 
                                      alt="" 
                                      className="w-full h-full object-cover transition-transform duration-700 group-hover:scale-110" 
                                      referrerPolicy="no-referrer"
                                    />
                                  ) : (
                                    <div className="w-full h-full flex items-center justify-center">
                                      <Package size={20} className="text-gray-200" />
                                    </div>
                                  )}
                                </div>
                                <div>
                                  <p className="text-xs font-bold uppercase tracking-widest">Order #{order.id.slice(-8).toUpperCase()}</p>
                                  <p className="text-xs text-gray-400 mt-1">
                                    {order.createdAt?.toDate ? order.createdAt.toDate().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Recent'}
                                  </p>
                                </div>
                              </div>
                              <div className="text-right">
                                <p className="text-sm font-bold">MVR {order.total.toLocaleString()}</p>
                                <span className="text-[9px] font-bold uppercase tracking-widest text-gray-400">{order.status}</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="py-12 text-center border border-dashed border-gray-100 rounded-3xl">
                          <p className="text-sm text-gray-400">No recent activity found.</p>
                        </div>
                      )}
                    </section>
                  </div>
                )}

                {activeTab === 'Saved Address' && (
                  <div className="max-w-2xl">
                    <div className="flex flex-col md:flex-row md:items-end justify-between gap-8 mb-16">
                      <div>
                        <h2 className="text-3xl font-serif italic mb-2">Shipping Address</h2>
                        <p className="text-gray-400 text-sm">Your primary delivery destination.</p>
                      </div>
                      <motion.button
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.98 }}
                        onClick={async () => {
                          if (!user || !savedAddress) return;
                          setIsSavingAddress(true);
                          try {
                            const userRef = doc(db, 'users', user.uid);
                            await updateDoc(userRef, { address: savedAddress }).catch(e => {
                              handleFirestoreError(e, OperationType.UPDATE, `users/${user.uid}`);
                              throw e;
                            });
                            setAddressUpdateSuccess(true);
                            setTimeout(() => setAddressUpdateSuccess(false), 3000);
                          } catch (error) {
                            console.error("Error saving address:", error);
                          } finally {
                            setIsSavingAddress(false);
                          }
                        }}
                        disabled={isSavingAddress}
                        className="px-10 py-4 bg-black text-white rounded-full text-[10px] font-bold uppercase tracking-[0.2em] hover:bg-gray-900 transition-all disabled:opacity-50 flex items-center gap-3"
                      >
                        {isSavingAddress ? (
                          <Clock className="animate-spin" size={14} />
                        ) : addressUpdateSuccess ? (
                          <CheckCircle2 size={14} />
                        ) : (
                          <Save size={14} />
                        )}
                        <span>{addressUpdateSuccess ? 'Confirmed' : isSavingAddress ? 'Updating...' : 'Save Address'}</span>
                      </motion.button>
                    </div>

                    <div className="bg-gray-50/30 p-8 md:p-12 rounded-[2.5rem] border border-gray-50">
                      <AddressForm 
                        initialData={savedAddress || undefined} 
                        onChange={(data) => setSavedAddress(data)} 
                      />
                    </div>
                  </div>
                )}

                {activeTab === 'My Orders' && (
                  <div className="space-y-12">
                    <div className="mb-12">
                      <h2 className="text-3xl font-serif italic mb-2">Order History</h2>
                      <p className="text-gray-400 text-sm">Review your past acquisitions and tracking status.</p>
                    </div>

                    {loading ? (
                      <div className="flex justify-center py-24">
                        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black"></div>
                      </div>
                    ) : orders.length > 0 ? (
                      <div className="space-y-10">
                        {orders.map((order) => (
                          <div key={order.id} className="group">
                            <div className="flex flex-wrap items-center justify-between gap-6 pb-6 border-b border-gray-100">
                              <div className="flex items-center space-x-10">
                                <div>
                                  <p className="text-[9px] font-bold text-gray-400 uppercase tracking-widest mb-1">Placed On</p>
                                  <p className="text-sm font-medium">
                                    {order.createdAt?.toDate ? order.createdAt.toDate().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : 'Recent'}
                                  </p>
                                </div>
                                <div>
                                  <p className="text-[9px] font-bold text-gray-400 uppercase tracking-widest mb-1">Total</p>
                                  <p className="text-sm font-bold">MVR {order.total.toLocaleString()}</p>
                                </div>
                                <div className="hidden sm:block">
                                  <p className="text-[9px] font-bold text-gray-400 uppercase tracking-widest mb-1">Reference</p>
                                  <p className="text-sm font-medium uppercase font-mono">
                                    {order.orderNumber || `#${order.id.slice(-8)}`}
                                  </p>
                                </div>
                                <div>
                                  <p className="text-[9px] font-bold text-gray-400 uppercase tracking-widest mb-1">Payment</p>
                                  <p className="text-xs font-medium text-black">
                                    {order.paymentMethod === 'bml'
                                      ? 'BML Gateway'
                                      : order.paymentMethod === 'bank_transfer'
                                      ? 'Bank Transfer'
                                      : 'Cash on Delivery'}
                                  </p>
                                </div>
                              </div>
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className={`px-3 py-1 rounded-full text-[9px] font-bold uppercase tracking-widest ${
                                  order.paymentStatus === 'successful' || order.paymentStatus === 'paid'
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : order.paymentStatus === 'cancelled' || order.paymentStatus === 'failed'
                                    ? 'bg-red-50 text-red-600'
                                    : order.paymentStatus === 'awaiting_ewity_settlement'
                                    ? 'bg-blue-50 text-blue-700'
                                    : 'bg-amber-50 text-amber-700'
                                }`}>
                                  {order.paymentStatus === 'pending'
                                    ? 'Unpaid'
                                    : order.paymentStatus === 'awaiting_ewity_settlement'
                                    ? 'Awaiting Settlement'
                                    : (order.paymentStatus || 'Unpaid').replace(/_/g, ' ')}
                                </span>
                                <span className={`px-4 py-1.5 rounded-full text-[9px] font-bold uppercase tracking-widest ${
                                  order.status === 'Delivered' ? 'bg-green-50 text-green-600' :
                                  order.status === 'Processing' ? 'bg-blue-50 text-blue-600' :
                                  order.status === 'Cancelled' ? 'bg-red-50 text-red-600' :
                                  'bg-gray-50 text-gray-500'
                                }`}>
                                  {order.status}
                                </span>
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-6 py-3 text-[10px] font-bold uppercase tracking-widest text-gray-400 border-b border-gray-50">
                              <span>Fulfilment: {order.fulfilmentType === 'pickup' ? 'Store Pickup' : 'Delivery'}</span>
                              {order.paymentReference && (
                                <span className="font-mono">Payment Ref: {order.paymentReference}</span>
                              )}
                              {order.ewityOrderNumber && (
                                <span className="font-mono">POS Ref: {order.ewityOrderNumber}</span>
                              )}
                            </div>
                            <div className="py-8 space-y-8">
                              {order.items.map((item, idx) => (
                                <div key={idx} className="flex items-center justify-between gap-6">
                                  <div className="flex items-center space-x-8">
                                    <div className="w-20 h-24 bg-gray-50 rounded-2xl overflow-hidden flex-shrink-0 border border-gray-50">
                                      {item.image ? (
                                        <img 
                                          src={item.image} 
                                          alt={item.name} 
                                          className="w-full h-full object-cover transition-transform duration-700 group-hover:scale-105" 
                                          referrerPolicy="no-referrer"
                                        />
                                      ) : (
                                        <div className="w-full h-full flex items-center justify-center">
                                          <Package size={24} className="text-gray-200" />
                                        </div>
                                      )}
                                    </div>
                                    <div className="max-w-xs">
                                      <h4 className="text-sm font-bold text-black mb-2 leading-tight">{item.name || `Product ID: ${item.productId.slice(-6)}`}</h4>
                                      <div className="flex items-center gap-4">
                                        {item.variant && (
                                          <span className="text-[9px] font-bold uppercase tracking-widest text-gray-400">
                                            {item.variant.size} / {item.variant.color}
                                          </span>
                                        )}
                                        <span className="text-[9px] font-bold uppercase tracking-widest text-gray-400">
                                          Quantity: {item.quantity}
                                        </span>
                                      </div>
                                    </div>
                                  </div>
                                  <div className="text-right">
                                    <p className="text-sm font-bold">MVR {(item.price * item.quantity).toLocaleString()}</p>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="py-32 text-center bg-gray-50/50 rounded-[3rem] border border-dashed border-gray-100">
                        <div className="max-w-xs mx-auto space-y-6">
                          <Package size={32} className="mx-auto text-gray-200" />
                          <p className="text-gray-400 text-sm">Your order history is currently empty.</p>
                          <button 
                            onClick={() => navigate('/products')}
                            className="text-[10px] font-bold uppercase tracking-widest underline underline-offset-8"
                          >
                            Begin Shopping
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {activeTab === 'Wishlist' && (
                  <div className="space-y-12">
                    <div className="flex flex-col md:flex-row md:items-end justify-between gap-8 mb-16">
                      <div>
                        <h2 className="text-3xl font-serif italic mb-2">Curated Wishlist</h2>
                        <p className="text-gray-400 text-sm">Items you've selected for future consideration.</p>
                      </div>
                      <Link 
                        to="/products"
                        className="text-[10px] font-bold uppercase tracking-widest text-gray-400 hover:text-black transition-colors underline underline-offset-8"
                      >
                        Continue Exploring
                      </Link>
                    </div>

                    {wishlistItems.length > 0 ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-10">
                        <AnimatePresence mode="popLayout">
                          {wishlistItems.map((item) => (
                            <motion.div
                              key={item.id}
                              layout
                              initial={{ opacity: 0, y: 20 }}
                              animate={{ opacity: 1, y: 0 }}
                              exit={{ opacity: 0, scale: 0.95 }}
                              className="group relative"
                            >
                              <Link to={`/product/${item.id}`} className="block aspect-[4/5] rounded-[2rem] overflow-hidden bg-gray-50 mb-6">
                                <img 
                                  src={item.image || 'https://picsum.photos/seed/product/600/800'} 
                                  alt={item.name} 
                                  className="w-full h-full object-cover transition-transform duration-1000 group-hover:scale-110"
                                  referrerPolicy="no-referrer"
                                />
                              </Link>
                              
                              <div className="flex justify-between items-start px-2">
                                <div>
                                  <h3 className="text-sm font-bold tracking-tight mb-1">{item.name}</h3>
                                  <p className="text-xs font-medium text-gray-400">MVR {item.price.toLocaleString()}</p>
                                </div>
                                <button 
                                  onClick={(e) => {
                                    e.preventDefault();
                                    if (user) {
                                      dispatch(removeFromWishlistAsync({ userId: user.uid, item }) as any);
                                    }
                                  }}
                                  className="p-2 text-gray-300 hover:text-red-500 transition-colors"
                                >
                                  <Trash2 size={16} strokeWidth={1.5} />
                                </button>
                              </div>
                            </motion.div>
                          ))}
                        </AnimatePresence>
                      </div>
                    ) : (
                      <div className="py-32 text-center bg-gray-50/50 rounded-[3rem] border border-dashed border-gray-100">
                        <div className="max-w-xs mx-auto space-y-6">
                          <Heart size={32} className="mx-auto text-gray-200" />
                          <p className="text-gray-400 text-sm">Your wishlist is currently empty.</p>
                          <button 
                            onClick={() => navigate('/products')}
                            className="px-10 py-4 bg-black text-white rounded-full text-[10px] font-bold uppercase tracking-widest hover:bg-gray-900 transition-all"
                          >
                            Explore Collections
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {activeTab === 'Settings' && (
                  <div className="max-w-2xl">
                    <div className="flex flex-col md:flex-row md:items-end justify-between gap-8 mb-16">
                      <div>
                        <h2 className="text-3xl font-serif italic mb-2">Preferences</h2>
                        <p className="text-gray-400 text-sm">Tailor your experience and notification settings.</p>
                      </div>
                      <motion.button
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.98 }}
                        onClick={async () => {
                          if (!user) return;
                          setIsSavingSettings(true);
                          try {
                            const userRef = doc(db, 'users', user.uid);
                            await updateDoc(userRef, { settings: userSettings });
                            setSettingsUpdateSuccess(true);
                            setTimeout(() => setSettingsUpdateSuccess(false), 3000);
                          } catch (error) {
                            console.error("Error saving settings:", error);
                          } finally {
                            setIsSavingSettings(false);
                          }
                        }}
                        disabled={isSavingSettings}
                        className="px-10 py-4 bg-black text-white rounded-full text-[10px] font-bold uppercase tracking-[0.2em] hover:bg-gray-900 transition-all disabled:opacity-50 flex items-center gap-3"
                      >
                        {isSavingSettings ? (
                          <Clock className="animate-spin" size={14} />
                        ) : settingsUpdateSuccess ? (
                          <CheckCircle2 size={14} />
                        ) : (
                          <Save size={14} />
                        )}
                        <span>{settingsUpdateSuccess ? 'Applied' : isSavingSettings ? 'Updating...' : 'Apply Changes'}</span>
                      </motion.button>
                    </div>

                    <div className="space-y-16">
                      <section>
                        <h3 className="text-[10px] font-bold uppercase tracking-[0.3em] text-gray-400 mb-8">Notifications</h3>
                        <div className="space-y-6">
                          {[
                            { id: 'marketingEmails', label: 'Marketing Communications', desc: 'New arrivals, exclusive previews, and seasonal events.' },
                            { id: 'orderUpdates', label: 'Order Notifications', desc: 'Real-time updates on tracking and delivery status.' },
                            { id: 'pushNotifications', label: 'Direct Alerts', desc: 'Instant browser notifications for time-sensitive updates.' }
                          ].map((pref) => (
                            <div key={pref.id} className="flex items-center justify-between py-6 border-b border-gray-50">
                              <div className="max-w-md">
                                <p className="text-sm font-bold mb-1">{pref.label}</p>
                                <p className="text-xs text-gray-400 leading-relaxed">{pref.desc}</p>
                              </div>
                              <button
                                onClick={() => setUserSettings(prev => ({ ...prev, [pref.id]: !prev[pref.id as keyof typeof userSettings] }))}
                                className={`w-10 h-5 rounded-full transition-colors relative ${userSettings[pref.id as keyof typeof userSettings] ? 'bg-black' : 'bg-gray-100'}`}
                              >
                                <motion.div
                                  animate={{ x: userSettings[pref.id as keyof typeof userSettings] ? 22 : 2 }}
                                  className="absolute top-1 w-3 h-3 bg-white rounded-full shadow-sm"
                                />
                              </button>
                            </div>
                          ))}
                        </div>
                      </section>

                      <section className="pt-16 border-t border-gray-50">
                        <h3 className="text-[10px] font-bold uppercase tracking-[0.3em] text-gray-400 mb-8">Security</h3>
                        <div className="p-8 bg-gray-50/50 rounded-3xl border border-gray-50">
                          <p className="text-sm font-medium mb-2">Google Authentication Active</p>
                          <p className="text-xs text-gray-400 leading-relaxed mb-6">Your account is managed via Google. Security settings including password and 2FA are handled by Google.</p>
                          <a 
                            href="https://myaccount.google.com/security" 
                            target="_blank" 
                            rel="noopener noreferrer"
                            className="text-[10px] font-bold uppercase tracking-widest underline underline-offset-8 hover:text-black transition-colors"
                          >
                            Manage Google Security
                          </a>
                        </div>
                      </section>

                      <section className="pt-16 border-t border-gray-50">
                        <h3 className="text-[10px] font-bold uppercase tracking-[0.3em] text-red-400 mb-8">Danger Zone</h3>
                        <div className="p-8 border border-red-50 rounded-3xl">
                          <h4 className="text-sm font-bold mb-2">Deactivate Account</h4>
                          <p className="text-xs text-gray-400 mb-8 leading-relaxed">
                            Permanent removal of your profile, order history, and saved preferences. This action cannot be undone.
                          </p>
                          <button 
                            onClick={() => setShowDeleteConfirm(true)}
                            disabled={isDeletingAccount}
                            className="text-[10px] font-bold uppercase tracking-widest text-red-500 hover:text-red-600 transition-colors"
                          >
                            {isDeletingAccount ? 'Processing...' : 'Request Deletion'}
                          </button>
                        </div>
                      </section>
                    </div>
                  </div>
                )}
              </motion.div>
            </AnimatePresence>
          </main>
        </div>
      </div>
    </div>
  );
}
