import { buildInventoryPrintHtml, type InventoryReportSheet } from './inventoryExports';
import { productionLineName, type ProductionLineScanHistoryItem } from '../../shared/productionLines';

export interface LineAssignment {
  date: string;
  employeeId: string;
  employeeName: string;
  department: string;
  lineId: number;
  assignedAt: string;
}

const formatTime = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
};

export function buildLineScanReport(date: string, lineId: number, assignments: LineAssignment[], history: ProductionLineScanHistoryItem[]) {
  const current = assignments.filter(item => item.lineId === lineId);
  const events = history.filter(item => item.fromLineId === lineId || item.toLineId === lineId);
  const sheets: InventoryReportSheet[] = [
    { name: `Current employees (${current.length})`, rows: current.map(item => ({
      Employee: item.employeeName, 'Employee ID': item.employeeId, Department: item.department, 'Started at': formatTime(item.assignedAt),
    })) },
    { name: `Scan events (${events.length})`, rows: events.map(item => ({
      'Date and time': formatTime(item.scannedAt), Employee: item.employeeName, 'Employee ID': item.employeeId, Department: item.department,
      Action: item.action === 'assigned' ? 'Scan in / start' : item.action === 'scanned_out' ? 'Scan out / end' : item.action, From: productionLineName(item.fromLineId), To: productionLineName(item.toLineId),
      Badge: item.scanCode || '—',
    })) },
  ];
  return buildInventoryPrintHtml(`Line Scan - ${productionLineName(lineId)} - ${date}`, sheets);
}
