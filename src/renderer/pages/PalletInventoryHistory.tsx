import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { API_BASE } from '../services/config';
import { TitleBar } from '../../components/layout/TitleBar';
import { useAuth } from '../context/AuthContext';
import { WORK_ORDER_CUSTOMERS } from '../../shared/constants/workOrderCustomers';
import { Download, FileSpreadsheet, Printer } from 'lucide-react';
import { exportInventoryWorkbook, printInventoryReport, type InventoryReportSheet } from '../data/inventoryExports';
import { inventoryCustomer, palletCooler, type InventoryPallet } from '../../shared/palletInventory';
import './PalletTracker.css';
import './PalletInventoryHistory.css';

const displayCases = (cases: number | null) => cases ?? 'Cases not recorded';

const PalletInventoryHistory: React.FC = () => {
  const navigate = useNavigate();
  const { logout } = useAuth();
  const [customer, setCustomer] = useState('');
  const [customers, setCustomers] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [pallets, setPallets] = useState<InventoryPallet[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshToken, setRefreshToken] = useState(0);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const hasLoadedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const loadHistory = async () => {
      if (!hasLoadedRef.current) setLoading(true);
      try {
        const params = new URLSearchParams();
        if (search.trim()) params.set('search', search.trim());
        if (customer) params.set('customer', customer);
        const response = await fetch(`${API_BASE}/api/production/pallet-tracker/location-history?${params.toString()}`);
        const data = await response.json();
        if (!response.ok) throw new Error(data?.error || 'Could not load inventory tracking');
        if (!Array.isArray(data.pallets) || !Array.isArray(data.customers)) {
          throw new Error('The server returned an invalid inventory tracking response');
        }
        if (cancelled) return;
        setPallets(data.pallets);
        setCustomers(data.customers);
        setUpdatedAt(new Date());
        hasLoadedRef.current = true;
        setError('');
      } catch (error) {
        if (!cancelled) setError(error instanceof Error ? error.message : 'Could not load inventory tracking');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void loadHistory();
    const interval = window.setInterval(() => void loadHistory(), 10000);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, [customer, search, refreshToken]);

  const query = search.trim().toLowerCase();
  const visiblePallets = pallets.filter(pallet => (!customer || inventoryCustomer(pallet.customer) === customer)
    && (!query || [pallet.palletTag, inventoryCustomer(pallet.customer), palletCooler(pallet)].some(value => value.toLowerCase().includes(query))));
  const knownCases = visiblePallets.reduce((total, pallet) => total + (pallet.cases ?? 0), 0);
  const unknownPallets = visiblePallets.filter(pallet => pallet.cases == null).length;
  const customerOptions = Array.from(new Set([...WORK_ORDER_CUSTOMERS, ...customers])).sort((first, second) => first.localeCompare(second));
  const inventoryReportSheets: InventoryReportSheet[] = [
    { name: 'Current Inventory', rows: visiblePallets.map(pallet => ({
      'Pallet Barcode': pallet.palletTag, Customer: inventoryCustomer(pallet.customer), Cooler: palletCooler(pallet),
      'Cases On Hand': displayCases(pallet.cases), Received: pallet.receivedAt, 'Last Updated': pallet.updatedAt,
    })) },
  ];

  return (
    <div className="pallet-tracker-page pallet-history-page">
      <TitleBar showLegend={false} />
      <main className="pallet-tracker-container pallet-history-container">
        <header className="pallet-tracker-header">
          <div><p className="pallet-history-eyebrow">Inventory Control</p><h1>Inventory Tracking</h1>
            <p>{updatedAt ? `Updated ${updatedAt.toLocaleTimeString()}` : 'Loading customer inventory'}</p></div>
          <div className="pallet-tracker-header-actions">
            <button className="summary-btn" onClick={() => setRefreshToken(token => token + 1)} disabled={loading}>Refresh</button>
            <button className="nav-btn" onClick={() => exportInventoryWorkbook(`pallet-inventory-${new Date().toISOString().slice(0, 10)}.xlsx`, inventoryReportSheets)}><FileSpreadsheet size={16} /><Download size={15} />Export Excel</button>
            <button className="nav-btn" onClick={() => printInventoryReport(`Inventory Tracking - ${customer || 'All customers'}`, inventoryReportSheets)}><Printer size={16} />Print Report</button>
            <button className="nav-btn" onClick={() => navigate('/pallet-tracker')}>Pallet Scanning</button>
            <button className="nav-btn" onClick={() => navigate('/pallet-receiving')}>Receiving</button>
            <button className="nav-btn" onClick={() => navigate('/pallet-shipping')}>Shipping</button>
            <button className="nav-btn" onClick={() => navigate('/home')}>Home</button>
            <button className="logout-btn" onClick={logout}>Logout</button>
          </div>
        </header>
        <div className="pallet-tracking-filters">
          <label className="field-group">Customer
            <select aria-label="Filter inventory by customer" value={customer} onChange={event => setCustomer(event.target.value)}>
              <option value="">All customers</option>
              {customerOptions.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <label className="field-group">Search within selected customer
            <input value={search} onChange={event => setSearch(event.target.value)} placeholder="Pallet barcode or cooler" />
          </label>
        </div>
        {error && <div className="pallet-history-error" role="alert"><div><strong>Inventory feed unavailable</strong><span>{error}</span></div>
          <button type="button" onClick={() => setRefreshToken(token => token + 1)}>Retry</button></div>}
        {loading && <div className="pallet-history-loading" role="status">Loading current inventory...</div>}
        <div className="pallet-inventory-metrics pallet-tracking-metrics">
          <div><span>Pallets on hand</span><strong>{visiblePallets.length}</strong></div>
          <div><span>{unknownPallets ? 'Known cases on hand' : 'Cases on hand'}</span><strong>{unknownPallets === visiblePallets.length && unknownPallets > 0 ? 'Not recorded' : knownCases}</strong>
            {unknownPallets > 0 && <span>{unknownPallets} pallets have cases not recorded</span>}</div>
        </div>
        <section className="pallet-history-section">
          <div className="pallet-section-heading"><div><h2>Current Inventory</h2><span>{customer || 'All customers'} - {visiblePallets.length} pallets on hand</span></div></div>
          <div className="pallet-table-wrap pallet-history-table-wrap">
            <table className="pallet-inventory-table">
              <thead><tr><th>Pallet Barcode</th><th>Customer</th><th>Cooler</th><th>Cases On Hand</th><th>Received</th><th>Last Updated</th></tr></thead>
              <tbody>{visiblePallets.map(pallet => <tr key={pallet.palletTag}>
                <td className="pallet-tag-cell">{pallet.palletTag}</td><td>{inventoryCustomer(pallet.customer)}</td>
                <td>{palletCooler(pallet)}</td><td>{displayCases(pallet.cases)}</td>
                <td>{new Date(pallet.receivedAt).toLocaleString()}</td><td>{new Date(pallet.updatedAt).toLocaleString()}</td>
              </tr>)}
                {!visiblePallets.length && <tr><td colSpan={6} className="pallet-empty-cell">{loading ? 'Loading inventory...' : error ? 'Inventory could not be loaded. Use Retry above.' : 'No pallets on hand match this customer and search.'}</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      </main>
    </div>
  );
};

export default PalletInventoryHistory;
