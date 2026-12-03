import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { API_BASE } from '../services/config';
import { TitleBar } from '../../components/layout/TitleBar';
import { useAuth } from '../context/AuthContext';
import { WORK_ORDER_CUSTOMERS } from '../../shared/constants/workOrderCustomers';
import { inventoryCustomer, isPalletCases, palletCooler, requirePalletCases, MAX_PALLET_CASES,
  type InventoryPallet, type PalletInventoryHistory, type PalletShipment, type TrackerLocation } from '../../shared/palletInventory';
import './PalletTracker.css';

const errorText = (error: unknown) => error instanceof Error ? error.message : 'Could not complete the inventory operation';

function playScanFeedbackTone(kind: 'success' | 'error') {
  try {
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = kind === 'success' ? 880 : 220;
    gain.gain.setValueAtTime(0.08, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.12);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.13);
    oscillator.onended = () => { void context.close().catch(error => console.warn('Scan audio could not close:', error)); };
  } catch (error) {
    console.warn('Scan audio is unavailable:', error);
  }
}

interface PalletTrackerProps {
  operation: 'RECEIVE' | 'SHIP';
}

const PalletTracker: React.FC<PalletTrackerProps> = ({ operation }) => {
  const navigate = useNavigate();
  const { executiveName, logout } = useAuth();
  const scanInputRef = useRef<HTMLInputElement>(null);
  const casesInputRef = useRef<HTMLInputElement>(null);
  const inFlightRef = useRef(false);
  const attemptedScanRef = useRef('');
  const [inventory, setInventory] = useState<PalletInventoryHistory>({ locations: [], pallets: [], recentEvents: [], events: [], customers: [] });
  const [customer, setCustomer] = useState('');
  const [cooler, setCooler] = useState('');
  const [scanValue, setScanValue] = useState('');
  const [casesValue, setCasesValue] = useState('');
  const [casesCommitted, setCasesCommitted] = useState(false);
  const [startingCasesValue, setStartingCasesValue] = useState('');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [selectedPallet, setSelectedPallet] = useState<InventoryPallet | null>(null);
  const [newCooler, setNewCooler] = useState('');
  const [autoSubmitEnabled, setAutoSubmitEnabled] = useState(true);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState(operation === 'RECEIVE'
    ? 'Select a customer, cooler, and case quantity, then scan a pallet.'
    : 'Scan a pallet to see its customer and available cases.');
  const [error, setError] = useState('');

  const loadInventory = useCallback(async () => {
    const response = await fetch(`${API_BASE}/api/production/pallet-tracker/location-history`);
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error || 'Could not load inventory');
    if (!Array.isArray(data.locations) || !Array.isArray(data.pallets) || !Array.isArray(data.recentEvents)
      || !Array.isArray(data.events) || !Array.isArray(data.customers)) {
      throw new Error('The server returned an invalid inventory response');
    }
    const result: PalletInventoryHistory = data;
    setInventory(result);
    return result;
  }, []);

  useEffect(() => {
    const refresh = () => { void loadInventory().catch(error => setError(errorText(error))); };
    refresh();
    const interval = window.setInterval(refresh, 10000);
    return () => window.clearInterval(interval);
  }, [loadInventory]);

  useEffect(() => {
    if (loading) return;
    if (selectedPallet) casesInputRef.current?.focus();
    else scanInputRef.current?.focus();
  }, [selectedPallet, loading, operation]);

  const postAction = useCallback(async <T,>(path: string, body: Record<string, unknown>): Promise<T> => {
    const response = await fetch(`${API_BASE}/api/production/pallet-tracker/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, scannedBy: executiveName || 'Unknown' }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error || 'Could not save inventory scan');
    return data;
  }, [executiveName]);

  const refreshAfterSave = useCallback(async () => {
    try { await loadInventory(); }
    catch (error) { setError(`Scan saved, but inventory could not refresh: ${errorText(error)}`); }
  }, [loadInventory]);

  const submitBarcode = useCallback(async (rawValue: string) => {
    const palletTag = rawValue.trim();
    if (!palletTag || inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    setError('');
    try {
      if (operation === 'RECEIVE') {
        if (!customer) throw new Error('Select a customer before receiving');
        if (!cooler) throw new Error('Select a cooler before receiving');
        const cases = requirePalletCases(Number(casesValue));
        attemptedScanRef.current = palletTag;
        const pallet = await postAction<InventoryPallet>('receive', { palletTag, customer, coolerPlacard: cooler, cases });
        setInventory(current => ({ ...current, pallets: [...current.pallets.filter(item => item.palletTag !== palletTag), pallet] }));
        setStatus(`Received ${palletTag}: ${cases} cases for ${customer} in Cooler ${cooler}.`);
        setScanValue('');
        setCasesValue('');
        setCasesCommitted(false);
        if (soundEnabled) playScanFeedbackTone('success');
        await refreshAfterSave();
      } else {
        attemptedScanRef.current = palletTag;
        setSelectedPallet(null);
        const current = await loadInventory();
        const pallet = current.pallets.find(item => item.palletTag === palletTag);
        if (!pallet) throw new Error(`Pallet ${palletTag} is not in inventory`);
        setSelectedPallet(pallet);
        setCasesValue('');
        setStartingCasesValue('');
        setScanValue('');
        setStatus(`Pallet ${palletTag} selected. Enter cases to ship and confirm the shipment.`);
      }
    } catch (error) {
      setError(errorText(error));
      setStatus('Scan was not recorded.');
      if (soundEnabled) playScanFeedbackTone('error');
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [operation, customer, cooler, casesValue, postAction, soundEnabled, refreshAfterSave, loadInventory]);

  useEffect(() => {
    const candidate = scanValue.trim();
    if (loading || !candidate || attemptedScanRef.current === candidate) return;
    if (operation === 'SHIP' && !autoSubmitEnabled) return;
    if (operation === 'RECEIVE' && (!customer || !cooler || !casesCommitted || !isPalletCases(Number(casesValue)))) return;
    const timer = window.setTimeout(() => { void submitBarcode(candidate); }, 250);
    return () => window.clearTimeout(timer);
  }, [scanValue, autoSubmitEnabled, loading, operation, customer, cooler, casesValue, casesCommitted, submitBarcode]);

  const commitReceivingCases = () => {
    try {
      requirePalletCases(Number(casesValue));
      setCasesCommitted(true);
      setError('');
      return true;
    } catch (error) {
      setCasesCommitted(false);
      setError(errorText(error));
      return false;
    }
  };

  const shipCases = async () => {
    if (!selectedPallet || inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    setError('');
    try {
      const cases = requirePalletCases(Number(casesValue), 'Cases to ship');
      const startingCases = selectedPallet.cases == null
        ? requirePalletCases(Number(startingCasesValue), 'Current pallet cases') : undefined;
      const available = requirePalletCases(selectedPallet.cases ?? startingCases, 'Current pallet cases');
      if (cases > available) throw new Error(`Only ${available} cases are available on this pallet`);
      if (!referenceNumber.trim()) throw new Error('Enter a sales order or pick ticket before shipping');
      const result = await postAction<PalletShipment>('ship', {
        palletTag: selectedPallet.palletTag, cases, startingCases, referenceNumber: referenceNumber.trim(),
      });
      setInventory(current => ({
        ...current,
        pallets: result.remainingCases === 0
          ? current.pallets.filter(pallet => pallet.palletTag !== result.palletTag)
          : current.pallets.map(pallet => pallet.palletTag === result.palletTag ? { ...pallet, cases: result.remainingCases } : pallet),
      }));
      setStatus(`Shipped ${result.cases} cases from ${result.palletTag}. ${result.remainingCases} cases remain${result.remainingCases === 0 ? '; pallet removed from on-hand inventory' : ''}.`);
      setSelectedPallet(null);
      setCasesValue('');
      setCasesCommitted(false);
      setStartingCasesValue('');
      setScanValue('');
      if (soundEnabled) playScanFeedbackTone('success');
      await refreshAfterSave();
    } catch (error) {
      setError(errorText(error));
      setStatus('Shipment was not recorded.');
      if (soundEnabled) playScanFeedbackTone('error');
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  };

  const addCooler = async (event: React.FormEvent) => {
    event.preventDefault();
    if (inFlightRef.current || !newCooler.trim()) return;
    inFlightRef.current = true;
    setLoading(true);
    setError('');
    try {
      const location = await postAction<TrackerLocation>('locations', { locationType: 'COOLER', placardCode: newCooler.trim() });
      setInventory(current => ({ ...current, locations: [...current.locations.filter(item => item.placardCode !== location.placardCode), location] }));
      setCooler(location.placardCode);
      setNewCooler('');
      setStatus(`Cooler ${location.placardCode} is ready for receiving.`);
      await refreshAfterSave();
    } catch (error) { setError(errorText(error)); }
    finally { inFlightRef.current = false; setLoading(false); }
  };

  const coolers = inventory.locations.filter(location => location.locationType === 'COOLER' && Boolean(location.isActive));
  const customers = Array.from(new Set([...WORK_ORDER_CUSTOMERS, ...inventory.customers,
    ...inventory.pallets.map(pallet => pallet.customer?.trim()).filter((value): value is string => Boolean(value))]));
  const availableCases = selectedPallet?.cases ?? (startingCasesValue.trim() ? Number(startingCasesValue) : null);
  const casesToShip = Number(casesValue);
  const remainingPreview = availableCases != null && Number.isInteger(availableCases) && Number.isInteger(casesToShip)
    && casesToShip > 0 && casesToShip <= availableCases ? availableCases - casesToShip : null;

  return (
    <div className="pallet-tracker-page pallet-simple-page">
      <TitleBar showLegend={false} />
      <main className="pallet-tracker-container pallet-simple-container">
        <header className="pallet-tracker-header">
          <div>
            <p className="wms-eyebrow">Inventory Control</p>
            <h1>{operation === 'RECEIVE' ? 'Pallet Receiving' : 'Pallet Shipping'}</h1>
            <p>{operation === 'RECEIVE' ? 'Receive customer pallets directly into a cooler.' : 'Ship whole or partial pallets by case quantity.'}</p>
          </div>
          <div className="pallet-tracker-header-actions">
            <button className="summary-btn" disabled={loading} onClick={() => navigate('/pallet-tracker')}>Pallet Scanning</button>
            <button className="nav-btn" disabled={loading} onClick={() => navigate(operation === 'RECEIVE' ? '/pallet-receiving-history' : '/pallet-shipping-history')}>
              {operation === 'RECEIVE' ? 'Receiving History' : 'Shipping History'}
            </button>
            <button className="nav-btn" disabled={loading} onClick={() => navigate(operation === 'RECEIVE' ? '/pallet-shipping' : '/pallet-receiving')}>
              {operation === 'RECEIVE' ? 'Shipping' : 'Receiving'}
            </button>
            <button className="nav-btn" disabled={loading} onClick={() => navigate('/inventory-pallet-history')}>Inventory Tracking</button>
            <button className="nav-btn" disabled={loading} onClick={() => navigate('/home')}>Home</button>
            <button className="logout-btn" disabled={loading} onClick={logout}>Logout</button>
          </div>
        </header>
        <section className="scanner-box location-scanner-box">
          {operation === 'RECEIVE' && (
            <div className="pallet-scan-fields">
              <label className="field-group">Customer
                <select value={customer} onChange={event => setCustomer(event.target.value)} disabled={loading}>
                  <option value="">Select customer...</option>
                  {customers.map(name => <option key={name} value={name}>{name}</option>)}
                </select>
              </label>
              <label className="field-group">Cooler
                <select value={cooler} onChange={event => setCooler(event.target.value)} disabled={loading}>
                  <option value="">Select cooler...</option>
                  {coolers.map(location => <option key={location.placardCode} value={location.placardCode}>Cooler {location.placardCode}</option>)}
                </select>
              </label>
              <label className="field-group">Cases on this pallet
                <input ref={casesInputRef} type="number" min="1" max={MAX_PALLET_CASES} step="1" value={casesValue}
                  onChange={event => { setCasesCommitted(false); setCasesValue(event.target.value); }}
                  onBlur={() => { if (casesValue.trim()) commitReceivingCases(); }}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      if (commitReceivingCases()) scanInputRef.current?.focus();
                    }
                  }}
                  disabled={loading} placeholder="Enter cases, then press Enter" />
              </label>
            </div>
          )}
          <label className="field-group" htmlFor="pallet-scan-input">Pallet barcode
            <input id="pallet-scan-input" ref={scanInputRef} value={scanValue} autoComplete="off"
              onChange={event => { attemptedScanRef.current = ''; setScanValue(event.target.value); }}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (operation === 'RECEIVE' && customer && cooler && scanValue.trim() && !casesValue.trim()) {
                    setStatus(`Pallet ${scanValue.trim()} scanned. Enter its cases and press Enter to receive automatically.`);
                    casesInputRef.current?.focus();
                  } else {
                    void submitBarcode(scanValue);
                  }
                }
              }}
              placeholder="Scan or enter pallet barcode" disabled={loading} />
          </label>
          <div className="scanner-preferences">
            {operation === 'SHIP' && <label className="auto-submit-row"><input type="checkbox" checked={autoSubmitEnabled} onChange={event => setAutoSubmitEnabled(event.target.checked)} />Auto-submit barcode scans</label>}
            <label className="auto-submit-row"><input type="checkbox" checked={soundEnabled} onChange={event => setSoundEnabled(event.target.checked)} />Scan feedback sound</label>
          </div>
          {operation === 'RECEIVE' && <p className="field-hint">Receiving saves automatically. Enter each pallet's cases and press Enter, then scan its barcode. You can also scan first and enter its cases afterward.</p>}
          <div className="scanner-actions">
            <button className="scan-submit-btn" disabled={loading || !scanValue.trim()} onClick={() => void submitBarcode(scanValue)}>
              {loading ? 'Working...' : operation === 'RECEIVE' ? 'Receive pallet' : 'Select pallet'}
            </button>
          </div>
          {operation === 'SHIP' && selectedPallet && (
            <div className="pallet-shipment-panel">
              <h2>Pallet {selectedPallet.palletTag}</h2>
              <p><strong>Customer:</strong> {inventoryCustomer(selectedPallet.customer)}</p>
              <p><strong>Location:</strong> {palletCooler(selectedPallet)}</p>
              <p><strong>Available cases:</strong> {selectedPallet.cases ?? 'Cases not recorded'}</p>
              {selectedPallet.cases == null && (
                <label className="field-group">Current cases on this older pallet
                  <input type="number" min="1" max={MAX_PALLET_CASES} step="1" value={startingCasesValue} onChange={event => setStartingCasesValue(event.target.value)} disabled={loading} />
                  <span className="field-hint">Count the cases first. This count is saved in history with the shipment.</span>
                </label>
              )}
              <div className="pallet-scan-fields">
                <label className="field-group">Cases to ship
                  <input ref={casesInputRef} type="number" min="1" max={availableCases ?? MAX_PALLET_CASES} step="1"
                    value={casesValue} onChange={event => setCasesValue(event.target.value)} disabled={loading} />
                </label>
                <label className="field-group">Sales order or pick ticket
                  <input value={referenceNumber} onChange={event => setReferenceNumber(event.target.value)} disabled={loading} placeholder="Required shipment reference" />
                </label>
              </div>
              {remainingPreview != null && <p className="pallet-remaining-preview">{remainingPreview} cases will remain on this pallet.</p>}
              <div className="scanner-actions">
                <button className="scan-submit-btn" disabled={loading || !casesValue.trim() || !referenceNumber.trim()} onClick={() => void shipCases()}>Confirm shipment</button>
                <button className="nav-btn" disabled={loading} onClick={() => { setSelectedPallet(null); setCasesValue(''); setStartingCasesValue(''); }}>Clear pallet</button>
              </div>
            </div>
          )}
          <p className="status-message" role="status" aria-live="polite">{status}</p>
          {error && <div className="error-message" role="alert">{error}<button className="nav-btn" disabled={loading} onClick={() => { void loadInventory().then(() => setError('')).catch(error => setError(errorText(error))); }}>Refresh inventory</button></div>}
        </section>
        {operation === 'RECEIVE' && (
          <details className="pallet-cooler-setup">
            <summary>Add a cooler</summary>
            <p>Register a cooler barcode or number. Lanes and positions are not required.</p>
            <form onSubmit={event => void addCooler(event)} className="pallet-cooler-form">
              <label className="field-group">New cooler barcode or number<input value={newCooler} onChange={event => setNewCooler(event.target.value)} disabled={loading} /></label>
              <button className="nav-btn" disabled={loading || !newCooler.trim()}>Add cooler</button>
            </form>
          </details>
        )}
      </main>
    </div>
  );
};

export default PalletTracker;
