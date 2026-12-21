import { Link } from 'react-router-dom';
import { ShoppingCart, User, LogOut, Menu, X } from 'lucide-react';
import { useSelector } from 'react-redux';
import { RootState } from '../redux/store';
import { auth } from '../firebase';
import { useState } from 'react';

export default function Header() {
  const { user } = useSelector((state: RootState) => state.auth);
  const { items } = useSelector((state: RootState) => state.cart);
  const [isMenuOpen, setIsMenuOpen] = useState(false);

  const cartCount = items.reduce((acc, item) => acc + item.quantity, 0);

  const handleLogout = () => {
    auth.signOut();
  };

  return (
    <header className="bg-white border-b border-gray-100 sticky top-0 z-50">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex justify-between h-16 items-center">
          <div className="flex items-center">
            <Link to="/" className="text-2xl font-bold tracking-tighter text-black">
              NalaLuxe
            </Link>
          </div>

          {/* Desktop Nav */}
          <nav className="hidden md:flex space-x-8 items-center">
            <Link to="/products" className="text-sm font-medium text-gray-600 hover:text-black">Products</Link>
            <Link to="/cart" className="relative p-2 text-gray-600 hover:text-black">
              <ShoppingCart size={20} />
              {cartCount > 0 && (
                <span className="absolute top-0 right-0 bg-black text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full">
                  {cartCount}
                </span>
              )}
            </Link>
            {(user?.role === 'admin' || user?.email === 'ibryxx@gmail.com') && (
              <Link to="/admin" className="text-sm font-medium text-gray-600 hover:text-black flex items-center space-x-1">
                <span className="w-2 h-2 bg-emerald-500 rounded-full"></span>
                <span>Admin</span>
              </Link>
            )}
            {user ? (
              <div className="flex items-center space-x-4">
                <Link to="/profile" className="text-gray-600 hover:text-black">
                  <User size={20} />
                </Link>
                <button onClick={handleLogout} className="text-gray-600 hover:text-black">
                  <LogOut size={20} />
                </button>
              </div>
            ) : (
              <Link to="/login" className="text-sm font-medium bg-black text-white px-4 py-2 rounded-full hover:bg-gray-800 transition-colors">
                Login
              </Link>
            )}
          </nav>

          {/* Mobile Menu Button */}
          <div className="md:hidden flex items-center">
            <button onClick={() => setIsMenuOpen(!isMenuOpen)} className="text-gray-600">
              {isMenuOpen ? <X size={24} /> : <Menu size={24} />}
            </button>
          </div>
        </div>
      </div>

      {/* Mobile Nav */}
      {isMenuOpen && (
        <div className="md:hidden bg-white border-b border-gray-100 px-4 pt-2 pb-6 space-y-4">
          <Link to="/products" className="block text-base font-medium text-gray-600" onClick={() => setIsMenuOpen(false)}>Products</Link>
          <Link to="/cart" className="block text-base font-medium text-gray-600" onClick={() => setIsMenuOpen(false)}>Cart ({cartCount})</Link>
          {(user?.role === 'admin' || user?.email === 'ibryxx@gmail.com') && (
            <Link to="/admin" className="block text-base font-medium text-emerald-600 font-bold" onClick={() => setIsMenuOpen(false)}>Admin Dashboard</Link>
          )}
          {user ? (
            <>
              <Link to="/profile" className="block text-base font-medium text-gray-600" onClick={() => setIsMenuOpen(false)}>Profile</Link>
              <button onClick={handleLogout} className="block text-base font-medium text-gray-600">Logout</button>
            </>
          ) : (
            <Link to="/login" className="block text-base font-medium text-gray-600" onClick={() => setIsMenuOpen(false)}>Login</Link>
          )}
        </div>
      )}
    </header>
  );
}
