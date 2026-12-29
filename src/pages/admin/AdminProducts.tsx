import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { collection, deleteDoc, doc, onSnapshot, setDoc } from 'firebase/firestore';
import { AlertCircle, AlertTriangle, Edit2, Loader2, Package, Plus, Search, Trash2, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { db } from '../../firebase';
import { handleFirestoreError, OperationType } from '../../utils/firestoreUtils';
import { authFetch } from '../../utils/apiClient';
import { Category, Product } from '../../types';
import { evaluateProductAvailability, getProductImageUrl } from '../../utils/productUtils';
import Pagination from '../../components/admin/Pagination';

type StockFilter =
  | 'all'
  | 'in_stock'
  | 'low_stock'
  | 'out_of_stock'
  | 'online_disabled'
  | 'eligibility_unknown';
type SourceFilter = 'all' | 'ewity' | 'manual';
type ProductSort = 'name_asc' | 'name_desc' | 'price_desc' | 'price_asc' | 'stock_asc' | 'stock_desc';

export default function AdminProducts() {
  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const [searchTerm, setSearchTerm] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [stockFilter, setStockFilter] = useState<StockFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [sortBy, setSortBy] = useState<ProductSort>('name_asc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [updatingStock, setUpdatingStock] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [ewityDeleteModalOpen, setEwityDeleteModalOpen] = useState(false);
  const [ewityPreviewLoading, setEwityPreviewLoading] = useState(false);
  const [ewityPreviewCount, setEwityPreviewCount] = useState<number | null>(null);
  const [ewityPreviewError, setEwityPreviewError] = useState<string | null>(null);
  const [isBulkDeletingEwity, setIsBulkDeletingEwity] = useState(false);
  const [ewityDeleteError, setEwityDeleteError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    let productsReady = false;
    let categoriesReady = false;
    const markReady = () => {
      if (productsReady && categoriesReady) {
        setLoading(false);
      }
    };

    const unsubProducts = onSnapshot(
      collection(db, 'products'),
      (snap) => {
        const productsData = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Product));
        setProducts(productsData);
        productsReady = true;
        markReady();
      },
      (error) => {
        setBanner({
          type: 'error',
          text: error instanceof Error ? error.message : 'Failed to load products.',
        });
        productsReady = true;
        markReady();
      }
    );

    const unsubCategories = onSnapshot(
      collection(db, 'categories'),
      (snap) => {
        const categoriesData: Record<string, string> = {};
        snap.docs.forEach((d) => {
          const data = d.data() as Category;
          categoriesData[d.id] = data.name;
        });
        setCategories(categoriesData);
        categoriesReady = true;
        markReady();
      },
      (error) => {
        setBanner({
          type: 'error',
          text: error instanceof Error ? error.message : 'Failed to load categories.',
        });
        categoriesReady = true;
        markReady();
      }
    );

    return () => {
      unsubProducts();
      unsubCategories();
    };
  }, []);

  useEffect(() => {
    setPage(1);
  }, [searchTerm, categoryFilter, stockFilter, sourceFilter, sortBy]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (deleteConfirmId && !isDeleting) {
        setDeleteConfirmId(null);
      } else if (ewityDeleteModalOpen && !isBulkDeletingEwity) {
        setEwityDeleteModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deleteConfirmId, isDeleting, ewityDeleteModalOpen, isBulkDeletingEwity]);

  const handleStockUpdate = async (id: string, newStock: number) => {
    if (!Number.isFinite(newStock) || newStock < 0) return;
    setUpdatingStock(id);
    setBanner(null);
    try {
      const productRef = doc(db, 'products', id);
      await setDoc(productRef, { stock: newStock }, { merge: true });
    } catch (error) {
      setBanner({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to update stock.',
      });
    } finally {
      setUpdatingStock(null);
    }
  };

  const handleDelete = async (id: string) => {
    setIsDeleting(true);
    setBanner(null);
    try {
      await deleteDoc(doc(db, 'products', id));
      setDeleteConfirmId(null);
      setBanner({ type: 'success', text: 'Product deleted.' });
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `products/${id}`);
      setBanner({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to delete product.',
      });
    } finally {
      setIsDeleting(false);
    }
  };

  const fetchEwityDeletePreview = async () => {
    setEwityPreviewLoading(true);
    setEwityPreviewError(null);
    setEwityDeleteError(null);
    setEwityPreviewCount(null);
    try {
      const res = await authFetch('/api/admin/products/ewity-delete-preview');
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(
          typeof data?.error === 'string'
            ? data.error
            : `Failed to preview Ewity-synced products (HTTP ${res.status}).`
        );
      }
      const count = typeof data?.count === 'number' && Number.isFinite(data.count) ? data.count : 0;
      setEwityPreviewCount(Math.max(0, Math.floor(count)));
    } catch (error) {
      setEwityPreviewError(
        error instanceof Error ? error.message : 'Failed to preview Ewity-synced products.'
      );
    } finally {
      setEwityPreviewLoading(false);
    }
  };

  const handleOpenEwityDeleteModal = () => {
    setBanner(null);
    setEwityDeleteModalOpen(true);
    void fetchEwityDeletePreview();
  };

  const handleConfirmEwityBulkDelete = async () => {
    if (isBulkDeletingEwity || ewityPreviewLoading || !ewityPreviewCount || ewityPreviewCount <= 0) {
      return;
    }
    setIsBulkDeletingEwity(true);
    setEwityDeleteError(null);
    setBanner(null);
    try {
      const res = await authFetch('/api/admin/products/ewity-synced', {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => null);
      const deletedCount =
        typeof data?.deletedCount === 'number' && Number.isFinite(data.deletedCount)
          ? data.deletedCount
          : 0;
      const totalMatched =
        typeof data?.totalMatched === 'number' && Number.isFinite(data.totalMatched)
          ? data.totalMatched
          : null;
      const failedCount =
        typeof data?.failedCount === 'number' && Number.isFinite(data.failedCount)
          ? data.failedCount
          : null;

      if (!res.ok || data?.success === false) {
        const message =
          typeof data?.error === 'string'
            ? data.error
            : deletedCount > 0 && totalMatched !== null
              ? `Deleted ${deletedCount.toLocaleString()} of ${totalMatched.toLocaleString()} Ewity-synced products before a failure occurred.`
              : `Failed to delete Ewity-synced products (HTTP ${res.status}).`;
        setEwityDeleteError(message);
        if (deletedCount > 0 && failedCount !== null) {
          setEwityPreviewCount(Math.max(0, failedCount));
        }
        setBanner({ type: 'error', text: message });
        return;
      }

      setEwityDeleteModalOpen(false);
      setEwityPreviewCount(null);
      setEwityDeleteError(null);
      setBanner({
        type: 'success',
        text: `Deleted ${deletedCount.toLocaleString()} Ewity-synced ${deletedCount === 1 ? 'product' : 'products'}. Manual products, categories, orders, and payments remain untouched.`,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to delete Ewity-synced products.';
      setEwityDeleteError(message);
      setBanner({ type: 'error', text: message });
    } finally {
      setIsBulkDeletingEwity(false);
    }
  };

  const getProductStatusMeta = (p: Product) => {
    const evalResult = evaluateProductAvailability(p, 1);
    const hasTrackedNumeric = evalResult.tracksNumericStock && evalResult.numericStock !== null;
    const isLowStock =
      evalResult.status === 'available' &&
      hasTrackedNumeric &&
      evalResult.numericStock! > 0 &&
      evalResult.numericStock! < 10;
    const isInStock =
      evalResult.status === 'available' &&
      (!evalResult.tracksNumericStock || (hasTrackedNumeric && evalResult.numericStock! >= 10));

    let label = 'In stock';
    let toneClass = 'text-emerald-700';

    if (evalResult.status === 'inactive') {
      label = 'Inactive';
      toneClass = 'text-zinc-500';
    } else if (evalResult.status === 'online_disabled') {
      label = 'Online disabled';
      toneClass = 'text-slate-600';
    } else if (evalResult.status === 'eligibility_unknown') {
      label = 'Eligibility unknown';
      toneClass = 'text-amber-700';
    } else if (evalResult.status === 'out_of_stock') {
      label = 'Out of stock';
      toneClass = 'text-red-700';
    } else if (!evalResult.tracksNumericStock && evalResult.stockState === 'unknown') {
      label = 'Available';
      toneClass = 'text-emerald-700';
    } else if (isLowStock) {
      label = 'Low stock';
      toneClass = 'text-amber-700';
    }

    return {
      evalResult,
      hasTrackedNumeric,
      isLowStock,
      isInStock,
      label,
      toneClass,
    };
  };

  const filteredProducts = products
    .filter((p) => {
      const q = searchTerm.trim().toLowerCase();
      const categoryName = categories[p.category] || p.category || '';
      if (q && !p.name.toLowerCase().includes(q) && !categoryName.toLowerCase().includes(q) && !p.id.toLowerCase().includes(q)) {
        return false;
      }
      if (categoryFilter !== 'all' && p.category !== categoryFilter) return false;
      const meta = getProductStatusMeta(p);
      if (stockFilter === 'in_stock' && !meta.isInStock) return false;
      if (stockFilter === 'low_stock' && !meta.isLowStock) return false;
      if (stockFilter === 'out_of_stock' && meta.evalResult.status !== 'out_of_stock') return false;
      if (stockFilter === 'online_disabled' && meta.evalResult.status !== 'online_disabled') return false;
      if (stockFilter === 'eligibility_unknown' && meta.evalResult.status !== 'eligibility_unknown') return false;
      if (sourceFilter === 'ewity' && p.syncSource !== 'ewity') return false;
      if (sourceFilter === 'manual' && p.syncSource === 'ewity') return false;
      return true;
    })
    .sort((a, b) => {
      switch (sortBy) {
        case 'name_desc': return b.name.localeCompare(a.name);
        case 'price_desc': return Number(b.price || 0) - Number(a.price || 0);
        case 'price_asc': return Number(a.price || 0) - Number(b.price || 0);
        case 'stock_asc': return Number(a.stock || 0) - Number(b.stock || 0);
        case 'stock_desc': return Number(b.stock || 0) - Number(a.stock || 0);
        default: return a.name.localeCompare(b.name);
      }
    });

  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedProducts = filteredProducts.slice((safePage - 1) * pageSize, safePage * pageSize);

  const summary = {
    total: products.length,
    lowStock: products.filter((p) => getProductStatusMeta(p).isLowStock).length,
    outOfStock: products.filter((p) => getProductStatusMeta(p).evalResult.status === 'out_of_stock').length,
    ewitySynced: products.filter((p) => p.syncSource === 'ewity').length,
  };

  return (
    <div className="space-y-8 pb-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-zinc-900">Products</h1>
          <p className="text-sm sm:text-base text-zinc-500 mt-1">
            Manage your catalog, pricing, and inventory levels.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 self-start sm:self-auto">
          <button
            type="button"
            onClick={handleOpenEwityDeleteModal}
            className="bg-red-50 border border-red-200 text-red-700 px-5 py-3 rounded-2xl text-sm font-bold inline-flex items-center justify-center gap-2 hover:bg-red-100 hover:border-red-300 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/30"
          >
            <Trash2 size={16} />
            <span>Delete Ewity Products</span>
          </button>
          <Link
            to="/admin/products/add"
            className="bg-zinc-900 text-white px-6 py-3 rounded-2xl text-sm font-bold inline-flex items-center justify-center gap-2 hover:bg-zinc-800 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/30"
          >
            <Plus size={18} />
            <span>Add Product</span>
          </Link>
        </div>
      </div>

      {banner && (
        <div
          role={banner.type === 'error' ? 'alert' : 'status'}
          className={`p-4 rounded-2xl border flex items-center justify-between gap-3 text-sm font-medium ${
            banner.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          <div className="flex items-center gap-2.5">
            <AlertCircle size={18} className="shrink-0" />
            <span>{banner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setBanner(null)}
            aria-label="Dismiss notification"
            className="p-1 hover:opacity-70"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* Inventory Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 tabular-nums">
        {[
          { label: 'Total Products', value: summary.total },
          { label: 'Low Stock (<10)', value: summary.lowStock, tone: summary.lowStock > 0 ? 'text-amber-700' : 'text-zinc-900' },
          { label: 'Out of Stock', value: summary.outOfStock, tone: summary.outOfStock > 0 ? 'text-red-700' : 'text-zinc-900' },
          { label: 'Ewity Synced', value: summary.ewitySynced },
        ].map((s) => (
          <div key={s.label} className="bg-white rounded-2xl border border-zinc-200 px-5 py-4">
            <p className="text-xs text-zinc-500">{s.label}</p>
            <p className={`text-2xl font-bold mt-1 ${s.tone || 'text-zinc-900'}`}>{s.value}</p>
          </div>
        ))}
      </div>

      <div className="bg-white rounded-[32px] border border-zinc-200 shadow-sm overflow-hidden">
        <div className="p-6 border-b border-zinc-100 flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          <div className="relative w-full xl:w-80">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
            <input
              type="search"
              aria-label="Search products"
              placeholder="Search name, category, ID..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-11 pr-4 py-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by category"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="px-3 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
            >
              <option value="all">All Categories</option>
              {Object.entries(categories).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by stock level"
              value={stockFilter}
              onChange={(e) => setStockFilter(e.target.value as StockFilter)}
              className="px-3 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
            >
              <option value="all">All Statuses</option>
              <option value="in_stock">In Stock (10+ / Available)</option>
              <option value="low_stock">Low Stock (1–9)</option>
              <option value="out_of_stock">Out of Stock</option>
              <option value="online_disabled">Online Disabled</option>
              <option value="eligibility_unknown">Eligibility Unknown</option>
            </select>

            <select
              aria-label="Filter by sync source"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as SourceFilter)}
              className="px-3 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
            >
              <option value="all">All Sources</option>
              <option value="ewity">Ewity POS</option>
              <option value="manual">Manual</option>
            </select>

            <select
              aria-label="Sort products"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as ProductSort)}
              className="px-3 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
            >
              <option value="name_asc">Name A–Z</option>
              <option value="name_desc">Name Z–A</option>
              <option value="price_desc">Price High–Low</option>
              <option value="price_asc">Price Low–High</option>
              <option value="stock_asc">Stock Low–High</option>
              <option value="stock_desc">Stock High–Low</option>
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="text-[11px] font-semibold text-zinc-400 border-b border-zinc-100">
                <th className="px-6 py-4">Product</th>
                <th className="px-4 py-4">Category</th>
                <th className="px-4 py-4">Price</th>
                <th className="px-4 py-4">Inventory</th>
                <th className="px-4 py-4">Status</th>
                <th className="px-6 py-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {loading ? (
                [1, 2, 3, 4].map((i) => (
                  <tr key={i} className="animate-pulse">
                    <td className="px-6 py-5"><div className="h-12 bg-zinc-100 rounded-xl w-52" /></td>
                    <td className="px-4 py-5"><div className="h-4 bg-zinc-100 rounded w-24" /></td>
                    <td className="px-4 py-5"><div className="h-4 bg-zinc-100 rounded w-20" /></td>
                    <td className="px-4 py-5"><div className="h-9 bg-zinc-100 rounded w-20" /></td>
                    <td className="px-4 py-5"><div className="h-4 bg-zinc-100 rounded w-20" /></td>
                    <td className="px-6 py-5"><div className="h-9 bg-zinc-100 rounded w-20 ml-auto" /></td>
                  </tr>
                ))
              ) : paginatedProducts.length > 0 ? (
                paginatedProducts.map((product) => (
                  <tr key={product.id} className="hover:bg-zinc-50/60 transition-colors">
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-3.5">
                        <div className="w-12 h-12 rounded-xl bg-zinc-100 overflow-hidden shrink-0 border border-zinc-200 flex items-center justify-center">
                          {(() => {
                            const thumbUrl = getProductImageUrl(product);
                            if (thumbUrl && !failedImages[thumbUrl]) {
                              return (
                                <img
                                  src={thumbUrl}
                                  alt={product.name}
                                  className="w-full h-full object-cover"
                                  referrerPolicy="no-referrer"
                                  loading="lazy"
                                  onError={() =>
                                    setFailedImages((prev) =>
                                      prev[thumbUrl] ? prev : { ...prev, [thumbUrl]: true }
                                    )
                                  }
                                />
                              );
                            }
                            return <Package size={18} className="text-zinc-400" />;
                          })()}
                        </div>
                        <div className="min-w-0">
                          <p className="font-semibold text-zinc-900 text-sm truncate max-w-[220px]">
                            {product.name}
                          </p>
                          <p className="text-[11px] text-zinc-500 mt-0.5 font-mono">
                            #{product.id.slice(-6).toUpperCase()}
                            {product.syncSource === 'ewity' ? ' · Ewity POS' : ''}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-4 text-xs font-medium text-zinc-600">
                      {categories[product.category] || product.category || 'Uncategorized'}
                    </td>
                    <td className="px-4 py-4 text-sm font-semibold text-zinc-900 tabular-nums whitespace-nowrap">
                      MVR {Number(product.price || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                    </td>
                    <td className="px-4 py-4">
                      {(() => {
                        const statusMeta = getProductStatusMeta(product);
                        if (!statusMeta.evalResult.tracksNumericStock) {
                          return (
                            <span
                              className="text-xs font-medium text-zinc-500"
                              title="Ewity did not supply a numeric stock count for this product."
                            >
                              Managed by Ewity
                            </span>
                          );
                        }
                        return (
                          <div className="flex items-center gap-2">
                            <div className="relative">
                              <input
                                type="number"
                                min={product.syncSource === 'ewity' ? undefined : 0}
                                aria-label={`Stock quantity for ${product.name}`}
                                value={product.stock}
                                disabled={
                                  updatingStock === product.id ||
                                  (product.variants && product.variants.length > 0)
                                }
                                onChange={(e) => handleStockUpdate(product.id, Number(e.target.value))}
                                className="w-20 px-3 py-1.5 bg-zinc-50 border border-zinc-200 rounded-xl text-sm font-semibold text-zinc-900 tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15 disabled:opacity-50"
                              />
                              {updatingStock === product.id && (
                                <div className="absolute inset-0 flex items-center justify-center bg-white/60 rounded-xl">
                                  <div className="w-4 h-4 border-2 border-zinc-300 border-b-zinc-900 rounded-full animate-spin" />
                                </div>
                              )}
                            </div>
                            {product.variants && product.variants.length > 0 && (
                              <span className="text-[11px] text-zinc-400">
                                {product.variants.length === 1 ? 'Ewity' : `${product.variants.length} vars`}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="px-4 py-4 text-xs font-semibold whitespace-nowrap">
                      {(() => {
                        const statusMeta = getProductStatusMeta(product);
                        return (
                          <span
                            className={statusMeta.toneClass}
                            title={statusMeta.evalResult.reason || undefined}
                          >
                            {statusMeta.label}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="px-6 py-4 text-right">
                      <div className="flex justify-end gap-2">
                        <Link
                          to={`/admin/products/edit/${product.id}`}
                          aria-label={`Edit ${product.name}`}
                          className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center bg-white border border-zinc-200 text-zinc-600 hover:text-zinc-900 hover:border-zinc-900 rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20"
                          title="Edit Product"
                        >
                          <Edit2 size={15} />
                        </Link>
                        <button
                          type="button"
                          onClick={() => setDeleteConfirmId(product.id)}
                          aria-label={`Delete ${product.name}`}
                          className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center bg-white border border-zinc-200 text-zinc-600 hover:text-red-600 hover:border-red-600 rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/20"
                          title="Delete Product"
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={6} className="px-6 py-16 text-center">
                    <div className="flex flex-col items-center max-w-xs mx-auto">
                      <div className="w-16 h-16 bg-zinc-100 rounded-2xl flex items-center justify-center text-zinc-400 mb-4">
                        <Package size={28} />
                      </div>
                      <h3 className="text-lg font-bold text-zinc-900 mb-1">No products found</h3>
                      <p className="text-zinc-500 text-sm mb-6">
                        Adjust your search or filters, or add a new product.
                      </p>
                      <Link
                        to="/admin/products/add"
                        className="bg-zinc-900 text-white px-5 py-2.5 rounded-xl font-semibold text-sm hover:bg-zinc-800 transition-colors"
                      >
                        Add Product
                      </Link>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          currentPage={safePage}
          totalItems={filteredProducts.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="products"
        />
      </div>

      {/* Delete Confirmation Modal */}
      <AnimatePresence>
        {deleteConfirmId && (
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center p-4"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-product-title"
          >
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !isDeleting && setDeleteConfirmId(null)}
              className="absolute inset-0 bg-zinc-900/40 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 16 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 16 }}
              className="relative bg-white rounded-[32px] p-8 max-w-md w-full shadow-2xl border border-zinc-200"
            >
              <div className="flex items-center justify-center w-16 h-16 bg-red-50 text-red-600 rounded-2xl mb-6 mx-auto">
                <AlertTriangle size={32} />
              </div>
              <h2 id="delete-product-title" className="text-xl font-bold text-center text-zinc-900 mb-2">
                Delete Product?
              </h2>
              <p className="text-sm text-zinc-500 text-center mb-8 leading-relaxed">
                This action is permanent and removes the product listing from Firestore.
              </p>
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  onClick={() => handleDelete(deleteConfirmId)}
                  disabled={isDeleting}
                  className="w-full py-3.5 bg-red-600 text-white text-sm font-bold rounded-2xl hover:bg-red-700 transition-colors disabled:opacity-50 flex items-center justify-center"
                >
                  {isDeleting ? (
                    <div className="w-5 h-5 border-2 border-white/30 border-b-white rounded-full animate-spin" />
                  ) : (
                    'Confirm Deletion'
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setDeleteConfirmId(null)}
                  disabled={isDeleting}
                  className="w-full py-3.5 bg-zinc-100 text-zinc-700 text-sm font-bold rounded-2xl hover:bg-zinc-200 transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Bulk Delete Ewity-Synced Products Modal */}
      <AnimatePresence>
        {ewityDeleteModalOpen && (
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center p-4"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="bulk-delete-ewity-title"
          >
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !isBulkDeletingEwity && setEwityDeleteModalOpen(false)}
              className="absolute inset-0 bg-zinc-900/40 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 16 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 16 }}
              className="relative bg-white rounded-[32px] p-8 max-w-lg w-full shadow-2xl border border-zinc-200 max-h-[90vh] overflow-y-auto"
            >
              <div className="flex items-center justify-center w-16 h-16 bg-red-50 text-red-600 rounded-2xl mb-5 mx-auto">
                <AlertTriangle size={32} />
              </div>
              <h2
                id="bulk-delete-ewity-title"
                className="text-xl font-bold text-center text-zinc-900 mb-2"
              >
                Delete Ewity-Synced Products?
              </h2>

              {ewityPreviewLoading ? (
                <div className="py-8 flex flex-col items-center justify-center gap-3 text-zinc-500 text-sm">
                  <Loader2 size={24} className="animate-spin text-zinc-600" />
                  <span>Counting Ewity-synced products in Firestore...</span>
                </div>
              ) : ewityPreviewError ? (
                <div className="space-y-5 mt-4">
                  <div
                    role="alert"
                    className="p-4 rounded-2xl bg-red-50 border border-red-200 text-red-800 text-sm flex items-start gap-2.5"
                  >
                    <AlertCircle size={18} className="shrink-0 mt-0.5" />
                    <span>{ewityPreviewError}</span>
                  </div>
                  <div className="flex flex-col gap-3">
                    <button
                      type="button"
                      onClick={() => void fetchEwityDeletePreview()}
                      className="w-full py-3.5 bg-zinc-900 text-white text-sm font-bold rounded-2xl hover:bg-zinc-800 transition-colors"
                    >
                      Retry Preview
                    </button>
                    <button
                      type="button"
                      onClick={() => setEwityDeleteModalOpen(false)}
                      className="w-full py-3.5 bg-zinc-100 text-zinc-700 text-sm font-bold rounded-2xl hover:bg-zinc-200 transition-colors"
                    >
                      Close
                    </button>
                  </div>
                </div>
              ) : ewityPreviewCount === 0 ? (
                <div className="space-y-6 mt-3">
                  <p className="text-sm text-zinc-600 text-center leading-relaxed">
                    There are currently <span className="font-semibold text-zinc-900">0</span>{' '}
                    products marked <code className="text-xs bg-zinc-100 px-1.5 py-0.5 rounded">syncSource = ewity</code>{' '}
                    in the NalaLuxe database. Nothing will be deleted.
                  </p>
                  <div className="flex flex-col gap-3">
                    <button
                      type="button"
                      disabled
                      className="w-full py-3.5 bg-red-600 text-white text-sm font-bold rounded-2xl opacity-40 cursor-not-allowed"
                    >
                      No Ewity Products to Delete
                    </button>
                    <button
                      type="button"
                      onClick={() => setEwityDeleteModalOpen(false)}
                      className="w-full py-3.5 bg-zinc-100 text-zinc-700 text-sm font-bold rounded-2xl hover:bg-zinc-200 transition-colors"
                    >
                      Close
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-5 mt-3">
                  <div className="rounded-2xl bg-red-50 border border-red-200 px-4 py-3 text-center">
                    <p className="text-xs font-semibold uppercase tracking-wide text-red-700">
                      Matching Products Found
                    </p>
                    <p className="text-3xl font-bold text-red-800 tabular-nums mt-1">
                      {(ewityPreviewCount ?? 0).toLocaleString()}
                    </p>
                    <p className="text-xs text-red-700 mt-1">
                      {ewityPreviewCount === 1 ? 'product' : 'products'} marked{' '}
                      <code className="bg-red-100 px-1.5 py-0.5 rounded font-mono">
                        syncSource = ewity
                      </code>
                    </p>
                  </div>

                  <div className="rounded-2xl bg-zinc-50 border border-zinc-200 p-4 space-y-2.5 text-sm text-zinc-700 leading-relaxed">
                    <p className="font-semibold text-zinc-900">What will happen:</p>
                    <ul className="list-disc pl-5 space-y-1.5 text-xs sm:text-sm">
                      <li>
                        Only products marked{' '}
                        <code className="bg-zinc-200/70 px-1 rounded font-mono text-xs">
                          syncSource = ewity
                        </code>{' '}
                        will be deleted from the NalaLuxe database.
                      </li>
                      <li>Manually created products and products without a sync source will remain untouched.</li>
                      <li>Categories, orders, payments, customers, and all other records will remain untouched.</li>
                      <li>Nothing will be deleted from Ewity POS itself.</li>
                      <li>This operation is permanent and cannot be undone from the dashboard.</li>
                      <li>Products may be imported again during a future Ewity catalogue synchronization.</li>
                    </ul>
                  </div>

                  {ewityDeleteError && (
                    <div
                      role="alert"
                      className="p-4 rounded-2xl bg-red-50 border border-red-200 text-red-800 text-sm flex items-start gap-2.5"
                    >
                      <AlertCircle size={18} className="shrink-0 mt-0.5" />
                      <span>{ewityDeleteError}</span>
                    </div>
                  )}

                  <div className="flex flex-col gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => void handleConfirmEwityBulkDelete()}
                      disabled={isBulkDeletingEwity || !ewityPreviewCount || ewityPreviewCount <= 0}
                      className="w-full py-3.5 px-4 bg-red-600 text-white text-sm font-bold rounded-2xl hover:bg-red-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                    >
                      {isBulkDeletingEwity ? (
                        <>
                          <Loader2 size={18} className="animate-spin" />
                          <span>Deleting Ewity Products...</span>
                        </>
                      ) : (
                        <span>
                          Permanently Delete {(ewityPreviewCount ?? 0).toLocaleString()} Ewity{' '}
                          {ewityPreviewCount === 1 ? 'Product' : 'Products'}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEwityDeleteModalOpen(false)}
                      disabled={isBulkDeletingEwity}
                      className="w-full py-3.5 bg-zinc-100 text-zinc-700 text-sm font-bold rounded-2xl hover:bg-zinc-200 transition-colors disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
