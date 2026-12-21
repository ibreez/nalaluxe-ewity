import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { collection, getDocs, deleteDoc, doc, query, where } from 'firebase/firestore';
import { db, auth } from '../../firebase';
import { Plus, Search } from 'lucide-react';
import CategoryTable from '../../components/admin/CategoryTable';

interface Category {
  id: string;
  name: string;
  description: string;
  slug: string;
  parentId?: string;
  image?: string;
}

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

export default function AdminCategories() {
  const [categories, setCategories] = useState<Category[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');

  const handleFirestoreError = (error: unknown, operationType: OperationType, path: string | null) => {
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
    };
    console.error('Firestore Error: ', JSON.stringify(errInfo));
    throw new Error(JSON.stringify(errInfo));
  };

  useEffect(() => {
    const fetchCategories = async () => {
      const path = 'categories';
      try {
        const snapshot = await getDocs(collection(db, path));
        const data = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Category));
        console.log("Fetched categories:", data);
        setCategories(data);
      } catch (error) {
        console.error("Error fetching categories:", error);
        try {
          handleFirestoreError(error, OperationType.GET, path);
        } catch (e) {
          // Error is already logged
        }
      } finally {
        setLoading(false);
      }
    };
    fetchCategories();
  }, []);

  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [isCheckingDependencies, setIsCheckingDependencies] = useState(false);
  const [dependencyError, setDependencyError] = useState<string | null>(null);

  const handleDelete = async (id: string) => {
    setIsCheckingDependencies(true);
    setDependencyError(null);
    
    try {
      // Check for subcategories
      const subcatsQuery = query(collection(db, 'categories'), where('parentId', '==', id));
      const subcatsSnapshot = await getDocs(subcatsQuery);
      
      if (!subcatsSnapshot.empty) {
        setDependencyError(`This category has ${subcatsSnapshot.size} subcategories. Please delete or reassign them first.`);
        setIsCheckingDependencies(false);
        return;
      }

      // Check for products
      const productsQuery = query(collection(db, 'products'), where('category', '==', id));
      const productsSnapshot = await getDocs(productsQuery);
      
      if (!productsSnapshot.empty) {
        setDependencyError(`This category is linked to ${productsSnapshot.size} products. Please reassign the products to another category first.`);
        setIsCheckingDependencies(false);
        return;
      }

      const path = `categories/${id}`;
      await deleteDoc(doc(db, 'categories', id));
      setCategories(categories.filter(c => c.id !== id));
      setDeletingId(null);
    } catch (error) {
      console.error("Error deleting category:", error);
      handleFirestoreError(error, OperationType.DELETE, `categories/${id}`);
    } finally {
      setIsCheckingDependencies(false);
    }
  };

  const filteredCategories = categories.filter(c => 
    c.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
    c.description?.toLowerCase().includes(searchTerm.toLowerCase())
  );

  return (
    <div className="space-y-8">
      {/* Delete Confirmation Modal */}
      {deletingId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
          <div className="bg-white rounded-3xl p-8 max-w-sm w-full shadow-2xl space-y-6">
            <div className="space-y-2 text-center">
              <h3 className="text-xl font-bold">Delete Category?</h3>
              {dependencyError ? (
                <div className="p-4 bg-red-50 text-red-600 rounded-2xl text-sm font-medium">
                  {dependencyError}
                </div>
              ) : (
                <p className="text-gray-500 text-sm">
                  Are you sure you want to delete this category? This action cannot be undone.
                </p>
              )}
            </div>
            <div className="flex space-x-3">
              <button 
                onClick={() => {
                  setDeletingId(null);
                  setDependencyError(null);
                }}
                className="flex-1 px-6 py-3 rounded-full font-bold border border-gray-200 hover:bg-gray-50 transition-colors"
                disabled={isCheckingDependencies}
              >
                {dependencyError ? 'Close' : 'Cancel'}
              </button>
              {!dependencyError && (
                <button 
                  onClick={() => handleDelete(deletingId)}
                  disabled={isCheckingDependencies}
                  className="flex-1 px-6 py-3 rounded-full font-bold bg-red-500 text-white hover:bg-red-600 transition-colors disabled:opacity-50 flex items-center justify-center"
                >
                  {isCheckingDependencies ? (
                    <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  ) : (
                    'Delete'
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Categories</h1>
          <p className="text-gray-500 mt-1">Organize your products into logical groups.</p>
        </div>
        <Link 
          to="/admin/categories/add"
          className="bg-black text-white px-6 py-3 rounded-full font-medium flex items-center space-x-2 hover:bg-gray-800 transition-colors"
        >
          <Plus size={18} />
          <span>Add Category</span>
        </Link>
      </div>

      <div className="space-y-4">
        <div className="flex justify-between items-center">
          <div className="relative w-64">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
            <input 
              type="text" 
              placeholder="Search categories..." 
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-2 border border-gray-200 rounded-full text-sm focus:outline-none focus:ring-1 focus:ring-black"
            />
          </div>
        </div>

        <CategoryTable 
          categories={filteredCategories}
          allCategories={categories}
          loading={loading}
          searchTerm={searchTerm}
          onDelete={setDeletingId}
        />
      </div>
    </div>
  );
}
