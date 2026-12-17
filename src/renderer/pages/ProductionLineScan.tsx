import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { API_BASE } from '../services/config';
import { useKioskEmployees } from '../hooks/useKioskEmployees';
import './ProductionLineScan.css';
import { PRODUCTION_LINES, productionLineName } from '../../shared/productionLines';
import { findLineScanEmployees } from '../data/lineScanEmployee';
import { DEPARTMENT_LABELS, type DepartmentEmployee } from '../data/departmentEmployees';
import { buildLineScanReport, type LineAssignment } from '../data/lineScanReport';
import type { ProductionLineScanHistoryItem } from '../../shared/productionLines';

const LINES = PRODUCTION_LINES;

const localDateString = (date: Date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const lineName = productionLineName;

export default function ProductionLineScan() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { employees, loading: employeesLoading, error: employeesError, reload: reloadEmployees } = useKioskEmployees();
  const requestedDate = searchParams.get('date');
  const [selectedDate, setSelectedDate] = useState(
    requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : localDateString(new Date()),
  );
  const [selectedLineId, setSelectedLineId] = useState(1);
  const [assignments, setAssignments] = useState<LineAssignment[]>([]);
  const [loadedDate, setLoadedDate] = useState('');
  const [badgeCode, setBadgeCode] = useState('');
  const [scanMode, setScanMode] = useState<'in' | 'out'>('in');
  const [matches, setMatches] = useState<DepartmentEmployee[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [pendingMove, setPendingMove] = useState<{ employee: (typeof employees)[number]; fromLineId: number } | null>(null);
  const badgeInputRef = useRef<HTMLInputElement>(null);
  const loadRequestRef = useRef(0);

  const loadLineData = async () => {
    const requestId = ++loadRequestRef.current;
    setLoadedDate('');
    try {
      const response = await fetch(`${API_BASE}/api/production/line-assignments?date=${selectedDate}`);
      if (!response.ok) throw new Error('Unable to load line assignments');
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error('Invalid line assignments response');
      if (requestId !== loadRequestRef.current) return false;
      setAssignments(data);
      setLoadedDate(selectedDate);
      return true;
    } catch (error) {
      console.error('Failed to load production line assignments:', error);
      if (requestId === loadRequestRef.current) setMessage('Could not load line assignments. Reload the roster to retry.');
      return false;
    }
  };

  useEffect(() => {
    void loadLineData();
  }, [selectedDate]);

  const assignEmployee = async (employee: (typeof employees)[number], lineId: number, expectedLineId: number | null, scannedCode: string) => {
    setBusy(true);
    setPendingMove(null);
    try {
      const response = await fetch(`${API_BASE}/api/production/line-assignments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: selectedDate,
          employeeId: employee.employeeId,
          department: employee.department,
          lineId,
          expectedLineId,
          scanCode: scannedCode,
        }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.error || 'Unable to assign employee');

      const refreshed = await loadLineData();
      setBadgeCode('');
      setMessage(refreshed ? `${employee.employeeName} assigned to ${lineName(lineId)}.` : 'Assignment saved, but the line roster could not be refreshed.');
      requestAnimationFrame(() => badgeInputRef.current?.focus());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to assign employee');
      await loadLineData();
    } finally {
      setBusy(false);
    }
  };

  const processEmployee = async (employee: DepartmentEmployee, scannedCode: string) => {
    setMatches([]);
    const currentAssignment = assignments.find((item) => item.employeeId === employee.employeeId && item.department === employee.department);
    if (scanMode === 'out') {
      if (currentAssignment?.lineId !== selectedLineId) {
        setMessage(`${employee.employeeName} is not assigned to ${lineName(selectedLineId)}.`);
        setBadgeCode('');
        requestAnimationFrame(() => badgeInputRef.current?.focus());
        return;
      }
      setBusy(true);
      try {
        const response = await fetch(`${API_BASE}/api/production/line-scan-out`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ date: selectedDate, employeeId: employee.employeeId, department: employee.department, lineId: selectedLineId, scanCode: scannedCode }),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) throw new Error(payload?.error || 'Unable to scan employee out');
        const refreshed = await loadLineData();
        setBadgeCode('');
        setMessage(refreshed ? `${employee.employeeName} scanned out of ${lineName(selectedLineId)}.` : 'Scan out saved, but the line roster could not be refreshed.');
        requestAnimationFrame(() => badgeInputRef.current?.focus());
      } catch (error) {
        setMessage(error instanceof Error ? error.message : 'Unable to scan employee out');
        await loadLineData();
      } finally {
        setBusy(false);
      }
      return;
    }
    if (currentAssignment?.lineId === selectedLineId) {
      setMessage(`${employee.employeeName} is already assigned to ${lineName(selectedLineId)}.`);
      setBadgeCode('');
      requestAnimationFrame(() => badgeInputRef.current?.focus());
      return;
    }
    if (currentAssignment) {
      setPendingMove({ employee, fromLineId: currentAssignment.lineId });
      setMessage('');
      return;
    }

    await assignEmployee(employee, selectedLineId, null, scannedCode);
  };

  const handleScan = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || pendingMove || employeesLoading || employeesError || loadedDate !== selectedDate) return;
    const scannedCode = badgeCode.trim().toUpperCase();
    if (!scannedCode) return;
    const candidates = findLineScanEmployees(employees, scannedCode);
    if (!candidates.length) {
      setMessage(`Badge ${scannedCode} was not found in the active labor kiosk roster.`);
      setBadgeCode('');
      requestAnimationFrame(() => badgeInputRef.current?.focus());
    } else if (candidates.length > 1) {
      setMatches(candidates);
      setMessage('This badge matches multiple employees. Select the correct employee.');
    } else {
      await processEmployee(candidates[0], scannedCode);
    }
  };

  const printLineReport = async () => {
    const date = selectedDate;
    const lineId = selectedLineId;
    const printWindow = window.electron?.printHTML ? null : window.open('', '_blank', 'width=1200,height=800');
    if (!window.electron?.printHTML && !printWindow) {
      setMessage('Allow pop-ups to print the line report.');
      return;
    }
    setPrinting(true);
    setMessage('');
    try {
      const [assignmentsResponse, historyResponse] = await Promise.all([
        fetch(`${API_BASE}/api/production/line-assignments?date=${encodeURIComponent(date)}`),
        fetch(`${API_BASE}/api/production/line-scan-history?date=${encodeURIComponent(date)}&lineId=${lineId}`),
      ]);
      if (!assignmentsResponse.ok || !historyResponse.ok) throw new Error('Could not load line assignments and scan history for printing.');
      const current: LineAssignment[] = await assignmentsResponse.json();
      const history: ProductionLineScanHistoryItem[] = await historyResponse.json();
      if (!Array.isArray(current) || !Array.isArray(history)) throw new Error('The server returned an invalid line report.');
      const html = buildLineScanReport(date, lineId, current, history);
      if (window.electron?.printHTML) {
        const result = await window.electron.printHTML(html);
        if (!result.success) throw new Error(result.error || 'Unable to print the line report.');
      } else if (printWindow) {
        printWindow.document.open();
        printWindow.document.write(html);
        printWindow.document.close();
        printWindow.focus();
        window.setTimeout(() => printWindow.print(), 250);
      }
    } catch (error) {
      printWindow?.close();
      setMessage(error instanceof Error ? error.message : 'Unable to print the line report.');
    } finally {
      setPrinting(false);
    }
  };

  return (
    <main className="production-line-scan-page">
      <header className="line-scan-page-header">
        <div>
          <p className="line-scan-eyebrow">PRODUCTION / STAFFING</p>
          <h1>Line Scan</h1>
          <p className="line-scan-total-headcount" role="status" aria-live="polite">
            <span>Total Headcount Scanned</span>
            <strong>{assignments.length}</strong>
          </p>
        </div>
        <label className="line-scan-date">
          <span>Production date</span>
          <input type="date" value={selectedDate} disabled={busy} onChange={(event) => {
            setSelectedDate(event.target.value);
            setMessage('');
            setPendingMove(null);
            setMatches([]);
          }} />
        </label>
        <button type="button" className="line-scan-history-button" onClick={() => navigate(`/production-line-scan-history?date=${selectedDate}`)}>Scan History</button>
      </header>

      <section className="line-scan-workspace">
        <div className="line-scan-form-panel">
          <div className="line-scan-form-heading">
            <span className="line-scan-step">01</span>
            <div>
              <h2>Scan employees in or out</h2>
              <p>Select a line and scan action, then scan a badge. Times are recorded under the selected production date.</p>
            </div>
          </div>
          <label className="line-scan-field-label" htmlFor="line-scan-page-line">Production line</label>
          <select id="line-scan-page-line" value={selectedLineId} disabled={busy || Boolean(pendingMove) || matches.length > 0} onChange={(event) => {
            setSelectedLineId(Number(event.target.value));
            setMessage('');
          }}>
            {LINES.map((line) => <option key={line.id} value={line.id}>{line.name}</option>)}
          </select>
          <label className="line-scan-field-label" htmlFor="line-scan-mode">Scan action</label>
          <select id="line-scan-mode" value={scanMode} disabled={busy || Boolean(pendingMove) || matches.length > 0} onChange={(event) => {
            setScanMode(event.target.value === 'out' ? 'out' : 'in');
            setMessage('');
            requestAnimationFrame(() => badgeInputRef.current?.focus());
          }}>
            <option value="in">Scan in / assign</option>
            <option value="out">Scan out / end time</option>
          </select>
          <form className="line-scan-page-form" onSubmit={(event) => void handleScan(event)}>
            <label className="line-scan-field-label" htmlFor="line-scan-page-badge">Employee badge</label>
            <div className="line-scan-input-row">
              <input
                id="line-scan-page-badge"
                ref={badgeInputRef}
                autoFocus
                autoComplete="off"
                placeholder="Scan badge or enter ID"
                value={badgeCode}
                disabled={busy || Boolean(pendingMove) || matches.length > 0 || employeesLoading || Boolean(employeesError) || loadedDate !== selectedDate}
                onChange={(event) => setBadgeCode(event.target.value)}
              />
              <button type="submit" disabled={busy || Boolean(pendingMove) || matches.length > 0 || employeesLoading || Boolean(employeesError) || loadedDate !== selectedDate || !badgeCode.trim()}>{busy ? 'Saving...' : scanMode === 'in' ? 'Scan in' : 'Scan out'}</button>
            </div>
          </form>
          {employeesError && <p role="alert">Could not load the active employee roster: {employeesError} <button type="button" onClick={() => void reloadEmployees()}>Retry</button></p>}
          {loadedDate !== selectedDate && <button type="button" onClick={() => void loadLineData()}>Reload line roster</button>}
          {matches.length > 0 && (
            <div className="line-scan-page-confirm" role="group" aria-label="Select employee">
              <p>Select the employee matching this badge:</p>
              <div>
                {matches.map(employee => (
                  <button type="button" key={`${employee.department}-${employee.employeeId}`} onClick={() => void processEmployee(employee, badgeCode.trim().toUpperCase())}>
                    {employee.employeeName} ({DEPARTMENT_LABELS[employee.department]})
                  </button>
                ))}
                <button type="button" className="line-scan-page-cancel" onClick={() => {
                  setMatches([]);
                  setBadgeCode('');
                  setMessage('');
                  requestAnimationFrame(() => badgeInputRef.current?.focus());
                }}>Cancel</button>
              </div>
            </div>
          )}
          {pendingMove && (
            <div className="line-scan-page-confirm" role="alertdialog" aria-live="assertive">
              <p>Move <strong>{pendingMove.employee.employeeName}</strong> from <strong>{lineName(pendingMove.fromLineId)}</strong> to <strong>{lineName(selectedLineId)}</strong>?</p>
              <div>
                <button type="button" disabled={busy} onClick={() => void assignEmployee(pendingMove.employee, selectedLineId, pendingMove.fromLineId, badgeCode.trim().toUpperCase())}>Confirm move</button>
                <button type="button" className="line-scan-page-cancel" onClick={() => {
                  setPendingMove(null);
                  setBadgeCode('');
                  requestAnimationFrame(() => badgeInputRef.current?.focus());
                }}>Cancel</button>
              </div>
            </div>
          )}
          <p className="line-scan-page-message" role="status" aria-live="polite">{message}</p>
        </div>
        <aside className="line-scan-selected-summary">
          <span>SELECTED LINE</span>
          <strong>{lineName(selectedLineId)}</strong>
          <b>{assignments.filter((assignment) => assignment.lineId === selectedLineId).length}</b>
          <small>employees assigned</small>
          <button type="button" className="line-scan-print-button" disabled={printing} onClick={() => void printLineReport()}>
            {printing ? 'Preparing report...' : 'Print / Save PDF'}
          </button>
        </aside>
      </section>

      <section className="line-scan-lines-section">
        <div className="line-scan-section-heading">
          <div><span>02</span><h2>Current line staffing</h2></div>
          <span>{assignments.length} assigned</span>
        </div>
        <div className="line-scan-lines-grid">
          {LINES.map((line) => {
            const lineAssignments = assignments.filter((assignment) => assignment.lineId === line.id);
            return (
              <article className={`line-scan-line-card${selectedLineId === line.id ? ' is-selected' : ''}`} key={line.id}>
                <button type="button" className="line-scan-line-select" disabled={busy || matches.length > 0} onClick={() => {
                  setSelectedLineId(line.id);
                  setPendingMove(null);
                  setMessage('');
                  requestAnimationFrame(() => badgeInputRef.current?.focus());
                }}>
                  <span>{line.name}</span><strong>{lineAssignments.length}</strong>
                </button>
              </article>
            );
          })}
        </div>
      </section>

    </main>
  );
}
