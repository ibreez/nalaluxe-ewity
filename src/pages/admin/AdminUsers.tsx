import { useEffect, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Edit2,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  User as UserIcon,
  Users,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useSelector } from 'react-redux';
import { RootState } from '../../redux/store';
import { authFetch } from '../../utils/apiClient';
import Pagination from '../../components/admin/Pagination';

interface AdminUserRow {
  uid: string;
  name: string;
  email: string;
  role: 'customer' | 'admin';
  createdAt: string | null;
  orderCount: number;
  totalSpent: number;
  lastOrderAt: string | null;
}

type RoleFilter = 'all' | 'customer' | 'admin';
type UserSort = 'newest' | 'name_asc' | 'orders_desc' | 'spend_desc';

function formatDate(iso: string | null) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

export default function AdminUsers() {
  const currentUser = useSelector((state: RootState) => state.auth.user);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [sortBy, setSortBy] = useState<UserSort>('newest');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [editingUser, setEditingUser] = useState<AdminUserRow | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const loadUsers = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch('/api/admin/users');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to load users.');
      setUsers(Array.isArray(data.users) ? data.users : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load users.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadUsers();
  }, []);

  useEffect(() => {
    setPage(1);
  }, [searchTerm, roleFilter, sortBy]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (editingUser && !isUpdating) setEditingUser(null);
        else if (deleteConfirmId && !isDeleting) setDeleteConfirmId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deleteConfirmId, editingUser, isDeleting, isUpdating]);

  const handleUpdateRole = async (newRole: 'customer' | 'admin') => {
    if (!editingUser) return;
    setIsUpdating(true);
    setBanner(null);
    try {
      const res = await authFetch(`/api/admin/users/${editingUser.uid}/role`, {
        method: 'POST',
        body: JSON.stringify({ role: newRole }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to update user role.');
      setUsers((prev) =>
        prev.map((u) => (u.uid === editingUser.uid ? { ...u, role: newRole } : u))
      );
      setBanner({
        type: 'success',
        text: `Updated role for ${editingUser.name || editingUser.email} to ${newRole}.`,
      });
      setEditingUser(null);
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to update user role.',
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleDeleteUser = async (uid: string) => {
    setIsDeleting(true);
    setBanner(null);
    try {
      const res = await authFetch(`/api/admin/users/${uid}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to delete user.');
      setUsers((prev) => prev.filter((u) => u.uid !== uid));
      setDeleteConfirmId(null);
      setBanner({ type: 'success', text: 'User profile deleted.' });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to delete user.',
      });
    } finally {
      setIsDeleting(false);
    }
  };

  const filteredUsers = users
    .filter((u) => {
      const q = searchTerm.trim().toLowerCase();
      if (q && !u.name.toLowerCase().includes(q) && !u.email.toLowerCase().includes(q) && !u.uid.toLowerCase().includes(q)) {
        return false;
      }
      if (roleFilter !== 'all' && u.role !== roleFilter) return false;
      return true;
    })
    .sort((a, b) => {
      if (sortBy === 'name_asc') return (a.name || a.email).localeCompare(b.name || b.email);
      if (sortBy === 'orders_desc') return b.orderCount - a.orderCount;
      if (sortBy === 'spend_desc') return b.totalSpent - a.totalSpent;
      const aMs = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const bMs = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return bMs - aMs;
    });

  const totalPages = Math.max(1, Math.ceil(filteredUsers.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedUsers = filteredUsers.slice((safePage - 1) * pageSize, safePage * pageSize);

  const summary = {
    total: users.length,
    admins: users.filter((u) => u.role === 'admin').length,
    buyers: users.filter((u) => u.orderCount > 0).length,
    totalLifetimeValue: users.reduce((acc, u) => acc + u.totalSpent, 0),
  };

  return (
    <div className="space-y-8 pb-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-zinc-900">Users</h1>
          <p className="text-sm sm:text-base text-zinc-500 mt-1">
            Customer summaries, order history totals, and audited role-based access control.
          </p>
        </div>
        <button
          type="button"
          onClick={loadUsers}
          disabled={loading}
          className="inline-flex items-center gap-2 px-4 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 self-start sm:self-auto"
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          Refresh
        </button>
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
            {banner.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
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

      {error && (
        <div role="alert" className="p-4 rounded-2xl border border-red-200 bg-red-50 text-red-800 text-sm flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <AlertCircle size={18} />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={loadUsers}
            className="px-3.5 py-1.5 bg-red-600 text-white rounded-xl text-xs font-semibold hover:bg-red-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* Customer Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 tabular-nums">
        {[
          { label: 'Total Accounts', value: summary.total },
          { label: 'Customers with Orders', value: summary.buyers },
          { label: 'Administrators', value: summary.admins },
          {
            label: 'Combined Spend',
            value: `MVR ${summary.totalLifetimeValue.toLocaleString(undefined, { minimumFractionDigits: 2 })}`,
          },
        ].map((s) => (
          <div key={s.label} className="bg-white rounded-2xl border border-zinc-200 px-5 py-4">
            <p className="text-xs text-zinc-500">{s.label}</p>
            <p className="text-xl sm:text-2xl font-bold text-zinc-900 mt-1">{s.value}</p>
          </div>
        ))}
      </div>

      <div className="bg-white rounded-[32px] border border-zinc-200 shadow-sm overflow-hidden">
        <div className="p-6 border-b border-zinc-100 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="relative w-full lg:w-80">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
            <input
              type="search"
              aria-label="Search users"
              placeholder="Search name, email, UID..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-11 pr-4 py-2.5 bg-zinc-50 border border-zinc-200 rounded-xl text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by role"
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value as RoleFilter)}
              className="px-3 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
            >
              <option value="all">All Roles</option>
              <option value="customer">Customers</option>
              <option value="admin">Admins</option>
            </select>
            <select
              aria-label="Sort users"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as UserSort)}
              className="px-3 py-2.5 bg-white border border-zinc-200 rounded-xl text-xs font-semibold text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/15"
            >
              <option value="newest">Newest first</option>
              <option value="name_asc">Name A–Z</option>
              <option value="orders_desc">Most orders</option>
              <option value="spend_desc">Highest spend</option>
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="text-[11px] font-semibold text-zinc-400 border-b border-zinc-100">
                <th className="px-6 py-4">User</th>
                <th className="px-4 py-4">Role</th>
                <th className="px-4 py-4">Orders</th>
                <th className="px-4 py-4">Total Spent</th>
                <th className="px-4 py-4">Joined</th>
                <th className="px-6 py-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {loading ? (
                [1, 2, 3].map((i) => (
                  <tr key={i} className="animate-pulse">
                    <td className="px-6 py-4"><div className="h-10 bg-zinc-100 rounded w-48" /></td>
                    <td className="px-4 py-4"><div className="h-4 bg-zinc-100 rounded w-16" /></td>
                    <td className="px-4 py-4"><div className="h-4 bg-zinc-100 rounded w-12" /></td>
                    <td className="px-4 py-4"><div className="h-4 bg-zinc-100 rounded w-24" /></td>
                    <td className="px-4 py-4"><div className="h-4 bg-zinc-100 rounded w-20" /></td>
                    <td className="px-6 py-4"><div className="h-8 bg-zinc-100 rounded w-20 ml-auto" /></td>
                  </tr>
                ))
              ) : paginatedUsers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-6 py-16 text-center">
                    <div className="flex flex-col items-center max-w-xs mx-auto">
                      <div className="w-16 h-16 bg-zinc-100 rounded-2xl flex items-center justify-center text-zinc-400 mb-4">
                        <Users size={28} />
                      </div>
                      <h3 className="text-lg font-bold text-zinc-900 mb-1">No users found</h3>
                      <p className="text-zinc-500 text-sm">Try another search or role filter.</p>
                    </div>
                  </td>
                </tr>
              ) : (
                paginatedUsers.map((user) => {
                  const isSelf = currentUser?.uid === user.uid;
                  return (
                    <tr key={user.uid} className="hover:bg-zinc-50/60 transition-colors">
                      <td className="px-6 py-4">
                        <p className="font-semibold text-sm text-zinc-900">
                          {user.name || 'Unnamed User'}
                          {isSelf && <span className="ml-2 text-[11px] text-zinc-400 font-normal">(You)</span>}
                        </p>
                        <p className="text-xs text-zinc-500 mt-0.5">{user.email}</p>
                      </td>
                      <td className="px-4 py-4 text-xs font-semibold">
                        <span className={user.role === 'admin' ? 'text-zinc-900' : 'text-zinc-500'}>
                          {user.role === 'admin' ? 'Administrator' : 'Customer'}
                        </span>
                      </td>
                      <td className="px-4 py-4 text-sm font-medium text-zinc-900 tabular-nums">
                        {user.orderCount}
                        {user.lastOrderAt && (
                          <span className="block text-[11px] text-zinc-400 font-normal">
                            Last: {formatDate(user.lastOrderAt)}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-4 text-sm font-semibold text-zinc-900 tabular-nums whitespace-nowrap">
                        MVR {user.totalSpent.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                      </td>
                      <td className="px-4 py-4 text-xs text-zinc-500 whitespace-nowrap tabular-nums">
                        {formatDate(user.createdAt)}
                      </td>
                      <td className="px-6 py-4 text-right">
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setEditingUser(user)}
                            aria-label={`Edit role for ${user.name || user.email}`}
                            className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center rounded-xl border border-zinc-200 text-zinc-600 hover:text-zinc-900 hover:border-zinc-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20"
                            title="Edit Role"
                          >
                            <Edit2 size={15} />
                          </button>
                          <button
                            type="button"
                            disabled={isSelf}
                            onClick={() => setDeleteConfirmId(user.uid)}
                            aria-label={`Delete ${user.name || user.email}`}
                            className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center rounded-xl border border-zinc-200 text-zinc-600 hover:text-red-600 hover:border-red-600 disabled:opacity-30 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/20"
                            title={isSelf ? 'Cannot delete your own account' : 'Delete User'}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          currentPage={safePage}
          totalItems={filteredUsers.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="users"
        />
      </div>

      {/* Edit Role Modal */}
      <AnimatePresence>
        {editingUser && (
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-zinc-900/40 backdrop-blur-sm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-role-title"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              className="bg-white rounded-[32px] p-8 max-w-md w-full shadow-2xl border border-zinc-200 relative"
            >
              <button
                type="button"
                onClick={() => setEditingUser(null)}
                aria-label="Close role dialog"
                className="absolute right-6 top-6 text-zinc-400 hover:text-zinc-900 transition-colors"
              >
                <X size={20} />
              </button>

              <h2 id="edit-role-title" className="text-xl font-bold text-zinc-900 mb-1">
                Edit User Role
              </h2>
              <p className="text-sm text-zinc-500 mb-6">
                Change permissions for{' '}
                <strong className="text-zinc-900">{editingUser.name || editingUser.email}</strong>.
                Changes are recorded in the audit log.
              </p>

              <div className="space-y-3">
                <button
                  type="button"
                  onClick={() => handleUpdateRole('customer')}
                  disabled={isUpdating || currentUser?.uid === editingUser.uid}
                  className={`w-full p-4 rounded-2xl border-2 transition-colors flex items-center justify-between disabled:opacity-40 disabled:cursor-not-allowed ${
                    editingUser.role === 'customer'
                      ? 'border-zinc-900 bg-zinc-50'
                      : 'border-zinc-200 hover:border-zinc-300'
                  }`}
                >
                  <div className="flex items-center gap-3.5">
                    <div className="w-10 h-10 rounded-xl bg-zinc-100 flex items-center justify-center">
                      <UserIcon size={18} className="text-zinc-600" />
                    </div>
                    <div className="text-left">
                      <p className="font-bold text-sm text-zinc-900">Customer</p>
                      <p className="text-xs text-zinc-500">Standard storefront access.</p>
                    </div>
                  </div>
                  {editingUser.role === 'customer' && <Check size={18} className="text-zinc-900" />}
                </button>

                <button
                  type="button"
                  onClick={() => handleUpdateRole('admin')}
                  disabled={isUpdating}
                  className={`w-full p-4 rounded-2xl border-2 transition-colors flex items-center justify-between disabled:opacity-40 ${
                    editingUser.role === 'admin'
                      ? 'border-zinc-900 bg-zinc-50'
                      : 'border-zinc-200 hover:border-zinc-300'
                  }`}
                >
                  <div className="flex items-center gap-3.5">
                    <div className="w-10 h-10 rounded-xl bg-zinc-900 flex items-center justify-center">
                      <Shield size={18} className="text-white" />
                    </div>
                    <div className="text-left">
                      <p className="font-bold text-sm text-zinc-900">Administrator</p>
                      <p className="text-xs text-zinc-500">Full access to admin console & audit actions.</p>
                    </div>
                  </div>
                  {editingUser.role === 'admin' && <Check size={18} className="text-zinc-900" />}
                </button>
              </div>

              {currentUser?.uid === editingUser.uid && (
                <p className="text-xs text-zinc-500 mt-4">
                  Self-demotion is blocked to prevent losing admin access.
                </p>
              )}

              {isUpdating && (
                <div className="mt-5 flex justify-center">
                  <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-zinc-900" />
                </div>
              )}
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Delete Confirmation Modal */}
      <AnimatePresence>
        {deleteConfirmId && (
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-zinc-900/40 backdrop-blur-sm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-user-title"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              className="bg-white rounded-[32px] p-8 max-w-md w-full shadow-2xl border border-zinc-200"
            >
              <div className="flex items-center justify-center w-16 h-16 bg-red-50 rounded-2xl mb-6 mx-auto">
                <AlertTriangle className="text-red-600" size={32} />
              </div>
              <h2 id="delete-user-title" className="text-xl font-bold text-center text-zinc-900 mb-2">
                Delete User?
              </h2>
              <p className="text-sm text-zinc-500 text-center mb-8">
                Removes this user profile from Firestore and records the event in the audit log.
              </p>
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  onClick={() => handleDeleteUser(deleteConfirmId)}
                  disabled={isDeleting}
                  className="w-full py-3.5 rounded-2xl text-sm font-bold bg-red-600 text-white hover:bg-red-700 transition-colors disabled:opacity-50 flex items-center justify-center"
                >
                  {isDeleting ? (
                    <div className="w-5 h-5 border-2 border-white/30 border-b-white rounded-full animate-spin" />
                  ) : (
                    'Delete User'
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setDeleteConfirmId(null)}
                  disabled={isDeleting}
                  className="w-full py-3.5 rounded-2xl text-sm font-bold bg-zinc-100 text-zinc-700 hover:bg-zinc-200 transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
