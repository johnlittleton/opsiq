export interface InventoryPallet {
  palletTag: string;
  customer: string | null;
  cases: number | null;
  locationType: 'RECEIVING' | 'COOLER';
  coolerPlacard: string | null;
  lanePlacard: string | null;
  position: number | null;
  receivedAt: string;
  updatedAt: string;
}

export interface InventoryEvent {
  id: number;
  action: string;
  palletTag: string | null;
  customer: string | null;
  cases: number | null;
  remainingCases: number | null;
  fromLocation: string | null;
  toLocation: string | null;
  referenceNumber: string | null;
  scannedBy: string;
  scannedAt: string;
}

export interface TrackerLocation {
  placardCode: string;
  locationType: 'COOLER' | 'LANE';
  coolerPlacard: string | null;
  isActive: boolean | number;
}

export interface PalletLocationInventory {
  locations: TrackerLocation[];
  pallets: InventoryPallet[];
  recentEvents: InventoryEvent[];
}

export interface PalletInventoryHistory extends PalletLocationInventory {
  events: InventoryEvent[];
  customers: string[];
}

export interface ReceivePalletInput {
  palletTag: string;
  customer: string;
  coolerPlacard: string;
  cases: number;
  scannedBy: string;
}

export interface ShipPalletInput {
  palletTag: string;
  cases: number;
  startingCases?: number;
  referenceNumber: string;
  scannedBy: string;
}

export interface PalletShipment {
  palletTag: string;
  customer: string | null;
  cases: number;
  remainingCases: number;
  fromLocation: string;
  referenceNumber: string;
  scannedBy: string;
  scannedAt: string;
}

export const MAX_PALLET_CASES = 2147483647;
export const DEFAULT_INVENTORY_COOLERS = ['1', '2', '3', '4', '5', '6', '7', '8'];

export function isPalletCases(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PALLET_CASES;
}

export function requirePalletCases(value: unknown, label = 'Cases'): number {
  if (!isPalletCases(value)) {
    throw new Error(`${label} must be a whole number between 1 and ${MAX_PALLET_CASES}`);
  }
  return value;
}

export function inventoryCustomer(customer: string | null): string {
  return customer?.trim() || 'Unassigned';
}

export function filterPalletHistory(events: InventoryEvent[], action: 'RECEIVED' | 'SHIPPED', customer = '', search = ''): InventoryEvent[] {
  const query = search.trim().toLowerCase();
  return events.filter(event => event.action === action
    && (!customer || inventoryCustomer(event.customer) === customer)
    && (!query || [inventoryCustomer(event.customer), event.palletTag, event.fromLocation, event.toLocation, event.referenceNumber, event.scannedBy]
      .some(value => String(value || '').toLowerCase().includes(query))));
}

export function palletCooler(pallet: InventoryPallet): string {
  return pallet.locationType === 'RECEIVING' ? 'Receiving (legacy)' : `Cooler ${pallet.coolerPlacard}`;
}

export function palletStorageLocation(pallet: InventoryPallet): string {
  if (pallet.locationType === 'RECEIVING') return 'RECEIVING';
  return pallet.lanePlacard == null
    ? `${pallet.coolerPlacard}`
    : `${pallet.coolerPlacard}/${pallet.lanePlacard}/${pallet.position}`;
}
