import { useEffect, useState } from 'react';
import { Link, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  CreditCard,
  Database,
  Home,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  Package,
  Percent,
  Plug,
  Settings,
  ShoppingBag,
  Tag,
  User,
  Users,
  X,
} from 'lucide-react';
import { useDispatch, useSelector } from 'react-redux';
import { AnimatePresence, motion } from 'motion/react';
import { RootState } from '../redux/store';
import { setIsDirty } from '../redux/slices/uiSlice';
import { setUser } from '../redux/slices/authSlice';

interface NavGroup {
  label: string;
  items: Array<{
    icon: React.ComponentType<{ size?: number; className?: string }>;
    label: string;
    path: string;
    exact?: boolean;
  }>;
}

const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Overview',
    items: [
      { icon: LayoutDashboard, label: 'Dashboard', path: '/admin', exact: true },
      { icon: ShoppingBag, label: 'Orders', path: '/admin/orders' },
      { icon: CreditCard, label: 'Payments', path: '/admin/payments' },
    ],
  },
  {
    label: 'Catalog & Storefront',
    items: [
      { icon: Package, label: 'Products', path: '/admin/products' },
      { icon: Tag, label: 'Categories', path: '/admin/categories' },
      { icon: Percent, label: 'Discounts', path: '/admin/discounts' },
      { icon: Megaphone, label: 'Banners', path: '/admin/banners' },
      { icon: Home, label: 'Homepage', path: '/admin/homepage' },
    ],
  },
  {
    label: 'Customers & System',
    items: [
      { icon: Users, label: 'Users', path: '/admin/users' },
      { icon: Plug, label: 'Ewity POS', path: '/admin/integrations/ewity' },
      { icon: Database, label: 'Data Integrity', path: '/admin/database' },
      { icon: Settings, label: 'Settings', path: '/admin/settings' },
    ],
  },
];

const FLAT_NAV = NAV_GROUPS.flatMap((g) => g.items);

export default function AdminLayout() {
  const { user, loading } = useSelector((state: RootState) => state.auth);
  const { isDirty } = useSelector((state: RootState) => state.ui);
  const dispatch = useDispatch();
  const location = useLocation();
  const navigate = useNavigate();
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (pendingPath) setPendingPath(null);
        else if (mobileMenuOpen) setMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileMenuOpen, pendingPath]);

  if (loading) return null;
  const isAdmin = user?.role === 'admin' || user?.email === 'ibryxx@gmail.com';
  if (!user || !isAdmin) {
    return <Navigate to="/" replace />;
  }

  const isPathActive = (path: string, exact?: boolean) =>
    exact ? location.pathname === path : location.pathname === path || location.pathname.startsWith(`${path}/`);

  const activeItem =
    FLAT_NAV.find((item) => isPathActive(item.path, item.exact)) || FLAT_NAV[0];

  const handleNavClick = (e: React.MouseEvent, path: string) => {
    if (isDirty && location.pathname !== path) {
      e.preventDefault();
      setPendingPath(path);
      return;
    }
    setMobileMenuOpen(false);
  };

  const confirmNavigation = () => {
    if (pendingPath) {
      dispatch(setIsDirty(false));
      navigate(pendingPath);
      setPendingPath(null);
      setMobileMenuOpen(false);
    }
  };

  const handleLogout = () => {
    dispatch(setUser(null));
    navigate('/');
  };

  const renderSidebarContent = (onClose?: () => void) => (
    <>
      <div className="p-6 flex items-center justify-between border-b border-zinc-100">
        <Link
          to="/"
          onClick={(e) => handleNavClick(e, '/')}
          className="group flex items-center gap-3 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20"
        >
          <div className="w-9 h-9 bg-zinc-900 rounded-xl flex items-center justify-center text-white font-bold text-lg transition-transform group-hover:scale-105">
            N
          </div>
          <div className="flex flex-col">
            <span className="text-base font-bold tracking-tight leading-none text-zinc-900">
              NalaLuxe
            </span>
            <span className="text-[11px] text-zinc-500 mt-1">Admin console</span>
          </div>
        </Link>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close navigation menu"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20"
          >
            <X size={20} />
          </button>
        )}
      </div>

      <nav
        aria-label="Admin navigation"
        className="flex-1 px-3 py-5 overflow-y-auto space-y-6"
      >
        {NAV_GROUPS.map((group) => (
          <div key={group.label}>
            <p className="px-3 mb-2 text-[11px] font-semibold text-zinc-400">
              {group.label}
            </p>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const active = isPathActive(item.path, item.exact);
                return (
                  <Link
                    key={item.path}
                    to={item.path}
                    onClick={(e) => handleNavClick(e, item.path)}
                    aria-current={active ? 'page' : undefined}
                    className={`group relative flex items-center gap-3 px-3 py-2.5 min-h-[42px] rounded-xl text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20 ${
                      active
                        ? 'bg-zinc-900 text-white shadow-sm'
                        : 'text-zinc-600 hover:bg-zinc-100/80 hover:text-zinc-900'
                    }`}
                  >
                    <item.icon
                      size={17}
                      className={
                        active
                          ? 'text-white shrink-0'
                          : 'text-zinc-400 group-hover:text-zinc-900 shrink-0'
                      }
                    />
                    <span className="truncate">{item.label}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        ))}

        <div className="pt-4 border-t border-zinc-100">
          <Link
            to="/profile"
            onClick={(e) => handleNavClick(e, '/profile')}
            className="flex items-center gap-3 px-3 py-2.5 min-h-[42px] text-sm font-medium text-zinc-600 hover:bg-zinc-100/80 hover:text-zinc-900 rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20"
          >
            <ArrowLeft size={17} className="text-zinc-400 shrink-0" />
            <span>Back to Store</span>
          </Link>
        </div>
      </nav>

      {/* User Profile Footer */}
      <div className="p-3 border-t border-zinc-100 bg-zinc-50/60">
        <div className="flex items-center justify-between gap-2 p-2 rounded-2xl bg-white border border-zinc-200">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-500 shrink-0">
              <User size={18} />
            </div>
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-semibold text-zinc-900 truncate">
                {user?.displayName || 'Admin'}
              </span>
              <span className="text-[11px] text-zinc-500 truncate">{user?.email}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            aria-label="Sign out"
            title="Sign out"
            className="min-h-[36px] min-w-[36px] flex items-center justify-center text-zinc-400 hover:text-red-600 hover:bg-red-50 rounded-xl transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/30"
          >
            <LogOut size={16} />
          </button>
        </div>
      </div>
    </>
  );

  return (
    <div className="min-h-screen bg-[#F8F9FA] flex flex-col lg:flex-row font-sans text-zinc-900">
      {/* Skip Link for Keyboard Accessibility */}
      <a
        href="#admin-main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[200] focus:px-4 focus:py-2 focus:bg-zinc-900 focus:text-white focus:rounded-xl focus:text-sm focus:font-semibold"
      >
        Skip to main content
      </a>

      {/* Mobile / Tablet Sticky Top Bar */}
      <header className="lg:hidden sticky top-0 z-40 bg-white/95 backdrop-blur border-b border-zinc-200 px-4 py-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            aria-label="Open admin navigation menu"
            aria-expanded={mobileMenuOpen}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl border border-zinc-200 text-zinc-700 hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20"
          >
            <Menu size={20} />
          </button>
          <div className="min-w-0">
            <p className="text-[11px] text-zinc-400 leading-none">NalaLuxe Admin</p>
            <p className="text-sm font-bold text-zinc-900 truncate mt-0.5">{activeItem.label}</p>
          </div>
        </div>
        <Link
          to="/"
          onClick={(e) => handleNavClick(e, '/')}
          className="px-3 py-2 min-h-[40px] inline-flex items-center text-xs font-semibold text-zinc-600 hover:text-zinc-900 rounded-xl hover:bg-zinc-100 whitespace-nowrap"
        >
          Storefront
        </Link>
      </header>

      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col w-64 xl:w-72 bg-white border-r border-zinc-200 sticky top-0 h-screen shrink-0">
        {renderSidebarContent()}
      </aside>

      {/* Mobile / Tablet Slide-Over Drawer */}
      <AnimatePresence>
        {mobileMenuOpen && (
          <div
            className="lg:hidden fixed inset-0 z-50 flex"
            role="dialog"
            aria-modal="true"
            aria-label="Admin navigation"
          >
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setMobileMenuOpen(false)}
              className="fixed inset-0 bg-zinc-900/40 backdrop-blur-sm"
            />
            <motion.aside
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', stiffness: 320, damping: 32 }}
              className="relative w-72 max-w-[85vw] bg-white h-full flex flex-col shadow-2xl border-r border-zinc-200"
            >
              {renderSidebarContent(() => setMobileMenuOpen(false))}
            </motion.aside>
          </div>
        )}
      </AnimatePresence>

      {/* Main Content */}
      <main id="admin-main-content" className="flex-1 min-w-0">
        <div className="max-w-7xl mx-auto px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
          <Outlet />
        </div>
      </main>

      {/* Navigation Guard Modal */}
      <AnimatePresence>
        {pendingPath && (
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center p-4"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="unsaved-changes-title"
          >
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setPendingPath(null)}
              className="absolute inset-0 bg-zinc-900/40 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 16 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 16 }}
              className="relative bg-white rounded-[32px] shadow-2xl p-8 max-w-md w-full border border-zinc-200"
            >
              <div className="flex flex-col items-center text-center">
                <div className="w-16 h-16 bg-red-50 text-red-600 rounded-2xl flex items-center justify-center mb-6">
                  <AlertTriangle size={32} />
                </div>
                <h3 id="unsaved-changes-title" className="text-xl font-bold text-zinc-900 mb-2">
                  Unsaved Changes
                </h3>
                <p className="text-sm text-zinc-500 mb-8 leading-relaxed">
                  You have unsaved changes in the editor. If you leave now, your progress will be lost.
                </p>
                <div className="flex flex-col w-full gap-3">
                  <button
                    type="button"
                    onClick={confirmNavigation}
                    className="w-full py-3.5 bg-red-600 text-white text-sm font-bold rounded-2xl hover:bg-red-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/40"
                  >
                    Discard Changes & Leave
                  </button>
                  <button
                    type="button"
                    onClick={() => setPendingPath(null)}
                    className="w-full py-3.5 bg-zinc-100 text-zinc-700 text-sm font-bold rounded-2xl hover:bg-zinc-200 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20"
                  >
                    Stay & Continue Editing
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
