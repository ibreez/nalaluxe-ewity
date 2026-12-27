import { Routes, Route, useLocation } from 'react-router-dom';
import Navbar from './components/Navbar';
import HomePage from './pages/HomePage';
import ProductsPage from './pages/ProductsPage';
import ProductDetailPage from './pages/ProductDetailPage';
import CartPage from './pages/CartPage';
import LoginPage from './pages/LoginPage';
import ProfilePage from './pages/ProfilePage';
import OrderSuccessPage from './pages/OrderSuccessPage';
import AdminLayout from './components/AdminLayout';
import AdminDashboard from './pages/admin/AdminDashboard';
import AdminProducts from './pages/admin/AdminProducts';
import AdminOrders from './pages/admin/AdminOrders';
import AdminUsers from './pages/admin/AdminUsers';
import AdminCategories from './pages/admin/AdminCategories';
import AdminSettings from './pages/admin/AdminSettings';
import AdminHomepage from './pages/admin/AdminHomepage';
import AdminDiscounts from './pages/admin/AdminDiscounts';
import AdminBanners from './pages/admin/AdminBanners';
import AdminEwity from './pages/admin/AdminEwity';
import AdminPayments from './pages/admin/AdminPayments';
import AdminDatabase from './pages/admin/AdminDatabase';
import ProductForm from './pages/admin/ProductForm';
import CategoryForm from './pages/admin/CategoryForm';
import ErrorBoundary from './components/ErrorBoundary';
import MiniCart from './components/MiniCart';
import { useAuth } from './hooks/useAuth';
import { StorefrontSettingsProvider } from './context/StorefrontSettingsContext';

import Footer from './components/Footer';

export default function App() {
  const { loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-white">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black"></div>
      </div>
    );
  }

  return (
    <StorefrontSettingsProvider>
    <div className="min-h-screen bg-white font-sans text-black">
      <MiniCart />
      <Routes>
          {/* Admin Routes */}
          <Route path="/admin" element={
            <ErrorBoundary>
              <AdminLayout />
            </ErrorBoundary>
          }>
            <Route index element={<AdminDashboard />} />
            <Route path="products" element={<AdminProducts />} />
            <Route path="products/add" element={<ProductForm />} />
            <Route path="products/edit/:id" element={<ProductForm />} />
            <Route path="categories" element={<AdminCategories />} />
            <Route path="categories/add" element={<CategoryForm />} />
            <Route path="categories/edit/:id" element={<CategoryForm />} />
            <Route path="orders" element={<AdminOrders />} />
            <Route path="payments" element={<AdminPayments />} />
            <Route path="users" element={<AdminUsers />} />
            <Route path="settings" element={<AdminSettings />} />
            <Route path="homepage" element={<AdminHomepage />} />
            <Route path="discounts" element={<AdminDiscounts />} />
            <Route path="banners" element={<AdminBanners />} />
            <Route path="integrations/ewity" element={<AdminEwity />} />
            <Route path="database" element={<AdminDatabase />} />
          </Route>

          {/* Store Routes */}
          <Route path="*" element={
            <>
              <Navbar />
              <main className={location.pathname === '/' ? 'pt-0' : 'pt-20'}>
                <Routes>
                  <Route path="/" element={<HomePage />} />
                  <Route path="/products" element={<ProductsPage />} />
                  <Route path="/product/:id" element={<ProductDetailPage />} />
                  <Route path="/cart" element={<CartPage />} />
                  <Route path="/login" element={<LoginPage />} />
                  <Route path="/profile" element={<ProfilePage />} />
                  <Route path="/order-success" element={<OrderSuccessPage />} />
                </Routes>
              </main>
              <Footer />
            </>
          } />
        </Routes>
    </div>
    </StorefrontSettingsProvider>
  );
}
