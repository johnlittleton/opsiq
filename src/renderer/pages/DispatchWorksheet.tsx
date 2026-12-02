import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import { useAuth } from '../context/AuthContext';
import { API_BASE } from '../services/config';
import { buildDispatchDailySchedulePrintHtml } from '../data/containerForecastPrint';
import {
  DISPATCH_SORT_FIELDS, formatDispatchDate, getDispatchDailyBreakout, getDispatchDailySchedule,
  isDispatchSortKey, sortDispatchSchedule,
  type DispatchForecastRecord, type DispatchSortKey, type DispatchSortDirection,
} from '../data/dispatchHeadsUp';
import { carrierTypeLabel } from '../../shared/containerForecast';
import './DispatchDashboard.css';

const WORKSHEET_VIEWS = {
  deliveries: 'Deliveries',
  loadsDue: 'Loads due',
  emptiesDue: 'Empties due',
  loadsOverdue: 'Overdue loads',
  emptiesOverdue: 'Overdue empties',
} as const;
type WorksheetView = keyof typeof WORKSHEET_VIEWS;
const isWorksheetView = (value: string): value is WorksheetView => Object.prototype.hasOwnProperty.call(WORKSHEET_VIEWS, value);

export default function DispatchWorksheet() {
  const navigate = useNavigate();
  const { sessionToken } = useAuth();
  const [records, setRecords] = useState<DispatchForecastRecord[]>([]);
  const [locationFilter, setLocationFilter] = useState('');
  const [scheduleDate, setScheduleDate] = useState(() => format(new Date(), 'yyyy-MM-dd'));
  const [sortKey, setSortKey] = useState<DispatchSortKey>('deliveryEta');
  const [sortDirection, setSortDirection] = useState<DispatchSortDirection>('asc');
  const [worksheetView, setWorksheetView] = useState<WorksheetView>('deliveries');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const headers = useMemo(() => ({
    Authorization: `Bearer ${sessionToken || localStorage.getItem('opsiq-session-token') || ''}`,
  }), [sessionToken]);

  const loadRecords = useCallback(async (background = false) => {
    if (background) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const response = await fetch(`${API_BASE}/api/dispatch/container-forecasts`, { headers });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.error || 'Unable to load dispatch forecasts.');
      if (!Array.isArray(payload)) throw new Error('Invalid dispatch forecast response.');
      setRecords(payload);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Unable to load dispatch forecasts.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [headers]);

  useEffect(() => {
    void loadRecords();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadRecords(true);
    }, 60000);
    return () => window.clearInterval(timer);
  }, [loadRecords]);

  const visibleRecords = useMemo(() => records.filter((record) => !locationFilter || record.dropOffLocation === locationFilter), [records, locationFilter]);
  const locationOptions = useMemo(() => Array.from(new Set(records.map((record) => record.dropOffLocation).filter(Boolean))).sort((a, b) => a.localeCompare(b)), [records]);
  const dailySchedule = useMemo(() => getDispatchDailySchedule(visibleRecords, scheduleDate), [visibleRecords, scheduleDate]);
  const dailyBreakout = useMemo(() => getDispatchDailyBreakout(visibleRecords, scheduleDate), [visibleRecords, scheduleDate]);
  const worksheetRows = useMemo(() => sortDispatchSchedule(
    worksheetView === 'deliveries' ? dailySchedule : dailyBreakout[worksheetView], sortKey, sortDirection,
  ), [dailySchedule, dailyBreakout, worksheetView, sortKey, sortDirection]);

  const printDailySchedule = async () => {
    if (!worksheetRows.length) return;
    const dateLabel = scheduleDate === format(new Date(), 'yyyy-MM-dd') ? `Today, ${format(new Date(), 'MMMM d, yyyy')}` : format(new Date(`${scheduleDate}T12:00:00`), 'MMMM d, yyyy');
    const printHtml = buildDispatchDailySchedulePrintHtml(worksheetRows, dateLabel, {
      viewLabel: WORKSHEET_VIEWS[worksheetView],
      sortLabel: `${DISPATCH_SORT_FIELDS[sortKey]} (${sortDirection === 'asc' ? 'ascending' : 'descending'})`,
      loadsDue: dailyBreakout.loadsDue.length, emptiesDue: dailyBreakout.emptiesDue.length,
      loadsOverdue: dailyBreakout.loadsOverdue.length, emptiesOverdue: dailyBreakout.emptiesOverdue.length,
      deliveryCount: dailySchedule.length,
    });
    if (window.electron?.printHTML) {
      const result = await window.electron.printHTML(printHtml);
      if (!result.success) setError(result.error || 'Unable to print the container schedule.');
      return;
    }
    const printWindow = window.open('', '_blank', 'width=1200,height=800');
    if (!printWindow) {
      setError('Allow pop-ups to print the container schedule.');
      return;
    }
    printWindow.document.open();
    printWindow.document.write(printHtml);
    printWindow.document.close();
    printWindow.focus();
    window.setTimeout(() => printWindow.print(), 250);
  };

  return (
    <main className="dispatch-dashboard">
      <header className="dispatch-dashboard__header">
        <div>
          <p>DISPATCH / OPERATIONS</p>
          <h1>Daily Dispatch Worksheet</h1>
          <span>Daily deliveries, loads due, and empty returns</span>
        </div>
        <div className="dispatch-dashboard__actions">
          <label>Drop-off location
            <select value={locationFilter} onChange={(event) => setLocationFilter(event.target.value)}>
              <option value="">All locations</option>{locationOptions.map((location) => <option key={location} value={location}>{location}</option>)}
            </select>
          </label>
          <button type="button" className="dispatch-dashboard__secondary" onClick={() => navigate('/dispatch-dashboard')}>Heads-Up</button>
          <button type="button" className="dispatch-dashboard__secondary" onClick={() => void loadRecords(true)} disabled={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh'}</button>
          <button type="button" className="dispatch-dashboard__primary" onClick={() => navigate('/container-forecast')}>Open Forecast</button>
        </div>
      </header>

      {error && <div className="dispatch-dashboard__error" role="alert">{error}</div>}

      <section className="dispatch-dashboard__daily-schedule" aria-label="Daily container schedule">
        <div className="dispatch-dashboard__section-heading">
          <div><p>DAILY DISPATCH WORKSHEET</p><h2>{scheduleDate === format(new Date(), 'yyyy-MM-dd') ? "Today's Container Schedule" : 'Container Schedule'}</h2></div>
          <div className="dispatch-dashboard__schedule-controls">
            <label>Schedule date<input type="date" value={scheduleDate} onChange={(event) => { if (event.target.value) setScheduleDate(event.target.value); }} /></label>
            <label>Worksheet view<select value={worksheetView} onChange={event => {
              if (isWorksheetView(event.target.value)) setWorksheetView(event.target.value);
            }}>{Object.entries(WORKSHEET_VIEWS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>Sort by<select value={sortKey} onChange={event => {
              if (isDispatchSortKey(event.target.value)) setSortKey(event.target.value);
            }}>{Object.entries(DISPATCH_SORT_FIELDS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>Sort direction<select value={sortDirection} onChange={event => {
              if (event.target.value === 'asc' || event.target.value === 'desc') setSortDirection(event.target.value);
            }}><option value="asc">Ascending</option><option value="desc">Descending</option></select></label>
            <span>Qty: {worksheetRows.length} containers</span>
            <button type="button" className="dispatch-dashboard__secondary" disabled={loading || !worksheetRows.length} onClick={() => void printDailySchedule()}>Print Schedule</button>
          </div>
        </div>
        <div className="dispatch-dashboard__daily-breakout" aria-label="Daily loads and empties due">
          <p>Delivery total: <strong>{loading ? '—' : dailySchedule.length}</strong> containers. Due uses the selected day's last free dates; overdue is before that date. Done records are excluded from due totals.</p>
          <div>{(['loadsDue', 'emptiesDue', 'loadsOverdue', 'emptiesOverdue'] as const).map(view => (
            <button key={view} type="button" aria-pressed={worksheetView === view} onClick={() => setWorksheetView(view)}>
              {WORKSHEET_VIEWS[view]}: <strong>{loading ? '—' : dailyBreakout[view].length}</strong>
            </button>
          ))}</div>
        </div>
        {loading ? <p className="dispatch-dashboard__empty" role="status">Loading container schedule...</p> : error ? (
          <p className="dispatch-dashboard__empty" role="alert">Container forecasts are unavailable.</p>
        ) : worksheetRows.length === 0 ? <p className="dispatch-dashboard__empty">No containers match {WORKSHEET_VIEWS[worksheetView].toLowerCase()} for this date.</p> : (
          <div className="dispatch-dashboard__daily-table-wrap">
            <table className="dispatch-dashboard__daily-table">
              <thead><tr><th>Delivery ETA</th><th>Container</th><th>Qty</th><th>Vessel / SSL</th><th>Customer / Commodity</th><th>Drop-off</th><th>Carrier Type / Name / Driver</th><th>Pickup / Port Appt</th><th>Full Pickup LFD</th><th>Empty Return LFD</th><th>Release</th><th>Dispatch</th></tr></thead>
              <tbody>{worksheetRows.map((record) => (
                <tr key={record.id}>
                  <td>{formatDispatchDate(record.deliveryEta)}</td>
                  <td className="dispatch-dashboard__daily-container">{record.containerNumber}</td>
                  <td>1</td>
                  <td>{record.vessel}<small>{record.steamshipLine || 'SSL not set'}</small></td>
                  <td>{record.customer || '—'}<small>{record.commodity || 'Commodity not set'}</small></td>
                  <td>{record.dropOffLocation || '—'}</td>
                  <td>{carrierTypeLabel(record.carrierType)}<small>{record.carrier || 'Carrier name not set'}</small><small>{record.driverLoad || 'Driver not assigned'}</small></td>
                  <td>{record.pickupNumber || '—'}<small>{record.portAppointmentNumber || 'Port appointment not set'}</small></td>
                  <td>{formatDispatchDate(record.fullPickupLastFreeDay)}</td>
                  <td>{formatDispatchDate(record.emptyLastFreeDay || record.emptyReturnDate)}</td>
                  <td><span className={`dispatch-dashboard__release is-${record.releaseStatus.toLowerCase().replace(/\s+/g, '-')}`}>{record.releaseStatus}</span></td>
                  <td><span className={`dispatch-dashboard__dispatch-status is-${String(record.dispatchStatus || 'Pending').toLowerCase()}`}>{record.dispatchStatus || 'Pending'}</span></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
