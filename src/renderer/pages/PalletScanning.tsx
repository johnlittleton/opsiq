import React from 'react';
import { useNavigate } from 'react-router-dom';
import { TitleBar } from '../../components/layout/TitleBar';
import { useAuth } from '../context/AuthContext';
import './PalletTracker.css';

const PalletScanning: React.FC = () => {
  const navigate = useNavigate();
  const { logout } = useAuth();

  return (
    <div className="pallet-tracker-page pallet-simple-page">
      <TitleBar showLegend={false} />
      <main className="pallet-tracker-container pallet-simple-container">
        <header className="pallet-tracker-header">
          <div>
            <p className="wms-eyebrow">Inventory Control</p>
            <h1>Pallet Scanning</h1>
            <p>Choose Receiving, Shipping, or Inventory Tracking.</p>
          </div>
          <div className="pallet-tracker-header-actions">
            <button className="nav-btn" onClick={() => navigate('/home')}>Home</button>
            <button className="logout-btn" onClick={logout}>Logout</button>
          </div>
        </header>
        <nav className="pallet-scanning-navigation" aria-label="Pallet scanning tools">
          <button type="button" className="summary-btn" onClick={() => navigate('/pallet-receiving')}>
            <strong>Receiving</strong>
            <span>Scan pallets into Coolers 1-8 with customer and case quantities.</span>
          </button>
          <button type="button" className="summary-btn" onClick={() => navigate('/pallet-shipping')}>
            <strong>Shipping</strong>
            <span>Ship whole or partial pallets and record cases shipped.</span>
          </button>
          <button type="button" className="summary-btn" onClick={() => navigate('/inventory-pallet-history')}>
            <strong>Inventory Tracking</strong>
            <span>View each customer's current pallets, remaining cases, and coolers.</span>
          </button>
        </nav>
        <nav className="pallet-tracker-header-actions" aria-label="Pallet history pages">
          <button className="nav-btn" onClick={() => navigate('/pallet-receiving-history')}>Receiving History</button>
          <button className="nav-btn" onClick={() => navigate('/pallet-shipping-history')}>Shipping History</button>
        </nav>
      </main>
    </div>
  );
};

export default PalletScanning;
