import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Download, FileSpreadsheet, Printer } from 'lucide-react';
import { TitleBar } from '../../components/layout/TitleBar';
import { WORK_ORDER_CUSTOMERS } from '../../shared/constants/workOrderCustomers';
import { filterPalletHistory, inventoryCustomer, type InventoryEvent } from '../../shared/palletInventory';
import { useAuth } from '../context/AuthContext';
import { exportInventoryWorkbook, printInventoryReport, type InventoryReportSheet } from '../data/inventoryExports';
import { API_BASE } from '../services/config';
import './PalletTracker.css';
import './PalletInventoryHistory.css';

const PalletScanHistory: React.FC<{ operation: 'RECEIVE' | 'SHIP' }> = ({ operation }) => {
  const navigate = useNavigate();
  const { logout } = useAuth();
  const [events, setEvents] = useState<InventoryEvent[]>([]);
  const [customers, setCustomers] = useState<string[]>([]);
  const [customer, setCustomer] = useState('');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshToken, setRefreshToken] = useState(0);
  const title = operation === 'RECEIVE' ? 'Receiving History' : 'Shipping History';

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const response = await fetch(`${API_BASE}/api/production/pallet-tracker/location-history`);
        const data = await response.json();
        if (!response.ok) throw new Error(data?.error || 'Could not load pallet history');
        if (!Array.isArray(data.events) || !Array.isArray(data.customers)) throw new Error('The server returned invalid pallet history');
        if (cancelled) return;
        setEvents(data.events);
        setCustomers(data.customers);
        setError('');
      } catch (error) {
        if (!cancelled) setError(error instanceof Error ? error.message : 'Could not load pallet history');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    const interval = window.setInterval(() => void load(), 10000);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, [refreshToken]);

  const visibleEvents = filterPalletHistory(events, operation === 'RECEIVE' ? 'RECEIVED' : 'SHIPPED', customer, search);
  const customerOptions = Array.from(new Set([...WORK_ORDER_CUSTOMERS, ...customers])).sort((first, second) => first.localeCompare(second));
  const reportSheets: InventoryReportSheet[] = [{ name: title, rows: visibleEvents.map(event => ({
    Time: event.scannedAt, 'Pallet Barcode': event.palletTag || '', Customer: inventoryCustomer(event.customer),
    Cases: event.cases ?? 'Cases not recorded',
    ...(operation === 'RECEIVE'
      ? { Cooler: event.toLocation || '' }
      : { 'Remaining Cases': event.remainingCases ?? 'Cases not recorded', From: event.fromLocation || '', 'Sales Order / Pick Ticket': event.referenceNumber || '' }),
    'Scanned By': event.scannedBy,
  })) }];

  return (
    <div className="pallet-tracker-page pallet-history-page">
      <TitleBar showLegend={false} />
      <main className="pallet-tracker-container pallet-history-container">
        <header className="pallet-tracker-header">
          <div><p className="wms-eyebrow">Inventory Control</p><h1>{title}</h1><p>Review {operation === 'RECEIVE' ? 'receiving' : 'shipping'} scans by customer.</p></div>
          <div className="pallet-tracker-header-actions">
            <button className="summary-btn" onClick={() => navigate('/pallet-tracker')}>Pallet Scanning</button>
            <button className="nav-btn" onClick={() => navigate(operation === 'RECEIVE' ? '/pallet-receiving' : '/pallet-shipping')}>{operation === 'RECEIVE' ? 'Receiving' : 'Shipping'}</button>
            <button className="nav-btn" onClick={() => navigate(operation === 'RECEIVE' ? '/pallet-shipping-history' : '/pallet-receiving-history')}>{operation === 'RECEIVE' ? 'Shipping History' : 'Receiving History'}</button>
            <button className="nav-btn" onClick={() => navigate('/inventory-pallet-history')}>Inventory Tracking</button>
            <button className="nav-btn" disabled={loading} onClick={() => setRefreshToken(token => token + 1)}>Refresh</button>
            <button className="nav-btn" onClick={() => exportInventoryWorkbook(`pallet-${operation.toLowerCase()}-history-${new Date().toISOString().slice(0, 10)}.xlsx`, reportSheets)}><FileSpreadsheet size={16} /><Download size={15} />Export History</button>
            <button className="nav-btn" onClick={() => printInventoryReport(`${title} - ${customer || 'All customers'}`, reportSheets)}><Printer size={16} />Print History</button>
            <button className="nav-btn" onClick={() => navigate('/home')}>Home</button>
            <button className="logout-btn" onClick={logout}>Logout</button>
          </div>
        </header>
        <div className="pallet-tracking-filters">
          <label className="field-group">History customer
            <select value={customer} onChange={event => setCustomer(event.target.value)}>
              <option value="">All customers</option>
              {customerOptions.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <label className="field-group">Search history
            <input value={search} onChange={event => setSearch(event.target.value)} placeholder="Pallet barcode, cooler, employee, or shipment reference" />
          </label>
        </div>
        {error && <div className="pallet-history-error" role="alert"><div><strong>History unavailable</strong><span>{error}</span></div><button onClick={() => setRefreshToken(token => token + 1)}>Retry</button></div>}
        {loading && <div className="pallet-history-loading" role="status">Loading history...</div>}
        <section className="pallet-history-section">
          <div className="pallet-section-heading"><div><h2>{title}</h2><span>{visibleEvents.length} records, including older scans</span></div></div>
          <div className="pallet-table-wrap pallet-history-table-wrap pallet-history-table-wrap--transactions">
            <table className="pallet-inventory-table">
              <thead><tr><th>Time</th><th>Pallet Barcode</th><th>Customer</th><th>{operation === 'RECEIVE' ? 'Cases Received' : 'Cases Shipped'}</th>
                {operation === 'RECEIVE' ? <th>Cooler</th> : <><th>Remaining Cases</th><th>From</th><th>Sales Order / Pick Ticket</th></>}
                <th>Scanned By</th></tr></thead>
              <tbody>{visibleEvents.map(event => <tr key={event.id}>
                <td>{new Date(event.scannedAt).toLocaleString()}</td><td className="pallet-tag-cell">{event.palletTag || '--'}</td>
                <td>{inventoryCustomer(event.customer)}</td><td>{event.cases ?? 'Cases not recorded'}</td>
                {operation === 'RECEIVE' ? <td>{event.toLocation || '--'}</td>
                  : <><td>{event.remainingCases ?? 'Cases not recorded'}</td><td>{event.fromLocation || '--'}</td><td>{event.referenceNumber || '--'}</td></>}
                <td>{event.scannedBy}</td>
              </tr>)}
                {!visibleEvents.length && <tr><td colSpan={operation === 'RECEIVE' ? 6 : 8} className="pallet-empty-cell">{loading ? 'Loading history...' : error ? 'History could not be loaded. Use Retry above.' : 'No history matches this customer and search.'}</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      </main>
    </div>
  );
};

export default PalletScanHistory;
