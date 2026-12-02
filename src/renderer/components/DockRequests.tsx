import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { DockRequest } from '../../shared/dockRequests';
import { useAuth } from '../context/AuthContext';
import { API_BASE } from '../services/config';
import './DockRequests.css';

export function useDockRequests() {
  const { sessionToken } = useAuth();
  const [requests, setRequests] = useState<DockRequest[]>([]);
  const [error, setError] = useState('');
  const request = useCallback(async (path = '', options: RequestInit = {}) => {
    const response = await fetch(`${API_BASE}/api/dock-requests${path}`, {
      ...options,
      headers: { Authorization: `Bearer ${sessionToken || ''}`, 'Content-Type': 'application/json' },
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.error || `Dock requests unavailable (${response.status}).`);
    }
    return response.json();
  }, [sessionToken]);
  const refresh = useCallback(async () => {
    try {
      const result = await request();
      if (!Array.isArray(result)) throw new Error('Invalid dock request response.');
      setRequests(result);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load dock requests.');
    }
  }, [request]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  const send = async (path: string, body?: object) => {
    await request(path, { method: 'POST', body: JSON.stringify(body || {}) });
    await refresh();
  };
  return { requests, error, send };
}

type RequestState = ReturnType<typeof useDockRequests>;

export function DockRequestThread({ requests, selectedId, onSelect, onClose, send, canApprove }: {
  requests: DockRequest[];
  selectedId: number;
  onSelect: (id: number) => void;
  onClose: () => void;
  send: RequestState['send'];
  canApprove: boolean;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [approving, setApproving] = useState(false);
  const [company, setCompany] = useState('');
  const [contactName, setContactName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const selected = requests.find(item => item.id === selectedId);
  const act = async (path: string, body?: object) => {
    setBusy(true);
    setError('');
    try { await send(path, body); return true; }
    catch (err) { setError(err instanceof Error ? err.message : 'Unable to update request.'); return false; }
    finally { setBusy(false); }
  };
  const reply = async (event: FormEvent) => {
    event.preventDefault();
    if (selected && text.trim() && await act(`/${selected.id}/messages`, { message: text })) setText('');
  };
  const approve = async (event: FormEvent) => {
    event.preventDefault();
    if (selected && await act(`/${selected.id}/approve`, { company, contactName, contactPhone })) setApproving(false);
  };
  return (
    <div className="dock-request-backdrop" onClick={onClose}>
      <section className="dock-request-dialog" role="dialog" aria-modal="true" aria-label="Dock request conversation" onClick={event => event.stopPropagation()}>
        <header><h2>Dock request conversation</h2><button type="button" onClick={onClose}>Close</button></header>
        <label>Request
          <select value={selectedId} disabled={busy} onChange={event => {
            onSelect(Number(event.target.value)); setError(''); setText(''); setApproving(false);
            setCompany(''); setContactName(''); setContactPhone('');
          }}>
            {requests.map(item => <option key={item.id} value={item.id}>Door {item.doorId} - {item.type} - {item.containerNumber} ({item.status})</option>)}
          </select>
        </label>
        {selected && <>
          <p><strong>Door {selected.doorId} · {selected.type} · {selected.containerNumber}</strong><br />
            Delivery: {new Date(selected.deliveryTime).toLocaleString()} · <strong>{selected.status.toUpperCase()}</strong>
            {selected.approvedBy && <> by {selected.approvedBy}</>}
          </p>
          {selected.appointmentId && <p role="status">
            Appointment <strong>{selected.appointmentConfirmation || `#${selected.appointmentId}`}</strong> created.{' '}
            <Link to="/scheduler">Open scheduler</Link>
          </p>}
          <div className="dock-request-messages" aria-live="polite">
            {selected.messages.map(message => <div className="dock-request-message" key={message.id}>
              <strong>{message.senderName}</strong> <small>{new Date(message.createdAt).toLocaleString()}</small>
              <p>{message.text}</p>
            </div>)}
          </div>
          {selected.status !== 'closed' && <form onSubmit={reply}>
            <label>Reply<textarea value={text} onChange={event => setText(event.target.value)} maxLength={2000} required /></label>
            <div className="dock-request-actions">
              <button type="submit" disabled={busy || !text.trim()}>Send reply</button>
              {canApprove && selected.status === 'pending' && <button type="button" disabled={busy} onClick={() => setApproving(true)}>Approve request</button>}
              {canApprove && selected.status === 'approved' && <button type="button" disabled={busy} onClick={() => void act(`/${selected.id}/close`)}>Complete request</button>}
            </div>
          </form>}
          {canApprove && selected.status === 'pending' && approving && <form onSubmit={approve}>
            <h3>Create {selected.type.toLowerCase()} appointment</h3>
            <p>Door {selected.doorId} · {selected.containerNumber} · {new Date(selected.deliveryTime).toLocaleString()}</p>
            <label>Company<input value={company} onChange={event => setCompany(event.target.value)} maxLength={200} required /></label>
            <label>Contact name<input value={contactName} onChange={event => setContactName(event.target.value)} maxLength={200} required /></label>
            <label>Contact phone<input type="tel" value={contactPhone} onChange={event => setContactPhone(event.target.value)} maxLength={200} required /></label>
            <div className="dock-request-actions">
              <button type="submit" disabled={busy || !company.trim() || !contactName.trim() || !contactPhone.trim()}>{busy ? 'Creating appointment...' : 'Approve & create appointment'}</button>
              <button type="button" disabled={busy} onClick={() => setApproving(false)}>Cancel approval</button>
            </div>
          </form>}
          <small>Approval creates the selected inbound or outbound appointment. Shipping clerks check the driver in separately using the existing Driver Check-In screen; approval does not change door status.</small>
        </>}
        {error && <p className="dock-request-error" role="alert">{error}</p>}
      </section>
    </div>
  );
}

export function DispatchDockRequests() {
  const state = useDockRequests();
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [doorId, setDoorId] = useState('4');
  const [type, setType] = useState<DockRequest['type']>('Inbound');
  const [containerNumber, setContainerNumber] = useState('');
  const [deliveryTime, setDeliveryTime] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await state.send('', { doorId: Number(doorId), type, containerNumber, deliveryTime, message });
      setCreating(false);
      setContainerNumber(''); setDeliveryTime(''); setMessage(''); setType('Inbound');
    } catch (err) { setError(err instanceof Error ? err.message : 'Unable to send request.'); }
    finally { setBusy(false); }
  };
  return <>
    <button type="button" className="dispatch-dashboard__secondary" onClick={() => { setError(''); setCreating(true); }}>Request Dock Door</button>
    <button type="button" className="dispatch-dashboard__secondary" disabled={!state.requests.length} onClick={() => setSelectedId(state.requests[0].id)}>
      Dock Requests ({state.requests.filter(item => item.status !== 'closed').length})
    </button>
    {state.error && <span className="dock-request-error" role="alert">{state.error}</span>}
    {creating && <div className="dock-request-backdrop" onClick={() => setCreating(false)}>
      <section className="dock-request-dialog" role="dialog" aria-modal="true" aria-label="Request dock door" onClick={event => event.stopPropagation()}>
        <header><h2>Request dock door</h2><button type="button" onClick={() => setCreating(false)}>Close</button></header>
        <form onSubmit={submit}>
          <label>Appointment type<select value={type} onChange={event => {
            if (event.target.value === 'Inbound' || event.target.value === 'Outbound') setType(event.target.value);
          }}><option value="Inbound">Inbound</option><option value="Outbound">Outbound</option></select></label>
          <label>Door<select value={doorId} onChange={event => setDoorId(event.target.value)}>{Array.from({ length: 39 }, (_, i) => <option key={i + 1} value={i + 1}>Door {i + 1}</option>)}</select></label>
          <label>Container<input value={containerNumber} maxLength={100} onChange={event => setContainerNumber(event.target.value)} required /></label>
          <label>Requested delivery date and time<input type="datetime-local" value={deliveryTime} onChange={event => setDeliveryTime(event.target.value)} required /></label>
          <label>Message<textarea value={message} maxLength={2000} onChange={event => setMessage(event.target.value)} required /></label>
          <p>Shipping &amp; Receiving must approve to create the selected inbound or outbound appointment. Driver check-in happens separately.</p>
          {error && <p className="dock-request-error" role="alert">{error}</p>}
          <button type="submit" disabled={busy}>{busy ? 'Sending...' : 'Send request'}</button>
        </form>
      </section>
    </div>}
    {selectedId !== null && <DockRequestThread requests={state.requests} selectedId={selectedId} onSelect={setSelectedId} onClose={() => setSelectedId(null)} send={state.send} canApprove={false} />}
  </>;
}
