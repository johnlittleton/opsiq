export const PRODUCTION_LINES = [
  { id: 1, name: 'Giro Line 1' },
  { id: 2, name: 'Giro Line 2' },
  { id: 3, name: 'Giro Line 3' },
  { id: 4, name: 'Giro Line 4' },
  { id: 5, name: 'Giro Line 5' },
  { id: 6, name: 'Giro Line 6' },
  { id: 7, name: 'HP7' },
  { id: 8, name: 'RG1' },
  { id: 9, name: 'RG2' },
  { id: 10, name: 'Support Team' },
  { id: 11, name: 'Cherry Line' },
  { id: 12, name: 'Kiwi Line' },
] as const;

export const isProductionLineId = (lineId: number) =>
  PRODUCTION_LINES.some((line) => line.id === lineId);

export interface ProductionLineScanHistoryItem {
  date: string;
  employeeId: string;
  employeeName: string;
  department: string;
  action: 'assigned' | 'moved' | 'removed' | 'scanned_out';
  fromLineId: number | null;
  toLineId: number | null;
  scanCode?: string;
  scannedAt: string;
}

export const productionLineName = (lineId: number | null) =>
  PRODUCTION_LINES.find((line) => line.id === lineId)?.name || 'Unassigned';