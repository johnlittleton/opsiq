import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import {
  DockDoor,
  DockCheckin,
  DockEvent,
  ProductionEntry,
  DockDoorWithCheckin,
  CreateCheckinRequest,
  UpdateDoorStatusRequest,
  ClearDoorRequest,
  CreateProductionEntryRequest,
  DoorStatus,
  LaborSnapshot,
  CreateLaborSnapshotRequest,
  LaborSummary,
} from '../shared/types';
import { IDatabaseService } from './database-interface';
import { normalizeEstimatedCompletionTime } from '../shared/estimatedCompletionTime';
import { DEFAULT_KIOSK_EMPLOYEES, VALID_KIOSK_DEPARTMENTS } from './kiosk-employees';
import { FOOD_SAFETY_CYCLE_DAYS, FOOD_SAFETY_TIN_CAT_TARGET, normalizeTinCatCode } from '../shared/foodSafetyTinCats';
import { FacService, createSqliteFacStorage } from './facService';
import { DockRequestService, sqliteDockRequestStorage } from './dockRequests';
import type { DockRequestAppointment } from '../shared/dockRequests';
import { DEFAULT_INVENTORY_COOLERS, inventoryCustomer, palletStorageLocation, requirePalletCases, type InventoryPallet, type PalletLocationInventory,
  type PalletInventoryHistory, type ReceivePalletInput, type ShipPalletInput, type PalletShipment } from '../shared/palletInventory';

// Helper to get local time as ISO string (without UTC conversion)
function getLocalISOString(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${ms}`;
}

function getEasternClockParts(date: Date = new Date()): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(date).reduce<Record<string, string>>((values, part) => {
    values[part.type] = part.value;
    return values;
  }, {});

  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
  };
}

function normalizeAnalyticsDateRange(startDate?: string, endDate?: string): { start: string; end: string } {
  const now = new Date();

  const toBoundaryISOString = (dateStr: string, isEnd: boolean): string => {
    const trimmed = String(dateStr || '').trim();
    if (!trimmed) return '';

    if (trimmed.includes('T')) {
      return trimmed;
    }

    const parts = trimmed.split('-').map((part) => Number(part));
    if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) {
      return trimmed;
    }

    const [year, month, day] = parts;
    const boundary = isEnd
      ? new Date(year, month - 1, day, 23, 59, 59, 999)
      : new Date(year, month - 1, day, 0, 0, 0, 0);
    return boundary.toISOString();
  };

  const fallbackStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).toISOString();
  const fallbackEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).toISOString();

  return {
    start: toBoundaryISOString(startDate || '', false) || fallbackStart,
    end: toBoundaryISOString(endDate || '', true) || fallbackEnd,
  };
}

export function migrateProductionLineScanDepartments(db: Database.Database): void {
  const assignmentColumns = db.pragma('table_info(production_line_assignments)') as { name: string }[];
  if (!assignmentColumns.some(column => column.name === 'department')) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE production_line_assignments_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, employeeId TEXT NOT NULL,
          employeeName TEXT NOT NULL, department TEXT NOT NULL DEFAULT 'production',
          lineId INTEGER NOT NULL, assignedAt TEXT NOT NULL, UNIQUE(date, department, employeeId)
        );
        INSERT INTO production_line_assignments_new (id, date, employeeId, employeeName, lineId, assignedAt)
          SELECT id, date, employeeId, employeeName, lineId, assignedAt FROM production_line_assignments;
        DROP TABLE production_line_assignments;
        ALTER TABLE production_line_assignments_new RENAME TO production_line_assignments;
      `);
    })();
  }
  const historyColumns = db.pragma('table_info(production_line_scan_history)') as { name: string }[];
  if (!historyColumns.some(column => column.name === 'department')) {
    db.exec("ALTER TABLE production_line_scan_history ADD COLUMN department TEXT NOT NULL DEFAULT 'production'");
  }
}

export class DatabaseService implements IDatabaseService {
  private db: Database.Database;
  private facService?: FacService;
  private dockRequestService?: DockRequestService;

  getDockRequestService(): DockRequestService {
    return this.dockRequestService ??= new DockRequestService(sqliteDockRequestStorage(this.db, input => this.createAppointment(input)));
  }

  getFacService(): FacService {
    return this.facService ??= new FacService(createSqliteFacStorage(this.db));
  }

  private static readonly MAX_REASONABLE_PALLETS = 200;
  private static readonly MAX_REASONABLE_TRUCK_PALLETS = 60;
  private static readonly UNPAID_BREAK_AND_LUNCH_MINUTES = 60;
  private static readonly DEFAULT_SR_HOURLY_WAGE = 27;
  private static readonly PROD_COST_KPI_PER_CASE = 1.25;
  private static readonly MAX_REASONABLE_WORK_ORDER_HOURS = 11;

  private static getWorkOrderCompletedHours(wo: any): number {
    const parts = String(wo.elapsedDisplay || '').trim().split(':').map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite)) {
      const [hours, minutes, seconds] = parts;
      if (hours >= 0 && minutes >= 0 && minutes < 60 && seconds >= 0 && seconds < 60) {
        return hours + minutes / 60 + seconds / 3600;
      }
    }
    return Math.max(0, Number(wo.elapsedMs || 0)) / 3600000;
  }
  private static readonly PACK_MANAGER_ANNUAL_SALARY = 135000;
  private static readonly ASSISTANT_PACK_MANAGER_ANNUAL_SALARY = 75000;
  private static readonly ANNUAL_WORK_HOURS = 2080;
  private static readonly DEFAULT_PROD_HOURLY_WAGE = 24.5;

  constructor(dbPath?: string) {
    const defaultPath = path.join(process.cwd(), 'opsiq.db');
    const finalPath = dbPath || defaultPath;
    
    // Ensure directory exists
    const dir = path.dirname(finalPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new Database(finalPath);
    this.db.pragma('journal_mode = WAL');
    this.initializeSync();
  }

  // Public async initialize for compatibility with Postgres DatabaseService
  async initialize(): Promise<void> {
    // SQLite initializes synchronously in constructor, nothing to do here
    return Promise.resolve();
  }

  // Helper method to parse bags per case from bag size (e.g., "12X3" -> 12, "17KG" -> 17)
  private parseBagsPerCase(bagSize: string | null | undefined): number {
    if (!bagSize) return 1;
    const match = bagSize.match(/^(\d+)/);
    return match ? parseInt(match[1], 10) : 1;
  }

  // Reject impossible pallet counts that can skew analytics and KPIs.
  private sanitizePalletCount(value: number | null | undefined, fieldName: string, maxAllowed = DatabaseService.MAX_REASONABLE_PALLETS): number | undefined {
    if (value === null || value === undefined) return undefined;
    if (!Number.isFinite(value)) {
      throw new Error(`${fieldName} must be a valid number`);
    }

    const rounded = Math.round(value);
    if (rounded < 0 || rounded > maxAllowed) {
      throw new Error(`${fieldName} must be between 0 and ${maxAllowed}`);
    }

    return rounded;
  }

  private generateWorkOrderId(): string {
    // Timestamp + random suffix keeps IDs sortable while avoiding same-ms collisions.
    return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  private getSafePalletCount(
    actualPallets: number | null | undefined,
    plannedPallets: number | null | undefined,
    maxAllowed = DatabaseService.MAX_REASONABLE_PALLETS
  ): number {
    const candidate = actualPallets ?? plannedPallets ?? 0;
    return candidate >= 0 && candidate <= maxAllowed ? candidate : 0;
  }

  private getPaidShiftHours(elapsedMinutes: number): number {
    const paidMinutes = Math.max(0, elapsedMinutes - DatabaseService.UNPAID_BREAK_AND_LUNCH_MINUTES);
    return paidMinutes / 60;
  }

  private getHourlyLaborCosts(
    latestSnapshot: any,
    warehouseHeadcount: number,
    productionHeadcount: number
  ): { warehousePerHour: number; productionPerHour: number } {
    const warehousePerHour =
      latestSnapshot?.shippingReceivingLaborCost ??
      warehouseHeadcount * DatabaseService.DEFAULT_SR_HOURLY_WAGE;

    const productionPerHour =
      latestSnapshot?.productionLaborCost ??
      productionHeadcount * DatabaseService.DEFAULT_PROD_HOURLY_WAGE;

    return { warehousePerHour, productionPerHour };
  }

  private initializeSync() {
    // Create tables
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dock_doors (
        doorId INTEGER PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'Open',
        currentCheckinId INTEGER,
        statusStartTime TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        FOREIGN KEY (currentCheckinId) REFERENCES dock_checkins(id)
      );

      CREATE TABLE IF NOT EXISTS dock_checkins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inboundOutbound TEXT NOT NULL,
        company TEXT NOT NULL,
        driverName TEXT NOT NULL,
        pickupNumber TEXT NOT NULL,
        pallets INTEGER NOT NULL,
        actualPallets INTEGER,
        commodity TEXT NOT NULL,
        forkliftDriver TEXT NOT NULL,
        checker TEXT NOT NULL,
        plateNumber TEXT NOT NULL,
        phoneNumber TEXT NOT NULL,
        doorId INTEGER,
        status TEXT NOT NULL,
        statusStartTime TEXT NOT NULL,
        loadStartTime TEXT,
        loadEndTime TEXT,
        totalMinutes INTEGER,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        closedAt TEXT,
        clientRequestId TEXT NOT NULL UNIQUE,
        appointmentId INTEGER,
        FOREIGN KEY (doorId) REFERENCES dock_doors(doorId)
      );

      CREATE TABLE IF NOT EXISTS dock_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doorId INTEGER NOT NULL,
        checkinId INTEGER,
        oldStatus TEXT,
        newStatus TEXT NOT NULL,
        eventTime TEXT NOT NULL,
        elapsedSeconds INTEGER NOT NULL,
        updatedBy TEXT NOT NULL,
        note TEXT,
        FOREIGN KEY (doorId) REFERENCES dock_doors(doorId),
        FOREIGN KEY (checkinId) REFERENCES dock_checkins(id)
      );

      CREATE TABLE IF NOT EXISTS production_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        shift TEXT NOT NULL,
        lineNumber INTEGER NOT NULL,
        laborHours REAL NOT NULL,
        laborRate REAL NOT NULL,
        pallets INTEGER NOT NULL,
        cases INTEGER NOT NULL,
        scrapCases INTEGER NOT NULL,
        createdAt TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_checkins_door ON dock_checkins(doorId);
      CREATE INDEX IF NOT EXISTS idx_checkins_status ON dock_checkins(status);
      CREATE INDEX IF NOT EXISTS idx_checkins_created ON dock_checkins(createdAt);
      CREATE INDEX IF NOT EXISTS idx_events_door ON dock_events(doorId);
      CREATE INDEX IF NOT EXISTS idx_events_checkin ON dock_events(checkinId);
      CREATE INDEX IF NOT EXISTS idx_events_time ON dock_events(eventTime);
      CREATE INDEX IF NOT EXISTS idx_production_date ON production_entries(date);

      CREATE TABLE IF NOT EXISTS appointments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        appointmentDate TEXT NOT NULL,
        appointmentTime TEXT NOT NULL,
        company TEXT NOT NULL,
        contactName TEXT NOT NULL,
        contactPhone TEXT NOT NULL,
        type TEXT NOT NULL,
        pickupNumber2 TEXT,
        pickupNumber3 TEXT,
        doorId INTEGER,
        pallets INTEGER,
        commodity TEXT,
        notes TEXT,
        confirmationNumber TEXT,
        status TEXT NOT NULL DEFAULT 'Scheduled',
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        FOREIGN KEY (doorId) REFERENCES dock_doors(doorId)
      );

      CREATE INDEX IF NOT EXISTS idx_appointments_date ON appointments(appointmentDate);
      CREATE INDEX IF NOT EXISTS idx_appointments_type ON appointments(type);
      CREATE INDEX IF NOT EXISTS idx_appointments_status ON appointments(status);

      CREATE TABLE IF NOT EXISTS checkin_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        checkinId INTEGER NOT NULL,
        fieldName TEXT NOT NULL,
        oldValue TEXT,
        newValue TEXT,
        changedBy TEXT NOT NULL,
        changedAt TEXT NOT NULL,
        FOREIGN KEY (checkinId) REFERENCES dock_checkins(id)
      );

      CREATE INDEX IF NOT EXISTS idx_audit_checkin ON checkin_audit_log(checkinId);
      CREATE INDEX IF NOT EXISTS idx_audit_time ON checkin_audit_log(changedAt);

      CREATE TABLE IF NOT EXISTS labor_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        shippingReceivingHeadcount INTEGER NOT NULL,
        productionHeadcount INTEGER NOT NULL,
        shippingReceivingLaborCost REAL NOT NULL,
        productionLaborCost REAL NOT NULL,
        totalHeadcount INTEGER NOT NULL,
        totalLaborCost REAL NOT NULL,
        recordedBy TEXT NOT NULL,
        shift TEXT NOT NULL,
        notes TEXT,
        warehouseOvertimeHours REAL DEFAULT 0,
        productionOvertimeHours REAL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS shift_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        shiftNumber INTEGER NOT NULL,
        shiftName TEXT NOT NULL,
        startTime TEXT NOT NULL,
        endTime TEXT,
        status TEXT NOT NULL,
        startingWarehouseHeadcount INTEGER NOT NULL,
        startingProductionHeadcount INTEGER NOT NULL,
        finalWarehouseHeadcount INTEGER,
        finalProductionHeadcount INTEGER,
        totalLaborCost REAL DEFAULT 0,
        elapsedMinutes INTEGER DEFAULT 0,
        endedBy TEXT
      );

      CREATE TABLE IF NOT EXISTS department_shift_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        department TEXT NOT NULL,
        teamName TEXT,
        status TEXT NOT NULL,
        startTime TEXT NOT NULL,
        endTime TEXT,
        startHeadcount INTEGER NOT NULL,
        endHeadcount INTEGER,
        overtimeHours REAL DEFAULT 0,
        hourlyRate REAL NOT NULL,
        overtimeMultiplier REAL DEFAULT 1.5,
        regularLaborCost REAL DEFAULT 0,
        overtimeLaborCost REAL DEFAULT 0,
        totalLaborCost REAL DEFAULT 0,
        startedBy TEXT NOT NULL,
        endedBy TEXT,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS warehouse_employee_shifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        employeeName TEXT NOT NULL,
        status TEXT NOT NULL,
        startTime TEXT NOT NULL,
        endTime TEXT,
        overtimeHours REAL DEFAULT 0,
        hourlyRate REAL NOT NULL,
        overtimeMultiplier REAL DEFAULT 1.5,
        regularLaborCost REAL DEFAULT 0,
        overtimeLaborCost REAL DEFAULT 0,
        totalLaborCost REAL DEFAULT 0,
        startedBy TEXT NOT NULL,
        endedBy TEXT,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS department_employee_shifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        department TEXT NOT NULL,
        employeeId TEXT NOT NULL,
        employeeName TEXT NOT NULL,
        status TEXT NOT NULL,
        startTime TEXT NOT NULL,
        endTime TEXT,
        overtimeHours REAL DEFAULT 0,
        hourlyRate REAL NOT NULL,
        overtimeMultiplier REAL DEFAULT 1.5,
        regularLaborCost REAL DEFAULT 0,
        overtimeLaborCost REAL DEFAULT 0,
        totalLaborCost REAL DEFAULT 0,
        startedBy TEXT NOT NULL,
        endedBy TEXT,
        scanCode TEXT,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS kiosk_employees (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        department TEXT NOT NULL,
        employeeId TEXT NOT NULL,
        employeeName TEXT NOT NULL,
        badgeCode TEXT,
        isActive INTEGER NOT NULL DEFAULT 1,
        createdBy TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        UNIQUE(department, employeeId)
      );

      CREATE TABLE IF NOT EXISTS production_line_assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        employeeId TEXT NOT NULL,
        employeeName TEXT NOT NULL,
        department TEXT NOT NULL DEFAULT 'production',
        lineId INTEGER NOT NULL,
        assignedAt TEXT NOT NULL,
        UNIQUE(date, department, employeeId)
      );

      CREATE TABLE IF NOT EXISTS production_line_scan_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        employeeId TEXT NOT NULL,
        employeeName TEXT NOT NULL,
        department TEXT NOT NULL DEFAULT 'production',
        action TEXT NOT NULL,
        fromLineId INTEGER,
        toLineId INTEGER,
        scanCode TEXT,
        scannedAt TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dept_shifts_date ON department_shift_sessions(date);
      CREATE INDEX IF NOT EXISTS idx_dept_shifts_department ON department_shift_sessions(department);
      CREATE INDEX IF NOT EXISTS idx_dept_shifts_status ON department_shift_sessions(status);
      CREATE INDEX IF NOT EXISTS idx_warehouse_emp_date ON warehouse_employee_shifts(date);
      CREATE INDEX IF NOT EXISTS idx_warehouse_emp_status ON warehouse_employee_shifts(status);
      CREATE INDEX IF NOT EXISTS idx_dept_emp_shifts_date ON department_employee_shifts(date);
      CREATE INDEX IF NOT EXISTS idx_dept_emp_shifts_department ON department_employee_shifts(department);
      CREATE INDEX IF NOT EXISTS idx_dept_emp_shifts_status ON department_employee_shifts(status);
      CREATE INDEX IF NOT EXISTS idx_dept_emp_shifts_employee ON department_employee_shifts(employeeId);
      CREATE INDEX IF NOT EXISTS idx_kiosk_employees_department ON kiosk_employees(department);
      CREATE INDEX IF NOT EXISTS idx_kiosk_employees_employee ON kiosk_employees(employeeId);

      CREATE TABLE IF NOT EXISTS work_orders (
        id TEXT PRIMARY KEY,
        line INTEGER NOT NULL,
        slot INTEGER NOT NULL,
        date TEXT NOT NULL,
        product TEXT,
        bagSize TEXT,
        plannedRunRate REAL,
        customer TEXT,
        lead TEXT,
        countryOfOrigin TEXT,
        numPallets INTEGER,
        labor INTEGER,
        priority TEXT,
        lot1 TEXT,
        lot2 TEXT,
        lot3 TEXT,
        lot4 TEXT,
        notes TEXT,
        status TEXT NOT NULL DEFAULT 'Scheduled',
        targetCases INTEGER,
        completedCases INTEGER DEFAULT 0,
        startTimestamp INTEGER,
        elapsedMs INTEGER DEFAULT 0,
        isPaused INTEGER DEFAULT 0,
        elapsedDisplay TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS production_order_verifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        orderId TEXT NOT NULL UNIQUE,
        line INTEGER,
        isOrderComplete INTEGER NOT NULL DEFAULT 0,
        quantitiesCorrect INTEGER NOT NULL DEFAULT 0,
        tagsVerified INTEGER NOT NULL DEFAULT 0,
        famousTransactionsVerified INTEGER NOT NULL DEFAULT 0,
        documentationReviewedSignedUploadedAndEmailed INTEGER NOT NULL DEFAULT 0,
        leadName TEXT,
        qcName TEXT,
        managerName TEXT,
        notes TEXT,
        submittedBy TEXT,
        submittedAt TEXT,
        isPassed INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        FOREIGN KEY (orderId) REFERENCES work_orders(id)
      );

      CREATE TABLE IF NOT EXISTS outbound_checkin_verifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        checkinId INTEGER NOT NULL UNIQUE,
        doorId INTEGER,
        isOrderComplete INTEGER NOT NULL DEFAULT 0,
        quantitiesCorrect INTEGER NOT NULL DEFAULT 0,
        tagsVerified INTEGER NOT NULL DEFAULT 0,
        famousTransactionsVerified INTEGER NOT NULL DEFAULT 0,
        documentationReviewedSignedUploadedAndEmailed INTEGER NOT NULL DEFAULT 0,
        leadName TEXT,
        qcName TEXT,
        managerName TEXT,
        notes TEXT,
        submittedBy TEXT,
        submittedAt TEXT,
        isPassed INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        FOREIGN KEY (checkinId) REFERENCES dock_checkins(id)
      );

      CREATE TABLE IF NOT EXISTS outbound_dock_checker_forms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        referenceNumber TEXT NOT NULL,
        company TEXT,
        doorId INTEGER,
        checkinId INTEGER,
        palletsOffloaded INTEGER NOT NULL DEFAULT 0,
        checkerName TEXT NOT NULL,
        forkliftOperatorName TEXT NOT NULL,
        salesOrderPoMatchesPickTicket INTEGER NOT NULL DEFAULT 0,
        qtyOnPickTicketsMatch INTEGER NOT NULL DEFAULT 0,
        palletTagsMatchPickTicket INTEGER NOT NULL DEFAULT 0,
        babyTagsAndLabelsRemoved INTEGER NOT NULL DEFAULT 0,
        loadingSheetPalletQtyMatchesPickTicket INTEGER NOT NULL DEFAULT 0,
        shipToAddressVerifiedWithClerk INTEGER NOT NULL DEFAULT 0,
        palletsLoaded INTEGER NOT NULL DEFAULT 0,
        paperworkVerifiedByClerkOrManager INTEGER NOT NULL DEFAULT 0,
        tempRecorderRequired INTEGER NOT NULL DEFAULT 0,
        palletsOnChep INTEGER NOT NULL DEFAULT 0,
        picturesTakenEachPallet INTEGER NOT NULL DEFAULT 0,
        imagePathsJson TEXT,
        notes TEXT,
        submittedBy TEXT NOT NULL,
        submittedAt TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inbound_dock_checker_forms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        referenceNumber TEXT NOT NULL,
        company TEXT,
        doorId INTEGER,
        checkinId INTEGER,
        palletsOffloaded INTEGER NOT NULL DEFAULT 0,
        appliedAllFamousLabels INTEGER NOT NULL DEFAULT 0,
        manifestMatchedPallets INTEGER NOT NULL DEFAULT 0,
        qcIssues INTEGER NOT NULL DEFAULT 0,
        qcIssueNotes TEXT,
        damages INTEGER NOT NULL DEFAULT 0,
        damageNotes TEXT,
        tempRecorderRemoved INTEGER NOT NULL DEFAULT 0,
        trailerTemperatureChecked INTEGER NOT NULL DEFAULT 0,
        paperworkSubmittedToShippingReceiving INTEGER NOT NULL DEFAULT 0,
        imagePathsJson TEXT,
        notes TEXT,
        submittedBy TEXT NOT NULL,
        submittedAt TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_prod_verification_order ON production_order_verifications(orderId);
      CREATE INDEX IF NOT EXISTS idx_prod_verification_submitted ON production_order_verifications(submittedAt);
      CREATE INDEX IF NOT EXISTS idx_outbound_verification_checkin ON outbound_checkin_verifications(checkinId);
      CREATE INDEX IF NOT EXISTS idx_outbound_verification_submitted ON outbound_checkin_verifications(submittedAt);
      CREATE INDEX IF NOT EXISTS idx_outbound_checker_submitted ON outbound_dock_checker_forms(submittedAt);
      CREATE INDEX IF NOT EXISTS idx_outbound_checker_ref ON outbound_dock_checker_forms(referenceNumber);
      CREATE INDEX IF NOT EXISTS idx_inbound_checker_submitted ON inbound_dock_checker_forms(submittedAt);
      CREATE INDEX IF NOT EXISTS idx_inbound_checker_ref ON inbound_dock_checker_forms(referenceNumber);

      CREATE TABLE IF NOT EXISTS pallet_tracker_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        orderType TEXT NOT NULL,
        orderId TEXT NOT NULL,
        line INTEGER,
        palletTag TEXT NOT NULL,
        direction TEXT NOT NULL,
        scannedBy TEXT NOT NULL,
        scannedAt TEXT NOT NULL,
        scannerSource TEXT DEFAULT 'wireless',
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS pallet_tracker_locations (
        placardCode TEXT PRIMARY KEY,
        locationType TEXT NOT NULL CHECK (locationType IN ('COOLER', 'LANE')),
        coolerPlacard TEXT,
        isActive INTEGER NOT NULL DEFAULT 1,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pallet_tracker_inventory (
        palletTag TEXT PRIMARY KEY,
        customer TEXT,
        cases INTEGER CHECK (cases > 0),
        locationType TEXT NOT NULL CHECK (locationType IN ('RECEIVING', 'COOLER')),
        coolerPlacard TEXT,
        lanePlacard TEXT,
        position INTEGER CHECK (position BETWEEN 1 AND 10),
        receivedAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pallet_tracker_inventory_slot
        ON pallet_tracker_inventory(lanePlacard, position)
        WHERE lanePlacard IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pallet_tracker_locations_parent
        ON pallet_tracker_locations(coolerPlacard, locationType, isActive);

      CREATE TABLE IF NOT EXISTS pallet_tracker_location_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        palletTag TEXT,
        customer TEXT,
        cases INTEGER CHECK (cases > 0),
        remainingCases INTEGER CHECK (remainingCases >= 0),
        fromLocation TEXT,
        toLocation TEXT,
        referenceNumber TEXT,
        scannedBy TEXT NOT NULL,
        scannedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pallet_tracker_migrations (
        migrationKey TEXT PRIMARY KEY,
        appliedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS production_dock_statuses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dockNumber INTEGER NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'Open',
        company TEXT,
        arrivalTime TEXT,
        lastStatusChange INTEGER NOT NULL,
        isFlashing INTEGER DEFAULT 0,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS production_dock_appointments (
        id TEXT PRIMARY KEY,
        company TEXT NOT NULL,
        dockNumber INTEGER NOT NULL,
        type TEXT NOT NULL,
        commodity TEXT,
        pickupNumber TEXT,
        palletCount INTEGER,
        notes TEXT,
        appointmentDate TEXT NOT NULL,
        appointmentTime TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS production_downtime (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        line INTEGER NOT NULL,
        reason TEXT NOT NULL,
        startTime TEXT NOT NULL,
        endTime TEXT,
        durationMinutes INTEGER,
        notes TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS extra_service_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        serviceDate TEXT NOT NULL,
        serviceType TEXT NOT NULL,
        unitType TEXT NOT NULL,
        quantity REAL NOT NULL,
        workerCount INTEGER NOT NULL,
        totalRevenue REAL NOT NULL,
        notes TEXT,
        capturedBy TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS container_forecasts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        steamshipLine TEXT,
        vessel TEXT NOT NULL,
        containerNumber TEXT NOT NULL UNIQUE,
        customer TEXT,
        commodity TEXT,
        carrier TEXT,
        carrierType TEXT,
        chassis TEXT,
        weight REAL,
        addonCharge REAL,
        overweightPermit INTEGER NOT NULL DEFAULT 0,
        permitNumber TEXT,
        ndNtNumber TEXT,
        rateconNumber TEXT,
        rateAmount REAL,
        pickupNumber TEXT,
        pickupScac TEXT,
        driverLoad TEXT,
        portAppointmentNumber TEXT,
        deliveryEta TEXT,
        dropOffLocation TEXT NOT NULL,
        emptyReturnDate TEXT,
        emptyLastFreeDay TEXT,
        fullPickupLastFreeDay TEXT,
        emptyReturnDriver TEXT,
        vesselEta TEXT,
        releaseStatus TEXT NOT NULL DEFAULT 'Pending',
        dispatchStatus TEXT NOT NULL DEFAULT 'Pending',
        tirDocumentFile TEXT,
        deliveryOrderFile TEXT,
        notes TEXT,
        createdBy TEXT NOT NULL,
        updatedBy TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS executives (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        pin TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'manager',
        isActive INTEGER DEFAULT 1,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        startedAt TEXT NOT NULL,
        completedAt TEXT NOT NULL,
        completedBy TEXT NOT NULL,
        messageCount INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        senderName TEXT NOT NULL,
        messageText TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'normal',
        createdAt TEXT NOT NULL,
        dismissed INTEGER DEFAULT 0,
        sessionId INTEGER,
        FOREIGN KEY (sessionId) REFERENCES chat_sessions(id)
      );

      CREATE TABLE IF NOT EXISTS inventory_audit_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site TEXT NOT NULL,
        reportName TEXT NOT NULL,
        reportDate TEXT NOT NULL,
        uploadedBy TEXT NOT NULL,
        rowCount INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inventory_audit_report_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reportId INTEGER NOT NULL,
        locationCode TEXT NOT NULL,
        palletTag TEXT,
        sku TEXT,
        lot TEXT,
        quantity REAL NOT NULL,
        createdAt TEXT NOT NULL,
        FOREIGN KEY (reportId) REFERENCES inventory_audit_reports(id)
      );

      CREATE TABLE IF NOT EXISTS inventory_audit_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site TEXT NOT NULL,
        reportId INTEGER NOT NULL,
        sessionName TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        startedBy TEXT NOT NULL,
        startedAt TEXT NOT NULL,
        completedAt TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        FOREIGN KEY (reportId) REFERENCES inventory_audit_reports(id)
      );

      CREATE TABLE IF NOT EXISTS inventory_audit_scans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sessionId INTEGER NOT NULL,
        locationCode TEXT NOT NULL,
        palletTag TEXT,
        sku TEXT,
        lot TEXT,
        quantity REAL NOT NULL,
        scannedBy TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'scanner',
        scannedAt TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        FOREIGN KEY (sessionId) REFERENCES inventory_audit_sessions(id)
      );

      CREATE TABLE IF NOT EXISTS food_safety_tin_cat_cycles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        status TEXT NOT NULL DEFAULT 'open',
        targetCount INTEGER NOT NULL DEFAULT 147,
        startedBy TEXT NOT NULL,
        startedAt TEXT NOT NULL,
        dueAt TEXT NOT NULL,
        completedAt TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS food_safety_tin_cat_scans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cycleId INTEGER NOT NULL,
        assetCode TEXT NOT NULL,
        scannedBy TEXT NOT NULL,
        scannedAt TEXT NOT NULL,
        UNIQUE(cycleId, assetCode),
        FOREIGN KEY (cycleId) REFERENCES food_safety_tin_cat_cycles(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS food_safety_tin_cat_scan_edits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scanId INTEGER NOT NULL REFERENCES food_safety_tin_cat_scans(id) ON DELETE CASCADE,
        originalAssetCode TEXT NOT NULL,
        newAssetCode TEXT NOT NULL,
        reason TEXT NOT NULL,
        editedBy TEXT NOT NULL,
        editedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fs_tin_cat_scan_edits_scan ON food_safety_tin_cat_scan_edits(scanId, id);
      CREATE INDEX IF NOT EXISTS idx_fs_tin_cat_scans_date ON food_safety_tin_cat_scans(scannedAt);

      CREATE INDEX IF NOT EXISTS idx_inventory_audit_reports_site_date ON inventory_audit_reports(site, reportDate);
      CREATE INDEX IF NOT EXISTS idx_inventory_audit_report_rows_report ON inventory_audit_report_rows(reportId);
      CREATE INDEX IF NOT EXISTS idx_inventory_audit_sessions_site_status ON inventory_audit_sessions(site, status);
      CREATE INDEX IF NOT EXISTS idx_inventory_audit_scans_session ON inventory_audit_scans(sessionId);
      CREATE INDEX IF NOT EXISTS idx_fs_tin_cat_cycles_status ON food_safety_tin_cat_cycles(status, startedAt);
      CREATE INDEX IF NOT EXISTS idx_fs_tin_cat_scans_cycle ON food_safety_tin_cat_scans(cycleId, scannedAt);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fs_tin_cat_one_open_cycle ON food_safety_tin_cat_cycles(status) WHERE status = 'open';

      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        userId INTEGER NOT NULL,
        sessionToken TEXT NOT NULL UNIQUE,
        createdAt TEXT NOT NULL,
        expiresAt TEXT NOT NULL,
        lastActivity TEXT NOT NULL,
        FOREIGN KEY (userId) REFERENCES executives(id)
      );

      CREATE TABLE IF NOT EXISTS dock_checker_uploads (
        filename TEXT PRIMARY KEY,
        data BLOB NOT NULL,
        mimeType TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS customer_portal_accounts (
        customer TEXT PRIMARY KEY,
        pin TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL DEFAULT 1,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS customer_schedule_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer TEXT NOT NULL,
        requestedDate TEXT NOT NULL,
        orderNumber TEXT NOT NULL,
        commodity TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        contactName TEXT,
        contactEmail TEXT,
        notes TEXT,
        status TEXT NOT NULL DEFAULT 'Pending Review',
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_labor_timestamp ON labor_snapshots(timestamp);
      CREATE INDEX IF NOT EXISTS idx_labor_shift ON labor_snapshots(shift);
      CREATE INDEX IF NOT EXISTS idx_work_orders_line_date ON work_orders(line, date);
      CREATE INDEX IF NOT EXISTS idx_work_orders_status ON work_orders(status);
      CREATE INDEX IF NOT EXISTS idx_pallet_tracker_order ON pallet_tracker_events(orderType, orderId, scannedAt);
      CREATE INDEX IF NOT EXISTS idx_pallet_tracker_tag ON pallet_tracker_events(orderType, orderId, palletTag);
      CREATE INDEX IF NOT EXISTS idx_production_dock_appt_date ON production_dock_appointments(appointmentDate);
      CREATE INDEX IF NOT EXISTS idx_extra_service_date ON extra_service_entries(serviceDate);
      CREATE INDEX IF NOT EXISTS idx_extra_service_type_date ON extra_service_entries(serviceType, serviceDate);
      CREATE INDEX IF NOT EXISTS idx_container_forecasts_vessel ON container_forecasts(vessel);
      CREATE INDEX IF NOT EXISTS idx_container_forecasts_location ON container_forecasts(dropOffLocation);
      CREATE INDEX IF NOT EXISTS idx_container_forecasts_vessel_eta ON container_forecasts(vesselEta);
      
      -- Partial unique index: only one active shift per date/shift_number
      CREATE UNIQUE INDEX IF NOT EXISTS idx_shift_active_unique 
      ON shift_sessions(date, shiftNumber) WHERE status = 'active';
    `);

    const forecastColumns = (this.db.pragma('table_info(container_forecasts)') as any[]).map((column) => column.name);
    const forecastMigrations: Record<string, string> = {
      steamshipLine: 'TEXT', customer: 'TEXT', commodity: 'TEXT', carrier: 'TEXT', carrierType: 'TEXT', addonCharge: 'REAL',
      emptyLastFreeDay: 'TEXT', fullPickupLastFreeDay: 'TEXT', dispatchStatus: "TEXT NOT NULL DEFAULT 'Pending'",
      tirDocumentFile: 'TEXT', deliveryOrderFile: 'TEXT',
    };
    for (const [column, definition] of Object.entries(forecastMigrations)) {
      if (!forecastColumns.includes(column)) this.db.exec(`ALTER TABLE container_forecasts ADD COLUMN ${column} ${definition}`);
    }

    const palletInventoryColumns = (this.db.pragma('table_info(pallet_tracker_inventory)') as any[]).map((column) => column.name);
    if (!palletInventoryColumns.includes('customer')) {
      this.db.exec('ALTER TABLE pallet_tracker_inventory ADD COLUMN customer TEXT');
    }
    if (!palletInventoryColumns.includes('cases')) {
      this.db.exec('ALTER TABLE pallet_tracker_inventory ADD COLUMN cases INTEGER CHECK (cases > 0)');
    }
    const palletEventColumns = (this.db.pragma('table_info(pallet_tracker_location_events)') as any[]).map((column) => column.name);
    if (!palletEventColumns.includes('customer')) {
      this.db.exec('ALTER TABLE pallet_tracker_location_events ADD COLUMN customer TEXT');
    }
    if (!palletEventColumns.includes('cases')) {
      this.db.exec('ALTER TABLE pallet_tracker_location_events ADD COLUMN cases INTEGER CHECK (cases > 0)');
    }
    if (!palletEventColumns.includes('remainingCases')) {
      this.db.exec('ALTER TABLE pallet_tracker_location_events ADD COLUMN remainingCases INTEGER CHECK (remainingCases >= 0)');
    }
    this.db.transaction(() => {
      const now = getLocalISOString();
      const insertCooler = this.db.prepare(`
        INSERT INTO pallet_tracker_locations (placardCode, locationType, isActive, createdAt, updatedAt)
        VALUES (?, 'COOLER', 1, ?, ?) ON CONFLICT (placardCode) DO NOTHING
      `);
      for (const code of DEFAULT_INVENTORY_COOLERS) insertCooler.run(code, now, now);
    })();

    const checkinColumns = (this.db.pragma('table_info(dock_checkins)') as any[]).map((column) => column.name);
    if (!checkinColumns.includes('appointmentId')) {
      this.db.exec('ALTER TABLE dock_checkins ADD COLUMN appointmentId INTEGER');
    }

    // Migration: Add performance tracking columns if they don't exist
    try {
      const columns = this.db.pragma('table_info(dock_checkins)') as any[];
      const columnNames = columns.map(c => c.name);
      
      if (!columnNames.includes('actualPallets')) {
        console.log('Adding actualPallets column...');
        this.db.exec('ALTER TABLE dock_checkins ADD COLUMN actualPallets INTEGER');
      }
      if (!columnNames.includes('loadStartTime')) {
        console.log('Adding loadStartTime column...');
        this.db.exec('ALTER TABLE dock_checkins ADD COLUMN loadStartTime TEXT');
      }
      if (!columnNames.includes('loadEndTime')) {
        console.log('Adding loadEndTime column...');
        this.db.exec('ALTER TABLE dock_checkins ADD COLUMN loadEndTime TEXT');
      }
      if (!columnNames.includes('totalMinutes')) {
        console.log('Adding totalMinutes column...');
        this.db.exec('ALTER TABLE dock_checkins ADD COLUMN totalMinutes INTEGER');
      }
      if (!columnNames.includes('hasAppointment')) {
        console.log('Adding hasAppointment column...');
        this.db.exec('ALTER TABLE dock_checkins ADD COLUMN hasAppointment INTEGER DEFAULT 0');
      }
      
      // Migration: Add pickupNumber, customer, and carrier columns to appointments
      const appointmentColumns = this.db.pragma('table_info(appointments)') as any[];
      const appointmentColumnNames = appointmentColumns.map(c => c.name);
      
      if (!appointmentColumnNames.includes('pickupNumber')) {
        console.log('Adding pickupNumber column to appointments...');
        this.db.exec('ALTER TABLE appointments ADD COLUMN pickupNumber TEXT');
      }
      if (!appointmentColumnNames.includes('pickupNumber2')) {
        this.db.exec('ALTER TABLE appointments ADD COLUMN pickupNumber2 TEXT');
      }
      if (!appointmentColumnNames.includes('pickupNumber3')) {
        this.db.exec('ALTER TABLE appointments ADD COLUMN pickupNumber3 TEXT');
      }
      if (!appointmentColumnNames.includes('customer')) {
        console.log('Adding customer column to appointments...');
        this.db.exec('ALTER TABLE appointments ADD COLUMN customer TEXT');
      }
      if (!appointmentColumnNames.includes('carrier')) {
        console.log('Adding carrier column to appointments...');
        this.db.exec('ALTER TABLE appointments ADD COLUMN carrier TEXT');
      }
      if (!appointmentColumnNames.includes('confirmationNumber')) {
        console.log('Adding confirmationNumber column to appointments...');
        this.db.exec('ALTER TABLE appointments ADD COLUMN confirmationNumber TEXT');
      }
      this.db.exec(`
        UPDATE appointments
        SET confirmationNumber = 'APPT-' || replace(appointmentDate, '-', '') || '-' || printf('%06d', id)
        WHERE confirmationNumber IS NULL OR confirmationNumber = ''
      `);
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_confirmation ON appointments(confirmationNumber) WHERE confirmationNumber IS NOT NULL');
      
      // Migration: Add overtime tracking columns to labor_snapshots
      const laborColumns = this.db.pragma('table_info(labor_snapshots)') as any[];
      const laborColumnNames = laborColumns.map(c => c.name);
      
      if (!laborColumnNames.includes('warehouseOvertimeHours')) {
        console.log('Adding warehouseOvertimeHours column to labor_snapshots...');
        this.db.exec('ALTER TABLE labor_snapshots ADD COLUMN warehouseOvertimeHours REAL DEFAULT 0');
      }
      if (!laborColumnNames.includes('productionOvertimeHours')) {
        console.log('Adding productionOvertimeHours column to labor_snapshots...');
        this.db.exec('ALTER TABLE labor_snapshots ADD COLUMN productionOvertimeHours REAL DEFAULT 0');
      }

      // Migration: Add verification attestation columns for production and dock forms
      const productionVerificationColumns = this.db.pragma('table_info(production_order_verifications)') as any[];
      const productionVerificationColumnNames = productionVerificationColumns.map(c => c.name);

      if (!productionVerificationColumnNames.includes('famousTransactionsVerified')) {
        console.log('Adding famousTransactionsVerified column to production_order_verifications...');
        this.db.exec('ALTER TABLE production_order_verifications ADD COLUMN famousTransactionsVerified INTEGER NOT NULL DEFAULT 0');
      }
      if (!productionVerificationColumnNames.includes('documentationReviewedSignedUploadedAndEmailed')) {
        console.log('Adding documentationReviewedSignedUploadedAndEmailed column to production_order_verifications...');
        this.db.exec('ALTER TABLE production_order_verifications ADD COLUMN documentationReviewedSignedUploadedAndEmailed INTEGER NOT NULL DEFAULT 0');
      }

      const outboundVerificationColumns = this.db.pragma('table_info(outbound_checkin_verifications)') as any[];
      const outboundVerificationColumnNames = outboundVerificationColumns.map(c => c.name);

      if (!outboundVerificationColumnNames.includes('famousTransactionsVerified')) {
        console.log('Adding famousTransactionsVerified column to outbound_checkin_verifications...');
        this.db.exec('ALTER TABLE outbound_checkin_verifications ADD COLUMN famousTransactionsVerified INTEGER NOT NULL DEFAULT 0');
      }
      if (!outboundVerificationColumnNames.includes('documentationReviewedSignedUploadedAndEmailed')) {
        console.log('Adding documentationReviewedSignedUploadedAndEmailed column to outbound_checkin_verifications...');
        this.db.exec('ALTER TABLE outbound_checkin_verifications ADD COLUMN documentationReviewedSignedUploadedAndEmailed INTEGER NOT NULL DEFAULT 0');
      }

      // Migration: Add role column to executives for older local databases
      const executiveColumns = this.db.pragma('table_info(executives)') as any[];
      const executiveColumnNames = executiveColumns.map(c => c.name);

      if (!executiveColumnNames.includes('role')) {
        console.log('Adding role column to executives...');
        this.db.exec("ALTER TABLE executives ADD COLUMN role TEXT NOT NULL DEFAULT 'manager'");
      }

      // Migration: Backfill historical dock timing fields so Dock History has start/end for closed records.
      this.db.exec(`
        UPDATE dock_checkins
        SET
          loadStartTime = COALESCE(loadStartTime, statusStartTime, createdAt),
          loadEndTime = COALESCE(loadEndTime, closedAt, updatedAt),
          totalMinutes = COALESCE(
            totalMinutes,
            MAX(
              0,
              CAST(
                (julianday(COALESCE(loadEndTime, closedAt, updatedAt)) - julianday(COALESCE(loadStartTime, statusStartTime, createdAt))) * 1440
                AS INTEGER
              )
            )
          )
        WHERE closedAt IS NOT NULL
          AND (loadStartTime IS NULL OR loadEndTime IS NULL OR totalMinutes IS NULL);
      `);
      
      // Migration: Remove NOT NULL constraint from doorId to support parked trucks
      const doorIdColumn = columns.find(c => c.name === 'doorId');
      if (doorIdColumn && doorIdColumn.notnull === 1) {
        console.log('Migrating dock_checkins to allow NULL doorId for parked trucks...');
        
        // SQLite requires recreating the table to remove NOT NULL constraint
        this.db.exec(`
          -- Create temporary table with new schema
          CREATE TABLE dock_checkins_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            inboundOutbound TEXT NOT NULL,
            company TEXT NOT NULL,
            driverName TEXT NOT NULL,
            pickupNumber TEXT NOT NULL,
            pallets INTEGER NOT NULL,
            actualPallets INTEGER,
            commodity TEXT NOT NULL,
            forkliftDriver TEXT NOT NULL,
            checker TEXT NOT NULL,
            plateNumber TEXT NOT NULL,
            phoneNumber TEXT NOT NULL,
            doorId INTEGER,
            status TEXT NOT NULL,
            statusStartTime TEXT NOT NULL,
            loadStartTime TEXT,
            loadEndTime TEXT,
            totalMinutes INTEGER,
            createdAt TEXT NOT NULL,
            updatedAt TEXT NOT NULL,
            closedAt TEXT,
            clientRequestId TEXT NOT NULL UNIQUE,
            FOREIGN KEY (doorId) REFERENCES dock_doors(doorId)
          );
          
          -- Copy data
          INSERT INTO dock_checkins_new SELECT * FROM dock_checkins;
          
          -- Drop old table
          DROP TABLE dock_checkins;
          
          -- Rename new table
          ALTER TABLE dock_checkins_new RENAME TO dock_checkins;
          
          -- Recreate indexes
          CREATE INDEX IF NOT EXISTS idx_checkins_door ON dock_checkins(doorId);
          CREATE INDEX IF NOT EXISTS idx_checkins_status ON dock_checkins(status);
          CREATE INDEX IF NOT EXISTS idx_checkins_created ON dock_checkins(createdAt);
        `);
        
        console.log('✅ Migration completed: doorId now allows NULL');
      }
    } catch (err) {
      console.error('Migration error:', err);
    }

    // Migration: Add countryOfOrigin column to work_orders if it doesn't exist
    try {
      const workOrderColumns = this.db.pragma('table_info(work_orders)') as any[];
      const workOrderColumnNames = workOrderColumns.map(c => c.name);
      
      if (!workOrderColumnNames.includes('countryOfOrigin')) {
        console.log('Adding countryOfOrigin column to work_orders...');
        this.db.exec('ALTER TABLE work_orders ADD COLUMN countryOfOrigin TEXT');
      }

      if (!workOrderColumnNames.includes('plannedRunRate')) {
        console.log('Adding plannedRunRate column to work_orders...');
        this.db.exec('ALTER TABLE work_orders ADD COLUMN plannedRunRate REAL');
      }
      if (!workOrderColumnNames.includes('estimatedCompletionTime')) {
        this.db.exec('ALTER TABLE work_orders ADD COLUMN estimatedCompletionTime TEXT');
      }
    } catch (err) {
      console.error('Migration error for work_orders:', err);
    }

    // Seed dock doors if empty
    const doorCount = this.db.prepare('SELECT COUNT(*) as count FROM dock_doors').get() as { count: number };
    if (doorCount.count === 0) {
      const now = getLocalISOString();
      const insertDoor = this.db.prepare(`
        INSERT INTO dock_doors (doorId, status, currentCheckinId, statusStartTime, updatedAt)
        VALUES (?, 'Open', NULL, ?, ?)
      `);

      const insertMany = this.db.transaction(() => {
        for (let i = 1; i <= 39; i++) {
          insertDoor.run(i, now, now);
        }
      });

      insertMany();
      console.log('✓ Initialized 39 dock doors');
    }

    // Seed executives if empty
    const execCount = this.db.prepare('SELECT COUNT(*) as count FROM executives').get() as { count: number };
    if (execCount.count === 0) {
      const now = getLocalISOString();
      const executives = [
        { name: 'Phil Sr', pin: '14723', role: 'executive' },
        { name: 'Tyler', pin: '28591', role: 'executive' },
        { name: 'Phil Jr', pin: '36847', role: 'executive' },
        { name: 'Julia', pin: '45129', role: 'executive' },
        { name: 'Michelle', pin: '57263', role: 'manager' },
        { name: 'Izzy', pin: '69384', role: 'executive' },
        { name: 'John', pin: '78420', role: 'executive' },
        { name: 'Ryan', pin: '34090', role: 'executive' },
        { name: 'Victor Roman', pin: '86214', role: 'manager' },
        { name: 'Erasmo Sanchez', pin: '97531', role: 'manager' },
        { name: 'NJ Ship Receive', pin: '82147', role: 'manager' },
        { name: 'Sal', pin: '91356', role: 'manager' },
        { name: 'Jacob', pin: '53782', role: 'manager' }
      ];

      const insertExec = this.db.prepare(`
        INSERT INTO executives (name, pin, role, isActive, createdAt, updatedAt)
        VALUES (?, ?, ?, 1, ?, ?)
      `);

      const insertExecs = this.db.transaction(() => {
        for (const exec of executives) {
          insertExec.run(exec.name, exec.pin, exec.role, now, now);
        }
      });

      insertExecs();
      console.log('✓ Initialized 13 users with PINs (10 executives + 3 managers)');
    }

    // Ensure required executive users exist on existing desktop databases without re-seeding.
    const now = getLocalISOString();
    const ensureExecutives = [
      { name: 'Victor Roman', pin: '86214', role: 'manager' },
      { name: 'Erasmo Sanchez', pin: '97531', role: 'manager' }
    ];

    const upsertExec = this.db.prepare(`
      INSERT INTO executives (name, pin, role, isActive, createdAt, updatedAt)
      VALUES (?, ?, ?, 1, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        pin = excluded.pin,
        role = excluded.role,
        isActive = 1,
        updatedAt = excluded.updatedAt
    `);

    for (const exec of ensureExecutives) {
      upsertExec.run(exec.name, exec.pin, exec.role, now, now);
    }

    // Migration: add isActive to executives if missing (older local DBs)
    const execColumns = this.db.pragma('table_info(executives)') as any[];
    const execColumnNames = execColumns.map((c: any) => String(c.name));
    if (!execColumnNames.includes('isActive')) {
      this.db.exec('ALTER TABLE executives ADD COLUMN isActive INTEGER DEFAULT 1');
      this.db.exec('UPDATE executives SET isActive = 1 WHERE isActive IS NULL');
    }

    const kioskEmployeeColumns = this.db.pragma('table_info(kiosk_employees)') as any[];
    const kioskEmployeeColumnNames = kioskEmployeeColumns.map((column) => String(column.name));
    if (!kioskEmployeeColumnNames.includes('isActive')) {
      this.db.exec('ALTER TABLE kiosk_employees ADD COLUMN isActive INTEGER NOT NULL DEFAULT 1');
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_kiosk_employees_active ON kiosk_employees(isActive)');
    }

    this.db.prepare('UPDATE kiosk_employees SET isActive = 1 WHERE isActive IS NULL').run();

    migrateProductionLineScanDepartments(this.db);

    const kioskEmployeeCount = this.db.prepare('SELECT COUNT(*) as count FROM kiosk_employees').get() as { count: number };
    if (kioskEmployeeCount.count === 0) {
      const insertEmployee = this.db.prepare(`
        INSERT INTO kiosk_employees (department, employeeId, employeeName, badgeCode, isActive, createdBy, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertEmployees = this.db.transaction(() => {
        for (const employee of DEFAULT_KIOSK_EMPLOYEES) {
          insertEmployee.run(
            employee.department,
            employee.employeeId,
            employee.employeeName,
            employee.badgeCode || employee.employeeId,
            1,
            'System',
            now,
            now,
          );
        }
      });

      insertEmployees();
      console.log(`✓ Seeded ${DEFAULT_KIOSK_EMPLOYEES.length} kiosk employees`);
    }
  }

  // ==================== DOCK OPERATIONS ====================

  getAllDoors(): DockDoor[] {
    return this.db.prepare(`
      SELECT * FROM dock_doors ORDER BY doorId
    `).all() as DockDoor[];
  }

  getDoorWithCheckin(doorId: number): DockDoorWithCheckin | null {
    const door = this.db.prepare('SELECT * FROM dock_doors WHERE doorId = ?').get(doorId) as DockDoor | undefined;
    if (!door) return null;

    let checkin: DockCheckin | null = null;
    if (door.currentCheckinId) {
      checkin = this.db.prepare('SELECT * FROM dock_checkins WHERE id = ?').get(door.currentCheckinId) as DockCheckin | undefined || null;
    }

    return { ...door, checkin };
  }

  getAllDoorsWithCheckins(): DockDoorWithCheckin[] {
    const doors = this.getAllDoors();
    return doors.map(door => {
      let checkin: DockCheckin | null = null;
      if (door.currentCheckinId) {
        checkin = this.db.prepare('SELECT * FROM dock_checkins WHERE id = ?').get(door.currentCheckinId) as DockCheckin | undefined || null;
      }
      return { ...door, checkin };
    });
  }

  createCheckin(data: CreateCheckinRequest): DockDoorWithCheckin {
    const sanitizedPlannedPallets = this.sanitizePalletCount(data.pallets, 'pallets');
    const now = getLocalISOString();

    // Check idempotency first
    const existing = this.db.prepare('SELECT * FROM dock_checkins WHERE clientRequestId = ?').get(data.clientRequestId);
    if (existing) {
      // If doorId is null (parked/offline), return a minimal structure
      if (data.doorId === null) {
        return { checkin: existing } as any;
      }
      return this.getDoorWithCheckin(data.doorId)!;
    }

    // Handle parked/offline trucks without door assignment
    if (data.doorId === null) {
      const shouldSetLoadStartTime = data.status === 'Checked In' || data.status === 'Loading' || data.status === 'Offload';
      
      let checkinId: number;
      if (shouldSetLoadStartTime) {
        const result = this.db.prepare(`
          INSERT INTO dock_checkins (
            inboundOutbound, company, driverName, pickupNumber, pallets,
            commodity, forkliftDriver, checker, plateNumber, phoneNumber,
            doorId, status, statusStartTime, loadStartTime, createdAt, updatedAt, clientRequestId, hasAppointment, appointmentId
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          data.inboundOutbound,
          data.company,
          data.driverName,
          data.pickupNumber,
          sanitizedPlannedPallets,
          data.commodity,
          data.forkliftDriver,
          data.checker,
          data.plateNumber,
          data.phoneNumber,
          null, // doorId
          data.status,
          now,
          now, // loadStartTime
          now,
          now,
          data.clientRequestId,
          data.hasAppointment ? 1 : 0,
          data.appointmentId || null
        );
        checkinId = result.lastInsertRowid as number;
      } else {
        const result = this.db.prepare(`
          INSERT INTO dock_checkins (
            inboundOutbound, company, driverName, pickupNumber, pallets,
            commodity, forkliftDriver, checker, plateNumber, phoneNumber,
            doorId, status, statusStartTime, createdAt, updatedAt, clientRequestId, hasAppointment, appointmentId
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          data.inboundOutbound,
          data.company,
          data.driverName,
          data.pickupNumber,
          sanitizedPlannedPallets,
          data.commodity,
          data.forkliftDriver,
          data.checker,
          data.plateNumber,
          data.phoneNumber,
          null, // doorId
          data.status,
          now,
          now,
          now,
          data.clientRequestId,
          data.hasAppointment ? 1 : 0,
          data.appointmentId || null
        );
        checkinId = result.lastInsertRowid as number;
      }

      // Return the newly created checkin (no door involved)
      const newCheckin = this.db.prepare('SELECT * FROM dock_checkins WHERE id = ?').get(checkinId) as DockCheckin;
      return { checkin: newCheckin } as any;
    }

    // Check if door is available
    const door = this.db.prepare('SELECT * FROM dock_doors WHERE doorId = ?').get(data.doorId) as DockDoor;
    if (!door) {
      throw new Error(`Door ${data.doorId} not found`);
    }
    if (door.currentCheckinId !== null) {
      throw new Error(`Door ${data.doorId} is already occupied`);
    }

    const transaction = this.db.transaction(() => {
      // Determine if we should set loadStartTime based on initial status
      const shouldSetLoadStartTime = data.status === 'Checked In' || data.status === 'Loading' || data.status === 'Offload';
      
      // Insert checkin with loadStartTime if status is Loading/Offload
      if (shouldSetLoadStartTime) {
        console.log('✅ Setting initial loadStartTime for new checkin with status:', data.status);
        const result = this.db.prepare(`
          INSERT INTO dock_checkins (
            inboundOutbound, company, driverName, pickupNumber, pallets,
            commodity, forkliftDriver, checker, plateNumber, phoneNumber,
            doorId, status, statusStartTime, loadStartTime, createdAt, updatedAt, clientRequestId, hasAppointment, appointmentId
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          data.inboundOutbound,
          data.company,
          data.driverName,
          data.pickupNumber,
          sanitizedPlannedPallets,
          data.commodity,
          data.forkliftDriver,
          data.checker,
          data.plateNumber,
          data.phoneNumber,
          data.doorId,
          data.status,
          now,
          now, // loadStartTime = now
          now,
          now,
          data.clientRequestId,
          data.hasAppointment ? 1 : 0,
          data.appointmentId || null
        );
        var checkinId = result.lastInsertRowid as number;
      } else {
        // Insert checkin without loadStartTime
        const result = this.db.prepare(`
          INSERT INTO dock_checkins (
            inboundOutbound, company, driverName, pickupNumber, pallets,
            commodity, forkliftDriver, checker, plateNumber, phoneNumber,
            doorId, status, statusStartTime, createdAt, updatedAt, clientRequestId, hasAppointment, appointmentId
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          data.inboundOutbound,
          data.company,
          data.driverName,
          data.pickupNumber,
          sanitizedPlannedPallets,
          data.commodity,
          data.forkliftDriver,
          data.checker,
          data.plateNumber,
          data.phoneNumber,
          data.doorId,
          data.status,
          now,
          now,
          now,
          data.clientRequestId,
          data.hasAppointment ? 1 : 0,
          data.appointmentId || null
        );
        var checkinId = result.lastInsertRowid as number;
      }

      // Calculate elapsed time from previous status
      const elapsedSeconds = Math.floor((new Date(now).getTime() - new Date(door.statusStartTime).getTime()) / 1000);

      // Update door
      this.db.prepare(`
        UPDATE dock_doors
        SET status = ?, currentCheckinId = ?, statusStartTime = ?, updatedAt = ?
        WHERE doorId = ?
      `).run(data.status, checkinId, now, now, data.doorId);

      // Log event
      this.db.prepare(`
        INSERT INTO dock_events (doorId, checkinId, oldStatus, newStatus, eventTime, elapsedSeconds, updatedBy, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(data.doorId, checkinId, door.status, data.status, now, elapsedSeconds, 'System', 'Driver checked in');
    });

    transaction();

    return this.getDoorWithCheckin(data.doorId)!;
  }

  updateDoorStatus(data: UpdateDoorStatusRequest): DockDoorWithCheckin {
    const now = getLocalISOString();
    const door = this.db.prepare('SELECT * FROM dock_doors WHERE doorId = ?').get(data.doorId) as DockDoor;

    if (!door) {
      throw new Error(`Door ${data.doorId} not found`);
    }

    const elapsedSeconds = Math.floor((new Date(now).getTime() - new Date(door.statusStartTime).getTime()) / 1000);

    console.log('🔄 Updating door status:', {
      doorId: data.doorId,
      oldStatus: door.status,
      newStatus: data.newStatus,
      checkinId: door.currentCheckinId
    });

    const transaction = this.db.transaction(() => {
      // Update door
      this.db.prepare(`
        UPDATE dock_doors
        SET status = ?, statusStartTime = ?, updatedAt = ?
        WHERE doorId = ?
      `).run(data.newStatus, now, now, data.doorId);

      // Update checkin if exists
      if (door.currentCheckinId) {
        this.db.prepare(`
          UPDATE dock_checkins
          SET status = ?, statusStartTime = ?, updatedAt = ?
          WHERE id = ?
        `).run(data.newStatus, now, now, door.currentCheckinId);
        
        // Mark load start time if status is Loading or Offload
        if (data.newStatus === 'Checked In' || data.newStatus === 'Loading' || data.newStatus === 'Offload') {
          const checkin = this.db.prepare('SELECT * FROM dock_checkins WHERE id = ?').get(door.currentCheckinId) as any;
          if (!checkin.loadStartTime) {
            console.log('✅ Setting loadStartTime for checkin', door.currentCheckinId, 'at', now);
            this.db.prepare(`
              UPDATE dock_checkins
              SET loadStartTime = ?
              WHERE id = ?
            `).run(now, door.currentCheckinId);
          } else {
            console.log('ℹ️ loadStartTime already set for checkin', door.currentCheckinId);
          }
        }
      }

      // Log event
      this.db.prepare(`
        INSERT INTO dock_events (doorId, checkinId, oldStatus, newStatus, eventTime, elapsedSeconds, updatedBy, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(data.doorId, door.currentCheckinId, door.status, data.newStatus, now, elapsedSeconds, data.updatedBy, data.note || null);
    });

    transaction();

    return this.getDoorWithCheckin(data.doorId)!;
  }

  clearDoor(data: ClearDoorRequest): DockDoorWithCheckin {
    let sanitizedActualPallets: number | undefined;
    try {
      sanitizedActualPallets = this.sanitizePalletCount(data.actualPallets, 'actualPallets', DatabaseService.MAX_REASONABLE_TRUCK_PALLETS);
    } catch (error) {
      console.warn('Invalid actualPallets on clearDoor; falling back to safe pallet value.', {
        doorId: data.doorId,
        actualPallets: data.actualPallets,
      });
      sanitizedActualPallets = undefined;
    }
    const now = getLocalISOString();
    const door = this.db.prepare('SELECT * FROM dock_doors WHERE doorId = ?').get(data.doorId) as DockDoor;

    if (!door) {
      throw new Error(`Door ${data.doorId} not found`);
    }

    const elapsedSeconds = Math.floor((new Date(now).getTime() - new Date(door.statusStartTime).getTime()) / 1000);

    const transaction = this.db.transaction(() => {
      // Close checkin if exists and record performance metrics
      if (door.currentCheckinId) {
        const checkin = this.db.prepare('SELECT * FROM dock_checkins WHERE id = ?').get(door.currentCheckinId) as any;
        const effectiveActualPallets = this.getSafePalletCount(
          sanitizedActualPallets,
          checkin.pallets,
          DatabaseService.MAX_REASONABLE_TRUCK_PALLETS
        );
        
        console.log('Clearing door - Checkin data:', {
          id: checkin.id,
          loadStartTime: checkin.loadStartTime,
          actualPallets: sanitizedActualPallets,
          expectedPallets: checkin.pallets
        });
        
        const effectiveLoadStartTime = checkin.loadStartTime || checkin.statusStartTime || checkin.createdAt || now;
        const loadEndTime = now;
        const startMs = new Date(effectiveLoadStartTime).getTime();
        const endMs = new Date(loadEndTime).getTime();
        const totalMinutes = Math.max(0, Math.round((endMs - startMs) / 60000));
          
        console.log('🔍 Calculated performance:', {
          startTime: effectiveLoadStartTime,
          endTime: loadEndTime,
          startMs,
          endMs,
          diffMs: endMs - startMs,
          totalMinutes,
          actualPallets: effectiveActualPallets,
          checkinId: door.currentCheckinId
        });

        const updateResult = this.db.prepare(`
          UPDATE dock_checkins
          SET closedAt = ?, updatedAt = ?, actualPallets = ?, loadStartTime = COALESCE(loadStartTime, ?), loadEndTime = ?, totalMinutes = ?
          WHERE id = ?
        `).run(now, now, effectiveActualPallets, effectiveLoadStartTime, loadEndTime, totalMinutes, door.currentCheckinId);

        console.log('✅ UPDATE result:', updateResult);

        // Verify the update
        const verify = this.db.prepare('SELECT loadStartTime, totalMinutes, actualPallets, loadEndTime FROM dock_checkins WHERE id = ?').get(door.currentCheckinId);
        console.log('✅ Verified data after update:', verify);
      }

      // Update door to Open
      this.db.prepare(`
        UPDATE dock_doors
        SET status = 'Open', currentCheckinId = NULL, statusStartTime = ?, updatedAt = ?
        WHERE doorId = ?
      `).run(now, now, data.doorId);

      // Log event
      this.db.prepare(`
        INSERT INTO dock_events (doorId, checkinId, oldStatus, newStatus, eventTime, elapsedSeconds, updatedBy, note)
        VALUES (?, ?, ?, 'Open', ?, ?, ?, 'Door cleared')
      `).run(data.doorId, door.currentCheckinId, door.status, now, elapsedSeconds, data.updatedBy);
    });

    transaction();

    return this.getDoorWithCheckin(data.doorId)!;
  }

  // ==================== DOCK HISTORY ====================

  getDockEvents(filters?: {
    startDate?: string;
    endDate?: string;
    doorId?: number;
    status?: DoorStatus;
  }): DockEvent[] {
    let query = `
      SELECT 
        e.*,
        c.company,
        c.driverName,
        c.pickupNumber,
        c.inboundOutbound as type,
        c.pallets,
        c.actualPallets,
        c.forkliftDriver,
        c.checker,
        COALESCE(c.loadStartTime, c.statusStartTime, c.createdAt, e.eventTime) as loadStartTime,
        COALESCE(c.loadEndTime, c.closedAt, e.eventTime) as loadEndTime
      FROM dock_events e
      LEFT JOIN dock_checkins c ON e.checkinId = c.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (filters?.startDate) {
      query += ' AND e.eventTime >= ?';
      params.push(filters.startDate);
    }

    if (filters?.endDate) {
      query += ' AND e.eventTime <= ?';
      params.push(filters.endDate);
    }

    if (filters?.doorId) {
      query += ' AND e.doorId = ?';
      params.push(filters.doorId);
    }

    if (filters?.status) {
      query += ' AND e.newStatus = ?';
      params.push(filters.status);
    }

    query += ' ORDER BY e.eventTime DESC LIMIT 10000';

    return this.db.prepare(query).all(...params) as DockEvent[];
  }

  getActiveCheckins(): DockCheckin[] {
    return this.db.prepare(`
      SELECT * FROM dock_checkins 
      WHERE closedAt IS NULL 
      ORDER BY createdAt DESC
    `).all() as DockCheckin[];
  }

  getAllCheckins(filters?: {
    startDate?: string;
    endDate?: string;
    doorId?: number;
    company?: string;
    driverName?: string;
    pickupNumber?: string;
    type?: string;
    includeActive?: boolean;
  }): DockCheckin[] {
    let query = 'SELECT * FROM dock_checkins WHERE 1=1';
    const params: any[] = [];

    if (filters?.startDate) {
      query += ' AND createdAt >= ?';
      params.push(filters.startDate);
    }

    if (filters?.endDate) {
      query += ' AND createdAt <= ?';
      params.push(filters.endDate);
    }

    if (filters?.doorId) {
      query += ' AND doorId = ?';
      params.push(filters.doorId);
    }

    if (filters?.company) {
      query += ' AND company LIKE ?';
      params.push(`%${filters.company}%`);
    }

    if (filters?.driverName) {
      query += ' AND driverName LIKE ?';
      params.push(`%${filters.driverName}%`);
    }

    if (filters?.pickupNumber) {
      query += ' AND pickupNumber LIKE ?';
      params.push(`%${filters.pickupNumber}%`);
    }

    if (filters?.type) {
      query += ' AND inboundOutbound = ?';
      params.push(filters.type);
    }

    if (filters?.includeActive === false) {
      query += ' AND closedAt IS NOT NULL';
    }

    query += ' ORDER BY createdAt DESC';

    return this.db.prepare(query).all(...params) as DockCheckin[];
  }

  async listContainerForecasts(filters?: { vessel?: string; location?: string; releaseStatus?: string; search?: string }): Promise<any[]> {
    let query = 'SELECT * FROM container_forecasts WHERE 1=1';
    const params: any[] = [];
    if (filters?.vessel) { query += ' AND vessel = ?'; params.push(filters.vessel); }
    if (filters?.location) { query += ' AND dropOffLocation = ?'; params.push(filters.location); }
    if (filters?.releaseStatus) { query += ' AND releaseStatus = ?'; params.push(filters.releaseStatus); }
    if (filters?.search) {
      query += ' AND (vessel LIKE ? OR containerNumber LIKE ? OR chassis LIKE ? OR pickupNumber LIKE ? OR dropOffLocation LIKE ? OR releaseStatus LIKE ?)';
      const like = `%${filters.search}%`;
      params.push(like, like, like, like, like, like);
    }
    query += ' ORDER BY vesselEta ASC, vessel ASC, containerNumber ASC';
    return this.db.prepare(query).all(...params) as any[];
  }

  async getContainerForecastSummary(filters?: { startDate?: string; endDate?: string }): Promise<any[]> {
    let query = `SELECT vessel, dropOffLocation, COUNT(*) AS containerCount,
      SUM(CASE WHEN releaseStatus = 'Released' THEN 1 ELSE 0 END) AS releasedCount,
      SUM(CASE WHEN overweightPermit = 1 THEN 1 ELSE 0 END) AS overweightCount
      FROM container_forecasts WHERE 1=1`;
    const params: any[] = [];
    if (filters?.startDate) { query += ' AND vesselEta >= ?'; params.push(filters.startDate); }
    if (filters?.endDate) { query += ' AND vesselEta <= ?'; params.push(filters.endDate); }
    query += ' GROUP BY vessel, dropOffLocation ORDER BY vessel ASC, dropOffLocation ASC';
    return this.db.prepare(query).all(...params) as any[];
  }

  async createContainerForecast(data: any, actor: string): Promise<any> {
    const vessel = String(data.vessel || '').trim();
    const containerNumber = String(data.containerNumber || '').trim().toUpperCase();
    const dropOffLocation = String(data.dropOffLocation || '').trim();
    if (!vessel || !containerNumber || !dropOffLocation) throw new Error('Vessel, full container number, and drop-off location are required.');
    const now = getLocalISOString();
    const result = this.db.prepare(`INSERT INTO container_forecasts (
      steamshipLine, vessel, containerNumber, customer, commodity, carrier, carrierType, chassis, weight, addonCharge, overweightPermit,
      permitNumber, ndNtNumber, rateconNumber, rateAmount, pickupNumber, pickupScac, driverLoad, portAppointmentNumber,
      deliveryEta, dropOffLocation, emptyReturnDate, emptyLastFreeDay, fullPickupLastFreeDay, emptyReturnDriver, vesselEta,
      releaseStatus, dispatchStatus, tirDocumentFile, deliveryOrderFile, notes, createdBy, updatedBy, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      data.steamshipLine || null, vessel, containerNumber, data.customer || null, data.commodity || null, data.carrier || null,
      data.carrierType || null,
      data.chassis || null, data.weight ?? null, data.addonCharge ?? null, data.overweightPermit ? 1 : 0,
      data.permitNumber || null, data.ndNtNumber || null, data.rateconNumber || null, data.rateAmount ?? null,
      data.pickupNumber || null, data.pickupScac || null, data.driverLoad || null, data.portAppointmentNumber || null,
      data.deliveryEta || null, dropOffLocation, data.emptyReturnDate || null, data.emptyLastFreeDay || null,
      data.fullPickupLastFreeDay || null, data.emptyReturnDriver || null, data.vesselEta || null,
      data.releaseStatus || 'Pending', data.dispatchStatus || 'Pending', data.tirDocumentFile || null,
      data.deliveryOrderFile || null, data.notes || null, actor, actor, now, now,
    );
    return this.db.prepare('SELECT * FROM container_forecasts WHERE id = ?').get(result.lastInsertRowid);
  }

  async updateContainerForecast(id: number, data: any, actor: string): Promise<any> {
    const columns: Record<string, string> = {
      steamshipLine: 'steamshipLine', vessel: 'vessel', containerNumber: 'containerNumber', customer: 'customer',
      commodity: 'commodity', carrier: 'carrier', carrierType: 'carrierType', chassis: 'chassis', weight: 'weight', addonCharge: 'addonCharge',
      overweightPermit: 'overweightPermit', permitNumber: 'permitNumber', ndNtNumber: 'ndNtNumber',
      rateconNumber: 'rateconNumber', rateAmount: 'rateAmount', pickupNumber: 'pickupNumber', pickupScac: 'pickupScac',
      driverLoad: 'driverLoad', portAppointmentNumber: 'portAppointmentNumber', deliveryEta: 'deliveryEta',
      dropOffLocation: 'dropOffLocation', emptyReturnDate: 'emptyReturnDate', emptyLastFreeDay: 'emptyLastFreeDay',
      fullPickupLastFreeDay: 'fullPickupLastFreeDay', emptyReturnDriver: 'emptyReturnDriver',
      vesselEta: 'vesselEta', releaseStatus: 'releaseStatus', dispatchStatus: 'dispatchStatus',
      tirDocumentFile: 'tirDocumentFile', deliveryOrderFile: 'deliveryOrderFile', notes: 'notes',
    };
    const fields: string[] = [];
    const values: any[] = [];
    for (const [key, column] of Object.entries(columns)) {
      if (data[key] === undefined) continue;
      fields.push(`${column} = ?`);
      values.push(key === 'overweightPermit' ? (data[key] ? 1 : 0) : (data[key] === '' ? null : data[key]));
    }
    if (data.vessel !== undefined && !String(data.vessel).trim()) throw new Error('Vessel is required.');
    if (data.containerNumber !== undefined && !String(data.containerNumber).trim()) throw new Error('Full container number is required.');
    if (data.dropOffLocation !== undefined && !String(data.dropOffLocation).trim()) throw new Error('Drop-off location is required.');
    if (!fields.length) throw new Error('No forecast changes supplied.');
    const now = getLocalISOString();
    fields.push('updatedBy = ?', 'updatedAt = ?');
    values.push(actor, now, id);
    this.db.prepare(`UPDATE container_forecasts SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    return this.db.prepare('SELECT * FROM container_forecasts WHERE id = ?').get(id) || null;
  }

  async deleteContainerForecast(id: number): Promise<boolean> {
    return this.db.prepare('DELETE FROM container_forecasts WHERE id = ?').run(id).changes > 0;
  }

  createExtraServiceEntry(data: {
    serviceDate: string;
    serviceType: string;
    unitType: string;
    quantity: number;
    workerCount: number;
    totalRevenue: number;
    notes?: string;
    capturedBy?: string;
  }): any {
    const now = getLocalISOString();

    const result = this.db.prepare(`
      INSERT INTO extra_service_entries (
        serviceDate, serviceType, unitType, quantity, workerCount, totalRevenue, notes, capturedBy, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      data.serviceDate,
      data.serviceType,
      data.unitType,
      data.quantity,
      data.workerCount,
      data.totalRevenue,
      data.notes || null,
      data.capturedBy || null,
      now,
      now
    );

    return this.db.prepare('SELECT * FROM extra_service_entries WHERE id = ?').get(result.lastInsertRowid);
  }

  getExtraServiceEntries(filters?: {
    date?: string;
    startDate?: string;
    endDate?: string;
  }): any[] {
    let query = 'SELECT * FROM extra_service_entries WHERE 1=1';
    const params: any[] = [];

    if (filters?.date) {
      query += ' AND serviceDate = ?';
      params.push(filters.date);
    } else {
      if (filters?.startDate) {
        query += ' AND serviceDate >= ?';
        params.push(filters.startDate);
      }
      if (filters?.endDate) {
        query += ' AND serviceDate <= ?';
        params.push(filters.endDate);
      }
    }

    query += ' ORDER BY createdAt DESC';

    return this.db.prepare(query).all(...params);
  }

  // ==================== PRODUCTION ====================

  createProductionEntry(data: CreateProductionEntryRequest): ProductionEntry {
    const now = getLocalISOString();

    const result = this.db.prepare(`
      INSERT INTO production_entries (
        date, shift, lineNumber, laborHours, laborRate, pallets, cases, scrapCases, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      data.date,
      data.shift,
      data.lineNumber,
      data.laborHours,
      data.laborRate,
      data.pallets,
      data.cases,
      data.scrapCases,
      now
    );

    return this.db.prepare('SELECT * FROM production_entries WHERE id = ?').get(result.lastInsertRowid) as ProductionEntry;
  }

  getProductionEntries(filters?: {
    startDate?: string;
    endDate?: string;
    shift?: string;
    lineNumber?: number;
  }): ProductionEntry[] {
    let query = 'SELECT * FROM production_entries WHERE 1=1';
    const params: any[] = [];

    if (filters?.startDate) {
      query += ' AND date >= ?';
      params.push(filters.startDate);
    }

    if (filters?.endDate) {
      query += ' AND date <= ?';
      params.push(filters.endDate);
    }

    if (filters?.shift) {
      query += ' AND shift = ?';
      params.push(filters.shift);
    }

    if (filters?.lineNumber) {
      query += ' AND lineNumber = ?';
      params.push(filters.lineNumber);
    }

    query += ' ORDER BY date DESC, shift, lineNumber';

    return this.db.prepare(query).all(...params) as ProductionEntry[];
  }

  // ==================== APPOINTMENTS ====================

  createAppointment(data: {
    appointmentDate: string;
    appointmentTime: string;
    company: string;
    contactName: string;
    contactPhone: string;
    pickupNumber?: string;
    pickupNumber2?: string;
    pickupNumber3?: string;
    customer?: string;
    carrier?: string;
    type: 'Inbound' | 'Outbound';
    doorId?: number;
    pallets?: number;
    commodity?: string;
    notes?: string;
    status?: string;
  }) {
    const now = getLocalISOString();
    const result = this.db.prepare(`
      INSERT INTO appointments (
        appointmentDate, appointmentTime, company, contactName, contactPhone,
        pickupNumber, pickupNumber2, pickupNumber3, customer, carrier, type, doorId, pallets, commodity, notes, confirmationNumber, status, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      data.appointmentDate,
      data.appointmentTime,
      data.company,
      data.contactName,
      data.contactPhone,
      data.pickupNumber || null,
      data.pickupNumber2 || null,
      data.pickupNumber3 || null,
      data.customer || null,
      data.carrier || null,
      data.type,
      data.doorId || null,
      data.pallets || null,
      data.commodity || null,
      data.notes || null,
      null,
      data.status || 'Scheduled',
      now,
      now
    );

    const confirmationNumber = `APPT-${data.appointmentDate.replace(/-/g, '')}-${String(result.lastInsertRowid).padStart(6, '0')}`;
    this.db.prepare('UPDATE appointments SET confirmationNumber = ? WHERE id = ?').run(confirmationNumber, result.lastInsertRowid);

    return this.db.prepare('SELECT * FROM appointments WHERE id = ?').get(result.lastInsertRowid) as DockRequestAppointment;
  }

  getAppointments(filters?: {
    startDate?: string;
    endDate?: string;
    type?: string;
    status?: string;
  }) {
    let query = 'SELECT * FROM appointments WHERE 1=1';
    const params: any[] = [];

    if (filters?.startDate) {
      query += ' AND appointmentDate >= ?';
      params.push(filters.startDate);
    }

    if (filters?.endDate) {
      query += ' AND appointmentDate <= ?';
      params.push(filters.endDate);
    }

    if (filters?.type) {
      query += ' AND type = ?';
      params.push(filters.type);
    }

    if (filters?.status) {
      query += ' AND status = ?';
      params.push(filters.status);
    }

    query += ' ORDER BY appointmentDate, appointmentTime';

    return this.db.prepare(query).all(...params);
  }

  authenticateCustomerPortalCode(code: string): string | null {
    const account = this.db.prepare('SELECT customer FROM customer_portal_accounts WHERE pin = ? AND active = 1').get(String(code || '').trim()) as { customer?: string } | undefined;
    if (account?.customer) return account.customer;
    const starterAccounts: Record<string, string> = {
      '48273': 'Kings River', '59384': 'ESU', '61495': 'Vanguard', '72516': 'Sunkist', '83627': 'Fresh Taste',
      '94738': 'SAFCO', '15849': 'Four Star', '26951': 'SlingShot', '37162': 'Produce Depot', '48371': 'Buffalo Repack',
    };
    return starterAccounts[String(code || '').trim()] || null;
  }

  async saveDockCheckerUpload(filename: string, data: Buffer, mimeType: string) {
    await this.saveDispatchDocument(filename, data, mimeType);
  }

  async getDockCheckerUpload(filename: string) {
    return this.getDispatchDocument(filename);
  }

  async saveDispatchDocument(filename: string, data: Buffer, mimeType: string) {
    this.db.prepare(
      'INSERT INTO dock_checker_uploads (filename, data, mimeType, createdAt) VALUES (?, ?, ?, ?)'
    ).run(filename, data, mimeType, new Date().toISOString());
  }

  async getDispatchDocument(filename: string) {
    const row = this.db.prepare(
      'SELECT data, mimeType FROM dock_checker_uploads WHERE filename = ?'
    ).get(filename) as { data?: Buffer; mimeType?: string } | undefined;
    return row?.data ? { data: row.data, mimeType: row.mimeType || 'application/octet-stream' } : null;
  }

  async deleteDispatchDocument(filename: string) {
    this.db.prepare('DELETE FROM dock_checker_uploads WHERE filename = ?').run(filename);
  }

  createCustomerScheduleRequest(request: { customer: string; requestedDate: string; orderNumber: string; commodity: string; quantity: number; contactName?: string; contactEmail?: string; notes?: string }) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`INSERT INTO customer_schedule_requests (customer, requestedDate, orderNumber, commodity, quantity, contactName, contactEmail, notes, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(request.customer, request.requestedDate, request.orderNumber, request.commodity, request.quantity, request.contactName || null, request.contactEmail || null, request.notes || null, now, now);
    return { id: result.lastInsertRowid, status: 'Pending Review' };
  }

  getCustomerPortalAccounts() {
    return this.db.prepare('SELECT customer, pin, active, createdAt, updatedAt FROM customer_portal_accounts ORDER BY customer').all();
  }

  createCustomerPortalAccount(customer: string, pin: string) {
    const now = new Date().toISOString();
    this.db.prepare('INSERT INTO customer_portal_accounts (customer, pin, createdAt, updatedAt) VALUES (?, ?, ?, ?)').run(customer.trim(), pin.trim(), now, now);
    return { customer: customer.trim(), pin: pin.trim(), active: true };
  }

  updateCustomerPortalAccount(customer: string, data: { pin?: string; active?: boolean }) {
    const fields: string[] = [];
    const params: any[] = [];
    if (data.pin !== undefined) { fields.push('pin = ?'); params.push(data.pin.trim()); }
    if (data.active !== undefined) { fields.push('active = ?'); params.push(data.active ? 1 : 0); }
    if (!fields.length) throw new Error('No account changes supplied.');
    fields.push('updatedAt = ?'); params.push(new Date().toISOString(), customer.trim());
    this.db.prepare(`UPDATE customer_portal_accounts SET ${fields.join(', ')} WHERE customer = ?`).run(...params);
    return this.db.prepare('SELECT customer, pin, active, createdAt, updatedAt FROM customer_portal_accounts WHERE customer = ?').get(customer.trim());
  }

  updateAppointment(id: number, data: {
    appointmentDate?: string;
    appointmentTime?: string;
    company?: string;
    contactName?: string;
    contactPhone?: string;
    pickupNumber?: string;
    pickupNumber2?: string;
    pickupNumber3?: string;
    customer?: string;
    carrier?: string;
    type?: 'Inbound' | 'Outbound';
    doorId?: number;
    pallets?: number;
    commodity?: string;
    notes?: string;
    status?: string;
  }) {
    const now = getLocalISOString();
    const fields: string[] = [];
    const params: any[] = [];

    if (data.appointmentDate !== undefined) {
      fields.push('appointmentDate = ?');
      params.push(data.appointmentDate);
    }
    if (data.appointmentTime !== undefined) {
      fields.push('appointmentTime = ?');
      params.push(data.appointmentTime);
    }
    if (data.company !== undefined) {
      fields.push('company = ?');
      params.push(data.company);
    }
    if (data.contactName !== undefined) {
      fields.push('contactName = ?');
      params.push(data.contactName);
    }
    if (data.contactPhone !== undefined) {
      fields.push('contactPhone = ?');
      params.push(data.contactPhone);
    }
    if (data.pickupNumber !== undefined) {
      fields.push('pickupNumber = ?');
      params.push(data.pickupNumber);
    }
    if (data.pickupNumber2 !== undefined) {
      fields.push('pickupNumber2 = ?');
      params.push(data.pickupNumber2 || null);
    }
    if (data.pickupNumber3 !== undefined) {
      fields.push('pickupNumber3 = ?');
      params.push(data.pickupNumber3 || null);
    }
    if (data.customer !== undefined) {
      fields.push('customer = ?');
      params.push(data.customer);
    }
    if (data.carrier !== undefined) {
      fields.push('carrier = ?');
      params.push(data.carrier);
    }
    if (data.type !== undefined) {
      fields.push('type = ?');
      params.push(data.type);
    }
    if (data.doorId !== undefined) {
      fields.push('doorId = ?');
      params.push(data.doorId);
    }
    if (data.pallets !== undefined) {
      fields.push('pallets = ?');
      params.push(data.pallets);
    }
    if (data.commodity !== undefined) {
      fields.push('commodity = ?');
      params.push(data.commodity);
    }
    if (data.notes !== undefined) {
      fields.push('notes = ?');
      params.push(data.notes);
    }
    if (data.status !== undefined) {
      fields.push('status = ?');
      params.push(data.status);
    }

    fields.push('updatedAt = ?');
    params.push(now);
    params.push(id);

    this.db.prepare(`UPDATE appointments SET ${fields.join(', ')} WHERE id = ?`).run(...params);

    return this.db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
  }

  deleteAppointment(id: number) {
    return this.db.prepare('DELETE FROM appointments WHERE id = ?').run(id);
  }

  // ==================== LABOR TRACKING ====================

  createLaborSnapshot(data: { 
    shippingReceivingHeadcount: number; 
    productionHeadcount: number; 
    recordedBy: string; 
    shift: string; 
    notes?: string;
    warehouseOvertimeHours?: number;
    productionOvertimeHours?: number;
  }) {
    const now = getLocalISOString();
    const SR_HOURLY_WAGE = 27; // Warehouse
    const PROD_HOURLY_WAGE = 24.50; // Production

    const shippingReceivingLaborCost = data.shippingReceivingHeadcount * SR_HOURLY_WAGE;
    const productionLaborCost = data.productionHeadcount * PROD_HOURLY_WAGE;
    const totalHeadcount = data.shippingReceivingHeadcount + data.productionHeadcount;
    const totalLaborCost = shippingReceivingLaborCost + productionLaborCost;

    // Start or get shift session (shift 1 or 2 based on shift name)
    const shiftNumber = data.shift.toLowerCase().includes('2') || data.shift.toLowerCase().includes('night') ? 2 : 1;
    this.startOrGetShiftSession(shiftNumber, data.shift, data.shippingReceivingHeadcount, data.productionHeadcount);

    const result = this.db.prepare(`
      INSERT INTO labor_snapshots (
        timestamp, shippingReceivingHeadcount, productionHeadcount,
        shippingReceivingLaborCost, productionLaborCost,
        totalHeadcount, totalLaborCost, recordedBy, shift, notes,
        warehouseOvertimeHours, productionOvertimeHours
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      now,
      data.shippingReceivingHeadcount,
      data.productionHeadcount,
      shippingReceivingLaborCost,
      productionLaborCost,
      totalHeadcount,
      totalLaborCost,
      data.recordedBy,
      data.shift,
      data.notes || null,
      data.warehouseOvertimeHours || 0,
      data.productionOvertimeHours || 0
    );

    return this.db.prepare('SELECT * FROM labor_snapshots WHERE id = ?').get(result.lastInsertRowid);
  }

  getLatestLaborSnapshot() {
    return this.db.prepare('SELECT * FROM labor_snapshots ORDER BY timestamp DESC LIMIT 1').get();
  }

  getLaborSnapshots(options?: { startDate?: string; endDate?: string; shift?: string; limit?: number }) {
    let query = 'SELECT * FROM labor_snapshots WHERE 1=1';
    const params: any[] = [];

    if (options?.startDate) {
      query += ' AND timestamp >= ?';
      params.push(options.startDate);
    }
    if (options?.endDate) {
      query += ' AND timestamp <= ?';
      params.push(options.endDate);
    }
    if (options?.shift) {
      query += ' AND shift = ?';
      params.push(options.shift);
    }

    query += ' ORDER BY timestamp DESC';

    if (options?.limit) {
      query += ' LIMIT ?';
      params.push(options.limit);
    }

    return this.db.prepare(query).all(...params);
  }

  getLaborSummary() {
    // Check if there's an active shift first
    const today = getLocalISOString().split('T')[0];
    const activeShift = this.db.prepare(`
      SELECT id FROM shift_sessions 
      WHERE date = ? AND status = 'active'
      LIMIT 1
    `).get(today);
    
    const hasActiveShift = !!activeShift;
    const departmentLive = this.getDepartmentLaborLive(today);
    const productionLive = departmentLive.departments.find((row: any) => row.department === 'production');
    const warehouseLive = departmentLive.departments.find((row: any) => row.department === 'warehouse');
    const hasDepartmentTrackerData = departmentLive.departments.some((row: any) => row.status !== 'not-started');
    
    const latest = this.getLatestLaborSnapshot() as any;

    if (!latest && !hasDepartmentTrackerData) {
      return {
        currentShippingReceivingHeadcount: 0,
        currentProductionHeadcount: 0,
        currentTotalHeadcount: 0,
        currentHourlyLaborCost: 0,
        dailyLaborCost: 0,
        weeklyLaborCost: 0,
        averageShippingReceivingHeadcount: 0,
        averageProductionHeadcount: 0,
      };
    }

    // Get today's data
    const todaySnapshots = this.db.prepare(
      'SELECT * FROM labor_snapshots WHERE date(timestamp) = ? ORDER BY timestamp'
    ).all(today) as any[];

    // Get week's data
    const weekAgo = getLocalISOString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
    const weekSnapshots = this.db.prepare(
      'SELECT * FROM labor_snapshots WHERE timestamp >= ?'
    ).all(weekAgo) as any[];

    const dailyLaborCost = todaySnapshots.reduce((sum, s) => sum + s.totalLaborCost, 0);
    const weeklyLaborCost = weekSnapshots.reduce((sum, s) => sum + s.totalLaborCost, 0);

    const avgSR = weekSnapshots.length > 0
      ? weekSnapshots.reduce((sum, s) => sum + s.shippingReceivingHeadcount, 0) / weekSnapshots.length
      : 0;
    const avgProd = weekSnapshots.length > 0
      ? weekSnapshots.reduce((sum, s) => sum + s.productionHeadcount, 0) / weekSnapshots.length
      : 0;

    return {
      // If no active shift, show 0 for current headcounts (reset after shift ends)
      currentShippingReceivingHeadcount: hasDepartmentTrackerData
        ? (warehouseLive?.activeHeadcount || 0)
        : (hasActiveShift ? latest.shippingReceivingHeadcount : 0),
      currentProductionHeadcount: hasDepartmentTrackerData
        ? (productionLive?.activeHeadcount || 0)
        : (hasActiveShift ? latest.productionHeadcount : 0),
      currentTotalHeadcount: hasDepartmentTrackerData
        ? (departmentLive.totals.activeHeadcount || 0)
        : (hasActiveShift ? latest.totalHeadcount : 0),
      currentHourlyLaborCost: hasDepartmentTrackerData
        ? (departmentLive.totals.currentHourlyLaborCost || 0)
        : (hasActiveShift ? latest.totalLaborCost : 0),
      dailyLaborCost,
      weeklyLaborCost,
      averageShippingReceivingHeadcount: Math.round(avgSR * 10) / 10,
      averageProductionHeadcount: Math.round(avgProd * 10) / 10,
    };
  }

  // Shift Session Management
  startOrGetShiftSession(shiftNumber: number, shiftName: string, warehouseHeadcount: number, productionHeadcount: number): any {
    const today = getLocalISOString().split('T')[0];
    
    // Check if ACTIVE shift already exists today
    const existing = this.db.prepare(`
      SELECT * FROM shift_sessions 
      WHERE date = ? AND shiftNumber = ? AND status = 'active'
    `).get(today, shiftNumber) as any;

    if (existing) {
      return existing;
    }

    // Create new shift session
    const now = getLocalISOString();
    const result = this.db.prepare(`
      INSERT INTO shift_sessions (
        date, shiftNumber, shiftName, startTime, status,
        startingWarehouseHeadcount, startingProductionHeadcount,
        totalLaborCost, elapsedMinutes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(today, shiftNumber, shiftName, now, 'active', warehouseHeadcount, productionHeadcount, 0, 0);

    return this.db.prepare('SELECT * FROM shift_sessions WHERE id = ?').get(result.lastInsertRowid);
  }

  getCurrentShiftSession(): any {
    const today = getLocalISOString().split('T')[0];
    
    // Get active shift for today
    const activeShift = this.db.prepare(`
      SELECT * FROM shift_sessions 
      WHERE date = ? AND status = 'active'
      ORDER BY shiftNumber DESC
      LIMIT 1
    `).get(today) as any;

    if (!activeShift) {
      return null;
    }

    // Calculate elapsed time
    const startTime = new Date(activeShift.startTime);
    const now = new Date();
    const elapsedMs = now.getTime() - startTime.getTime();
    const elapsedMinutes = Math.floor(elapsedMs / (1000 * 60));

    // Get latest labor snapshot for current headcount (use most recent snapshot today)
    const todayStart = `${today}T00:00:00`;
    const latestSnapshot = this.db.prepare(`
      SELECT * FROM labor_snapshots 
      WHERE timestamp >= ? 
      ORDER BY timestamp DESC 
      LIMIT 1
    `).get(todayStart) as any;

    const currentWarehouseHeadcount = latestSnapshot?.shippingReceivingHeadcount || activeShift.startingWarehouseHeadcount || 0;
    const currentProductionHeadcount = latestSnapshot?.productionHeadcount || activeShift.startingProductionHeadcount || 0;

    const { warehousePerHour, productionPerHour } = this.getHourlyLaborCosts(
      latestSnapshot,
      currentWarehouseHeadcount,
      currentProductionHeadcount
    );
    const elapsedHours = elapsedMinutes / 60;
    // Live card should reflect current burn rate immediately; unpaid break is applied at shift end.
    const runningWarehouseCost = warehousePerHour * elapsedHours;
    const runningProductionCost = productionPerHour * elapsedHours;
    const runningCost = runningWarehouseCost + runningProductionCost;

    const departmentLive = this.getDepartmentLaborLive(today);
    const productionLive = departmentLive.departments.find((row: any) => row.department === 'production');
    const warehouseLive = departmentLive.departments.find((row: any) => row.department === 'warehouse');
    const hasDepartmentTrackerData = departmentLive.departments.some((row: any) => row.status !== 'not-started');

    return {
      ...activeShift,
      elapsedMinutes,
      currentWarehouseHeadcount: hasDepartmentTrackerData ? (warehouseLive?.activeHeadcount || 0) : currentWarehouseHeadcount,
      currentProductionHeadcount: hasDepartmentTrackerData ? (productionLive?.activeHeadcount || 0) : currentProductionHeadcount,
      currentTotalHeadcount: hasDepartmentTrackerData
        ? (departmentLive.totals.activeHeadcount || 0)
        : (currentWarehouseHeadcount + currentProductionHeadcount),
      currentWarehouseLaborCost: hasDepartmentTrackerData
        ? (warehouseLive?.runningLaborCost || 0)
        : Math.round(runningWarehouseCost * 100) / 100,
      currentProductionLaborCost: hasDepartmentTrackerData
        ? (productionLive?.runningLaborCost || 0)
        : Math.round(runningProductionCost * 100) / 100,
      runningLaborCost: hasDepartmentTrackerData
        ? (departmentLive.totals.runningLaborCost || 0)
        : Math.round(runningCost * 100) / 100,
    };
  }

  endShiftSession(shiftNumber: number, endedBy: string): any {
    const today = getLocalISOString().split('T')[0];
    const now = getLocalISOString();

    // Get the active shift
    const shift = this.db.prepare(`
      SELECT * FROM shift_sessions 
      WHERE date = ? AND shiftNumber = ? AND status = 'active'
    `).get(today, shiftNumber) as any;

    if (!shift) {
      throw new Error('No active shift found to end');
    }

    // Calculate final metrics
    const startTime = new Date(shift.startTime);
    const endTime = new Date(now);
    const elapsedMs = endTime.getTime() - startTime.getTime();
    const elapsedMinutes = Math.floor(elapsedMs / (1000 * 60));

    // Get final headcount from latest snapshot
    const latestSnapshot = this.db.prepare(`
      SELECT * FROM labor_snapshots 
      WHERE timestamp >= ? 
      ORDER BY timestamp DESC 
      LIMIT 1
    `).get(shift.startTime) as any;

    const finalWarehouseHeadcount = latestSnapshot?.shippingReceivingHeadcount || shift.startingWarehouseHeadcount;
    const finalProductionHeadcount = latestSnapshot?.productionHeadcount || shift.startingProductionHeadcount;

    // Capture final shift labor as combined hourly department cost × paid shift hours.
    const { warehousePerHour, productionPerHour } = this.getHourlyLaborCosts(
      latestSnapshot,
      finalWarehouseHeadcount,
      finalProductionHeadcount
    );
    const paidHours = this.getPaidShiftHours(elapsedMinutes);
    const totalLaborCost = (warehousePerHour + productionPerHour) * paidHours;

    // Update shift session
    this.db.prepare(`
      UPDATE shift_sessions 
      SET endTime = ?, status = 'completed', 
          finalWarehouseHeadcount = ?, finalProductionHeadcount = ?,
          totalLaborCost = ?, elapsedMinutes = ?, endedBy = ?
      WHERE id = ?
    `).run(now, finalWarehouseHeadcount, finalProductionHeadcount, 
           Math.round(totalLaborCost * 100) / 100, elapsedMinutes, endedBy, shift.id);

    return this.db.prepare('SELECT * FROM shift_sessions WHERE id = ?').get(shift.id);
  }

  getShiftSessions(date?: string): any[] {
    let query = 'SELECT * FROM shift_sessions ORDER BY date DESC, shiftNumber ASC';
    const params: any[] = [];

    if (date) {
      query = 'SELECT * FROM shift_sessions WHERE date = ? ORDER BY shiftNumber ASC';
      params.push(date);
    }

    return this.db.prepare(query).all(...params) as any[];
  }

  private normalizeDepartmentName(department: string): string {
    const normalized = (department || '').trim().toLowerCase().replace(/[_\s]+/g, '-');
    const aliases: Record<string, string> = {
      'shipping-receiving': 'warehouse',
      'shippingreceiving': 'warehouse',
      'foodsafety': 'food-safety',
      'food-safety': 'food-safety',
    };
    return aliases[normalized] || normalized;
  }

  private getDepartmentHourlyRate(department: string): number {
    return department === 'production'
      ? DatabaseService.DEFAULT_PROD_HOURLY_WAGE
      : DatabaseService.DEFAULT_SR_HOURLY_WAGE;
  }

  startDepartmentShift(data: {
    department: string;
    startedBy: string;
    headcount: number;
    teamName?: string;
    notes?: string;
  }): any {
    const now = getLocalISOString();
    const date = now.split('T')[0];
    const department = this.normalizeDepartmentName(data.department);
    const teamName = department === 'warehouse' ? null : (data.teamName?.trim() || null);
    const headcount = Math.max(0, Math.floor(data.headcount || 0));

    if (!data.startedBy) {
      throw new Error('startedBy is required');
    }

    if (headcount <= 0) {
      throw new Error('headcount must be greater than 0');
    }

    const validDepartments = new Set([
      'production',
      'warehouse',
      'qc',
      'maintenance',
      'food-safety',
      'housekeeping',
    ]);

    if (!validDepartments.has(department)) {
      throw new Error(`Unsupported department: ${department}`);
    }

    let existing: any;
    if (department !== 'warehouse' && teamName) {
      existing = this.db.prepare(`
        SELECT id FROM department_shift_sessions
        WHERE date = ? AND department = ? AND teamName = ? AND status = 'active'
        LIMIT 1
      `).get(date, department, teamName);
    } else {
      existing = this.db.prepare(`
        SELECT id FROM department_shift_sessions
        WHERE date = ? AND department = ? AND status = 'active'
        LIMIT 1
      `).get(date, department);
    }

    if (existing) {
      throw new Error(`${department} shift is already active${teamName ? ` for ${teamName}` : ''}`);
    }

    const hourlyRate = this.getDepartmentHourlyRate(department);
    const result = this.db.prepare(`
      INSERT INTO department_shift_sessions (
        date, department, teamName, status, startTime,
        startHeadcount, hourlyRate, startedBy, notes
      ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)
    `).run(date, department, teamName, now, headcount, hourlyRate, data.startedBy, data.notes || null);

    return this.db.prepare('SELECT * FROM department_shift_sessions WHERE id = ?').get(result.lastInsertRowid);
  }

  endDepartmentShift(sessionId: number, data: {
    endedBy: string;
    endHeadcount?: number;
    overtimeHours?: number;
    notes?: string;
  }): any {
    const session = this.db.prepare(`
      SELECT * FROM department_shift_sessions
      WHERE id = ?
      LIMIT 1
    `).get(sessionId) as any;

    if (!session) {
      throw new Error('Department shift session not found');
    }

    if (session.status !== 'active') {
      throw new Error('Department shift session is not active');
    }

    const now = getLocalISOString();
    const endHeadcount = data.endHeadcount !== undefined
      ? Math.max(0, Math.floor(data.endHeadcount))
      : session.startHeadcount;
    const overtimeHours = Math.max(0, Number(data.overtimeHours ?? session.overtimeHours ?? 0));

    const startTime = new Date(session.startTime);
    const endTime = new Date(now);
    const elapsedHours = Math.max(0, (endTime.getTime() - startTime.getTime()) / (1000 * 60 * 60));
    const effectiveHeadcount = endHeadcount || session.startHeadcount || 0;

    const regularLaborCost = elapsedHours * session.hourlyRate * effectiveHeadcount;
    const overtimeLaborCost = overtimeHours * session.hourlyRate * effectiveHeadcount * (session.overtimeMultiplier || 1.5);
    const totalLaborCost = regularLaborCost + overtimeLaborCost;

    this.db.prepare(`
      UPDATE department_shift_sessions
      SET status = 'completed',
          endTime = ?,
          endHeadcount = ?,
          overtimeHours = ?,
          regularLaborCost = ?,
          overtimeLaborCost = ?,
          totalLaborCost = ?,
          endedBy = ?,
          notes = ?
      WHERE id = ?
    `).run(
      now,
      endHeadcount,
      overtimeHours,
      Math.round(regularLaborCost * 100) / 100,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.endedBy || 'Manager',
      data.notes || session.notes,
      sessionId
    );

    return this.db.prepare('SELECT * FROM department_shift_sessions WHERE id = ?').get(sessionId);
  }

  updateDepartmentShiftOvertime(sessionId: number, data: {
    overtimeHours: number;
    updatedBy: string;
  }): any {
    const session = this.db.prepare('SELECT * FROM department_shift_sessions WHERE id = ?').get(sessionId) as any;

    if (!session) {
      throw new Error('Department shift session not found');
    }

    const overtimeHours = Math.max(0, Number(data.overtimeHours || 0));
    const effectiveHeadcount = session.endHeadcount || session.startHeadcount || 0;
    const overtimeLaborCost = overtimeHours * session.hourlyRate * effectiveHeadcount * (session.overtimeMultiplier || 1.5);
    const totalLaborCost = (session.regularLaborCost || 0) + overtimeLaborCost;

    this.db.prepare(`
      UPDATE department_shift_sessions
      SET overtimeHours = ?,
          overtimeLaborCost = ?,
          totalLaborCost = ?,
          endedBy = ?
      WHERE id = ?
    `).run(
      overtimeHours,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.updatedBy || session.endedBy,
      sessionId
    );

    return this.db.prepare('SELECT * FROM department_shift_sessions WHERE id = ?').get(sessionId);
  }

  getDepartmentShiftSessions(date?: string): any[] {
    const targetDate = date || getLocalISOString().split('T')[0];
    // Auto-close stale active sessions (>24 h) that were never properly ended.
    this.db.prepare(`
      UPDATE department_shift_sessions
      SET status = 'completed', endTime = datetime('now'), endedBy = 'System (auto-closed stale)'
      WHERE status = 'active' AND startTime < datetime('now', '-24 hours')
    `).run();
    this.db.prepare(`
      UPDATE warehouse_employee_shifts
      SET status = 'completed', endTime = datetime('now'), endedBy = 'System (auto-closed stale)'
      WHERE status = 'active' AND startTime < datetime('now', '-24 hours')
    `).run();
    this.db.prepare(`
      UPDATE department_employee_shifts
      SET status = 'completed', endTime = datetime('now'), endedBy = 'System (auto-closed stale)'
      WHERE status = 'active' AND startTime < datetime('now', '-24 hours')
    `).run();
    return this.db.prepare(`
      SELECT * FROM department_shift_sessions
      WHERE date = ?
      ORDER BY department ASC, teamName ASC, startTime ASC
    `).all(targetDate) as any[];
  }

  startWarehouseEmployeeShift(data: {
    employeeName: string;
    startedBy: string;
    notes?: string;
  }): any {
    const now = getLocalISOString();
    const date = now.split('T')[0];

    if (!data.employeeName?.trim()) {
      throw new Error('employeeName is required');
    }

    const activeWarehouseDept = this.db.prepare(`
      SELECT id FROM department_shift_sessions
      WHERE date = ? AND department = 'warehouse' AND status = 'active'
      LIMIT 1
    `).get(date);

    if (!activeWarehouseDept) {
      throw new Error('Start Warehouse department shift before starting employee shifts');
    }

    const existing = this.db.prepare(`
      SELECT id FROM warehouse_employee_shifts
      WHERE date = ? AND employeeName = ? AND status = 'active'
      LIMIT 1
    `).get(date, data.employeeName.trim());

    if (existing) {
      throw new Error(`${data.employeeName} already has an active warehouse shift`);
    }

    const result = this.db.prepare(`
      INSERT INTO warehouse_employee_shifts (
        date, employeeName, status, startTime, hourlyRate, startedBy, notes
      ) VALUES (?, ?, 'active', ?, ?, ?, ?)
    `).run(
      date,
      data.employeeName.trim(),
      now,
      DatabaseService.DEFAULT_SR_HOURLY_WAGE,
      data.startedBy || 'Manager',
      data.notes || null
    );

    return this.db.prepare('SELECT * FROM warehouse_employee_shifts WHERE id = ?').get(result.lastInsertRowid);
  }

  endWarehouseEmployeeShift(shiftId: number, data: {
    endedBy: string;
    overtimeHours?: number;
    notes?: string;
  }): any {
    const shift = this.db.prepare('SELECT * FROM warehouse_employee_shifts WHERE id = ?').get(shiftId) as any;

    if (!shift) {
      throw new Error('Warehouse employee shift not found');
    }

    if (shift.status !== 'active') {
      throw new Error('Warehouse employee shift is not active');
    }

    const now = getLocalISOString();
    const overtimeHours = Math.max(0, Number(data.overtimeHours ?? shift.overtimeHours ?? 0));
    const elapsedHours = Math.max(0, (new Date(now).getTime() - new Date(shift.startTime).getTime()) / (1000 * 60 * 60));
    const regularLaborCost = elapsedHours * shift.hourlyRate;
    const overtimeLaborCost = overtimeHours * shift.hourlyRate * (shift.overtimeMultiplier || 1.5);
    const totalLaborCost = regularLaborCost + overtimeLaborCost;

    this.db.prepare(`
      UPDATE warehouse_employee_shifts
      SET status = 'completed',
          endTime = ?,
          overtimeHours = ?,
          regularLaborCost = ?,
          overtimeLaborCost = ?,
          totalLaborCost = ?,
          endedBy = ?,
          notes = ?
      WHERE id = ?
    `).run(
      now,
      overtimeHours,
      Math.round(regularLaborCost * 100) / 100,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.endedBy || 'Manager',
      data.notes || shift.notes,
      shiftId
    );

    return this.db.prepare('SELECT * FROM warehouse_employee_shifts WHERE id = ?').get(shiftId);
  }

  updateWarehouseEmployeeOvertime(shiftId: number, data: {
    overtimeHours: number;
    updatedBy: string;
  }): any {
    const shift = this.db.prepare('SELECT * FROM warehouse_employee_shifts WHERE id = ?').get(shiftId) as any;

    if (!shift) {
      throw new Error('Warehouse employee shift not found');
    }

    const overtimeHours = Math.max(0, Number(data.overtimeHours || 0));
    const overtimeLaborCost = overtimeHours * shift.hourlyRate * (shift.overtimeMultiplier || 1.5);
    const totalLaborCost = (shift.regularLaborCost || 0) + overtimeLaborCost;

    this.db.prepare(`
      UPDATE warehouse_employee_shifts
      SET overtimeHours = ?,
          overtimeLaborCost = ?,
          totalLaborCost = ?,
          endedBy = ?
      WHERE id = ?
    `).run(
      overtimeHours,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.updatedBy || shift.endedBy,
      shiftId
    );

    return this.db.prepare('SELECT * FROM warehouse_employee_shifts WHERE id = ?').get(shiftId);
  }

  getWarehouseEmployeeShifts(date?: string): any[] {
    const targetDate = date || getLocalISOString().split('T')[0];
    return this.db.prepare(`
      SELECT * FROM warehouse_employee_shifts
      WHERE date = ?
      ORDER BY status ASC, employeeName ASC, startTime ASC
    `).all(targetDate) as any[];
  }

  startDepartmentEmployeeShift(data: {
    department: string;
    employeeId: string;
    employeeName: string;
    startedBy: string;
    scanCode?: string;
    notes?: string;
  }): any {
    const now = getLocalISOString();
    const date = now.split('T')[0];
    const department = this.normalizeDepartmentName(data.department);
    const employeeId = (data.employeeId || '').trim();
    const employeeName = (data.employeeName || '').trim();

    if (!employeeId) {
      throw new Error('employeeId is required');
    }

    if (!employeeName) {
      throw new Error('employeeName is required');
    }

    const activeDeptSession = this.db.prepare(`
      SELECT id FROM department_shift_sessions
      WHERE date = ? AND department = ? AND status = 'active'
      LIMIT 1
    `).get(date, department);

    // Allow kiosk scans even without a manually-started department session
    // (kiosk data is the source of truth for headcount/cost)

    const existing = this.db.prepare(`
      SELECT id FROM department_employee_shifts
      WHERE date = ? AND department = ? AND employeeId = ? AND status = 'active'
      LIMIT 1
    `).get(date, department, employeeId);

    if (existing) {
      throw new Error(`${employeeName} already has an active ${department} shift`);
    }

    const hourlyRate = this.getDepartmentHourlyRate(department);
    const result = this.db.prepare(`
      INSERT INTO department_employee_shifts (
        date, department, employeeId, employeeName, status, startTime,
        hourlyRate, startedBy, scanCode, notes
      ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
    `).run(
      date,
      department,
      employeeId,
      employeeName,
      now,
      hourlyRate,
      data.startedBy || 'Manager',
      data.scanCode || null,
      data.notes || null
    );

    return this.db.prepare('SELECT * FROM department_employee_shifts WHERE id = ?').get(result.lastInsertRowid);
  }

  endDepartmentEmployeeShift(shiftId: number, data: {
    endedBy: string;
    overtimeHours?: number;
    notes?: string;
  }): any {
    const shift = this.db.prepare('SELECT * FROM department_employee_shifts WHERE id = ?').get(shiftId) as any;

    if (!shift) {
      throw new Error('Department employee shift not found');
    }

    if (shift.status !== 'active') {
      throw new Error('Department employee shift is not active');
    }

    const now = getLocalISOString();
    const overtimeHours = Math.max(0, Number(data.overtimeHours ?? shift.overtimeHours ?? 0));
    const elapsedHours = Math.max(0, (new Date(now).getTime() - new Date(shift.startTime).getTime()) / (1000 * 60 * 60));
    const regularLaborCost = elapsedHours * shift.hourlyRate;
    const overtimeLaborCost = overtimeHours * shift.hourlyRate * (shift.overtimeMultiplier || 1.5);
    const totalLaborCost = regularLaborCost + overtimeLaborCost;

    this.db.prepare(`
      UPDATE department_employee_shifts
      SET status = 'completed',
          endTime = ?,
          overtimeHours = ?,
          regularLaborCost = ?,
          overtimeLaborCost = ?,
          totalLaborCost = ?,
          endedBy = ?,
          notes = ?
      WHERE id = ?
    `).run(
      now,
      overtimeHours,
      Math.round(regularLaborCost * 100) / 100,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.endedBy || 'Manager',
      data.notes || shift.notes,
      shiftId
    );

    return this.db.prepare('SELECT * FROM department_employee_shifts WHERE id = ?').get(shiftId);
  }

  getDepartmentEmployeeShifts(date?: string, department?: string): any[] {
    const targetDate = date || getLocalISOString().split('T')[0];
    if (department) {
      const normalizedDepartment = this.normalizeDepartmentName(department);
      return this.db.prepare(`
        SELECT * FROM department_employee_shifts
        WHERE date = ? AND department = ?
        ORDER BY status ASC, employeeName ASC, startTime ASC
      `).all(targetDate, normalizedDepartment) as any[];
    }

    return this.db.prepare(`
      SELECT * FROM department_employee_shifts
      WHERE date = ?
      ORDER BY department ASC, status ASC, employeeName ASC, startTime ASC
    `).all(targetDate) as any[];
  }

  autoCloseProductionEmployeeShiftsAtCutoff(): number {
    const eastern = getEasternClockParts();
    if (eastern.hour < 20) return 0;

    const now = getLocalISOString();
    const result = this.db.prepare(`
      UPDATE department_employee_shifts
      SET status = 'completed',
          endTime = ?,
          endedBy = 'System (8 PM Eastern auto-close)',
          notes = CASE
            WHEN notes IS NULL OR notes = '' THEN 'Automatically closed at 8 PM Eastern.'
            ELSE notes || ' Automatically closed at 8 PM Eastern.'
          END
      WHERE date = ? AND department = 'production' AND status = 'active'
    `).run(now, eastern.date);

    return result.changes;
  }

  getKioskEmployees(includeInactive: boolean = false): any[] {
    if (includeInactive) {
      return this.db.prepare(`
        SELECT * FROM kiosk_employees
        ORDER BY department ASC, employeeName ASC, employeeId ASC
      `).all() as any[];
    }

    return this.db.prepare(`
      SELECT * FROM kiosk_employees
      WHERE isActive = 1
      ORDER BY department ASC, employeeName ASC, employeeId ASC
    `).all() as any[];
  }

  getProductionLineAssignments(date: string): any[] {
    return this.db.prepare(`
      SELECT date, employeeId, employeeName, department, lineId, assignedAt
      FROM production_line_assignments
      WHERE date = ?
      ORDER BY lineId ASC, employeeName ASC
    `).all(date) as any[];
  }

  getProductionLineScanHistory(date: string, lineId?: number): any[] {
    return this.db.prepare(`
      SELECT date, employeeId, employeeName, department, action, fromLineId, toLineId, scanCode, scannedAt
      FROM production_line_scan_history
      WHERE date = ? ${lineId === undefined ? '' : 'AND (fromLineId = ? OR toLineId = ?)'}
      ORDER BY scannedAt DESC, id DESC
    `).all(...(lineId === undefined ? [date] : [date, lineId, lineId])) as any[];
  }

  assignProductionEmployeeToLine(data: { date: string; employeeId: string; employeeName: string; department: string; lineId: number; expectedLineId: number | null; scanCode?: string }): any {
    const saveAssignment = this.db.transaction(() => {
      const existing = this.db.prepare(`
        SELECT lineId FROM production_line_assignments WHERE date = ? AND department = ? AND employeeId = ?
      `).get(data.date, data.department, data.employeeId) as { lineId: number } | undefined;
      if ((existing?.lineId ?? null) !== data.expectedLineId) return null;
      const assignedAt = getLocalISOString();
      this.db.prepare(`
      INSERT INTO production_line_assignments (date, employeeId, employeeName, department, lineId, assignedAt)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(date, department, employeeId) DO UPDATE SET
        employeeName = excluded.employeeName,
        lineId = excluded.lineId,
        assignedAt = excluded.assignedAt
      `).run(data.date, data.employeeId, data.employeeName, data.department, data.lineId, assignedAt);

      this.db.prepare(`
        INSERT INTO production_line_scan_history
          (date, employeeId, employeeName, department, action, fromLineId, toLineId, scanCode, scannedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        data.date,
        data.employeeId,
        data.employeeName,
        data.department,
        existing ? 'moved' : 'assigned',
        existing?.lineId ?? null,
        data.lineId,
        data.scanCode || null,
        assignedAt,
      );
      return this.db.prepare(`
        SELECT date, employeeId, employeeName, department, lineId, assignedAt
        FROM production_line_assignments
        WHERE date = ? AND department = ? AND employeeId = ?
      `).get(data.date, data.department, data.employeeId);
    });
    return saveAssignment();
  }

  removeProductionLineAssignment(date: string, employeeId: string, department = 'production', expectedLineId?: number, scanCode?: string): boolean {
    const removeAssignment = this.db.transaction(() => {
      const assignment = this.db.prepare(`
        SELECT employeeName, lineId FROM production_line_assignments WHERE date = ? AND department = ? AND employeeId = ?
      `).get(date, department, employeeId) as { employeeName: string; lineId: number } | undefined;
      if (!assignment || (expectedLineId !== undefined && assignment.lineId !== expectedLineId)) return false;

      const removedAt = getLocalISOString();
      this.db.prepare(`
        DELETE FROM production_line_assignments WHERE date = ? AND department = ? AND employeeId = ?
      `).run(date, department, employeeId);
      this.db.prepare(`
        INSERT INTO production_line_scan_history
          (date, employeeId, employeeName, department, action, fromLineId, toLineId, scanCode, scannedAt)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `).run(date, employeeId, assignment.employeeName, department, expectedLineId === undefined ? 'removed' : 'scanned_out', assignment.lineId, scanCode || null, removedAt);
      return true;
    });
    return removeAssignment();
  }

  createKioskEmployee(data: {
    department: string;
    employeeId: string;
    employeeName: string;
    badgeCode?: string;
    createdBy?: string;
  }): any {
    const department = this.normalizeDepartmentName(data.department);
    const employeeId = String(data.employeeId || '').trim().toUpperCase();
    const employeeName = String(data.employeeName || '').trim();
    const badgeCode = String(data.badgeCode || employeeId).trim();

    if (!VALID_KIOSK_DEPARTMENTS.includes(department as any)) {
      throw new Error('Valid department is required');
    }

    if (!employeeId) {
      throw new Error('employeeId is required');
    }

    if (!employeeName) {
      throw new Error('employeeName is required');
    }

    const now = getLocalISOString();
    const existing = this.db.prepare(`
      SELECT * FROM kiosk_employees WHERE department = ? AND employeeId = ?
    `).get(department, employeeId) as any;

    if (existing) {
      this.db.prepare(`
        UPDATE kiosk_employees
        SET employeeName = ?, badgeCode = ?, isActive = 1, updatedAt = ?
        WHERE id = ?
      `).run(employeeName, badgeCode, now, existing.id);
      return this.db.prepare('SELECT * FROM kiosk_employees WHERE id = ?').get(existing.id);
    }

    const result = this.db.prepare(`
      INSERT INTO kiosk_employees (department, employeeId, employeeName, badgeCode, isActive, createdBy, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      department,
      employeeId,
      employeeName,
      badgeCode,
      1,
      data.createdBy || 'Manager',
      now,
      now,
    );

    return this.db.prepare('SELECT * FROM kiosk_employees WHERE id = ?').get(result.lastInsertRowid);
  }

  updateKioskEmployee(id: number, data: {
    department: string;
    employeeId: string;
    employeeName: string;
    badgeCode?: string;
  }): any {
    const existing = this.db.prepare('SELECT * FROM kiosk_employees WHERE id = ?').get(id) as any;
    if (!existing) {
      throw new Error('Employee not found');
    }

    const department = this.normalizeDepartmentName(data.department);
    const employeeId = String(data.employeeId || '').trim().toUpperCase();
    const employeeName = String(data.employeeName || '').trim();
    const badgeCode = String(data.badgeCode || employeeId).trim();

    if (!VALID_KIOSK_DEPARTMENTS.includes(department as any)) {
      throw new Error('Valid department is required');
    }

    if (!employeeId) {
      throw new Error('employeeId is required');
    }

    if (!employeeName) {
      throw new Error('employeeName is required');
    }

    const conflict = this.db.prepare(`
      SELECT id FROM kiosk_employees
      WHERE department = ? AND employeeId = ? AND id != ?
      LIMIT 1
    `).get(department, employeeId, id) as { id: number } | undefined;

    if (conflict) {
      throw new Error('Another employee already uses this ID in that department');
    }

    const now = getLocalISOString();
    this.db.prepare(`
      UPDATE kiosk_employees
      SET department = ?, employeeId = ?, employeeName = ?, badgeCode = ?, updatedAt = ?
      WHERE id = ?
    `).run(department, employeeId, employeeName, badgeCode, now, id);

    return this.db.prepare('SELECT * FROM kiosk_employees WHERE id = ?').get(id);
  }

  deactivateKioskEmployee(id: number): any {
    const existing = this.db.prepare('SELECT * FROM kiosk_employees WHERE id = ?').get(id) as any;
    if (!existing) {
      throw new Error('Employee not found');
    }

    const now = getLocalISOString();
    this.db.prepare(`
      UPDATE kiosk_employees
      SET isActive = 0, updatedAt = ?
      WHERE id = ?
    `).run(now, id);

    return this.db.prepare('SELECT * FROM kiosk_employees WHERE id = ?').get(id);
  }

  deleteKioskEmployee(id: number): boolean {
    const result = this.db.prepare('DELETE FROM kiosk_employees WHERE id = ?').run(id);
    return result.changes > 0;
  }

  scanDepartmentEmployee(data: {
    department: string;
    employeeId: string;
    employeeName: string;
    scannedBy: string;
    scanCode?: string;
    overtimeHours?: number;
  }): any {
    const date = getLocalISOString().split('T')[0];
    const department = this.normalizeDepartmentName(data.department);
    const employeeId = (data.employeeId || '').trim();

    if (!employeeId) {
      throw new Error('employeeId is required');
    }

    const activeShift = this.db.prepare(`
      SELECT * FROM department_employee_shifts
      WHERE date = ? AND department = ? AND employeeId = ? AND status = 'active'
      ORDER BY startTime DESC
      LIMIT 1
    `).get(date, department, employeeId) as any;

    if (!activeShift) {
      const started = this.startDepartmentEmployeeShift({
        department,
        employeeId,
        employeeName: data.employeeName,
        startedBy: data.scannedBy || 'Kiosk',
        scanCode: data.scanCode,
        notes: `Kiosk scan in (${data.scanCode || employeeId})`,
      });

      return {
        action: 'clock-in',
        shift: started,
      };
    }

    const ended = this.endDepartmentEmployeeShift(activeShift.id, {
      endedBy: data.scannedBy || 'Kiosk',
      overtimeHours: data.overtimeHours,
      notes: `Kiosk scan out (${data.scanCode || employeeId})`,
    });

    return {
      action: 'clock-out',
      shift: ended,
    };
  }

  getDepartmentLaborLive(date?: string): any {
    const targetDate = date || getLocalISOString().split('T')[0];
    const departments = ['production', 'warehouse', 'qc', 'maintenance', 'food-safety', 'housekeeping'];
    const now = new Date();

    const activeShift = this.db.prepare(`
      SELECT startTime
      FROM shift_sessions
      WHERE date = ? AND status = 'active'
      ORDER BY startTime DESC
      LIMIT 1
    `).get(targetDate) as { startTime?: string } | undefined;
    const activeShiftStartMs = activeShift?.startTime ? new Date(activeShift.startTime).getTime() : null;
    const isWithinActiveShiftWindow = (startTime?: string | null) => {
      if (activeShiftStartMs === null) return true;
      if (!startTime) return false;
      const ms = new Date(startTime).getTime();
      return Number.isFinite(ms) && ms >= activeShiftStartMs;
    };

    const departmentSessions = this.db.prepare(`
      SELECT * FROM department_shift_sessions
      WHERE date = ?
    `).all(targetDate) as any[];

    const warehouseEmployeeShifts = this.db.prepare(`
      SELECT * FROM warehouse_employee_shifts
      WHERE date = ?
    `).all(targetDate) as any[];

    // Kiosk-punched employee shifts (all departments)
    const kioskEmployeeShifts = this.db.prepare(`
      SELECT * FROM department_employee_shifts
      WHERE date = ?
    `).all(targetDate) as any[];

    const activeDepartmentStarts = departmentSessions
      .filter((s) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime))
      .map((s) => new Date(s.startTime).getTime())
      .filter((ms) => Number.isFinite(ms));
    const activeWarehouseEmployeeStarts = warehouseEmployeeShifts
      .filter((s) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime))
      .map((s) => new Date(s.startTime).getTime())
      .filter((ms) => Number.isFinite(ms));
    const activeKioskStarts = kioskEmployeeShifts
      .filter((s) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime))
      .map((s) => new Date(s.startTime).getTime())
      .filter((ms) => Number.isFinite(ms));
    const allActiveStarts = [...activeDepartmentStarts, ...activeWarehouseEmployeeStarts, ...activeKioskStarts];
    const trackerStartMs = allActiveStarts.length > 0 ? Math.min(...allActiveStarts) : null;
    const trackerStartTime = trackerStartMs !== null ? new Date(trackerStartMs).toISOString() : null;
    const trackerElapsedMinutes = trackerStartMs !== null
      ? Math.max(0, Math.floor((now.getTime() - trackerStartMs) / (1000 * 60)))
      : 0;

    const departmentSummaries = departments.map((department) => {
      const deptSessions = departmentSessions.filter((s) => s.department === department);
      const activeSessions = deptSessions.filter((s) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime));
      const completedSessions = deptSessions.filter((s) => s.status === 'completed');

      // Kiosk employee shifts for this department
      const kioskDeptShifts = kioskEmployeeShifts.filter((s) => s.department === department);
      const activeKioskShifts = kioskDeptShifts.filter((s) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime));
      const completedKioskShifts = kioskDeptShifts.filter((s) => s.status === 'completed');

      let runningCost = 0;
      let completedCost = completedSessions.reduce((sum, s) => sum + (s.totalLaborCost || 0), 0);
      // Add completed kiosk employee shift costs
      completedCost += completedKioskShifts.reduce((sum, s) => sum + (s.totalLaborCost || 0), 0);
      let activeHeadcount = 0;
      let currentHourlyLaborCost = 0;

      if (department === 'warehouse') {
        const activeEmployees = warehouseEmployeeShifts.filter((s) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime));
        const completedEmployees = warehouseEmployeeShifts.filter((s) => s.status === 'completed');

        // Merge warehouse_employee_shifts and kiosk department_employee_shifts for warehouse
        const allActiveWarehouse = [
          ...activeEmployees.map((s: any) => ({ startTime: s.startTime, hourlyRate: s.hourlyRate || DatabaseService.DEFAULT_SR_HOURLY_WAGE })),
          ...activeKioskShifts.map((s: any) => ({ startTime: s.startTime, hourlyRate: s.hourlyRate || DatabaseService.DEFAULT_SR_HOURLY_WAGE })),
        ];

        activeHeadcount = allActiveWarehouse.length;
        completedCost += completedEmployees.reduce((sum: number, s: any) => sum + (s.totalLaborCost || 0), 0);
        currentHourlyLaborCost = allActiveWarehouse.reduce((sum, s) => sum + s.hourlyRate, 0);
        runningCost = allActiveWarehouse.reduce((sum, s) => {
          const elapsedHours = Math.max(0, (now.getTime() - new Date(s.startTime).getTime()) / (1000 * 60 * 60));
          return sum + (elapsedHours * s.hourlyRate);
        }, 0);
      } else {
        // For non-warehouse: use department_shift_sessions headcount UNLESS kiosk has individual punches,
        // in which case use the actual punched count (more accurate).
        if (activeKioskShifts.length > 0) {
          // Kiosk punches are the source of truth for headcount and cost
          activeHeadcount = activeKioskShifts.length;
          currentHourlyLaborCost = activeKioskShifts.reduce((sum: number, s: any) => {
            return sum + (s.hourlyRate || this.getDepartmentHourlyRate(department));
          }, 0);
          runningCost = activeKioskShifts.reduce((sum: number, s: any) => {
            const elapsedHours = Math.max(0, (now.getTime() - new Date(s.startTime).getTime()) / (1000 * 60 * 60));
            return sum + (elapsedHours * (s.hourlyRate || this.getDepartmentHourlyRate(department)));
          }, 0);
        } else {
          // Fall back to bulk department session headcount
          activeHeadcount = activeSessions.reduce((sum, s) => sum + (s.startHeadcount || 0), 0);
          currentHourlyLaborCost = activeSessions.reduce((sum, session) => {
            return sum + ((session.hourlyRate || this.getDepartmentHourlyRate(department)) * (session.startHeadcount || 0));
          }, 0);
          runningCost = activeSessions.reduce((sum, session) => {
            const elapsedHours = Math.max(0, (now.getTime() - new Date(session.startTime).getTime()) / (1000 * 60 * 60));
            return sum + (elapsedHours * (session.hourlyRate || this.getDepartmentHourlyRate(department)) * (session.startHeadcount || 0));
          }, 0);
        }
      }

      const hasAnySession = deptSessions.length > 0 || kioskDeptShifts.length > 0 || (department === 'warehouse' && warehouseEmployeeShifts.length > 0);
      const hasActiveLabor = activeHeadcount > 0;
      const status = hasActiveLabor
        ? 'active'
        : hasAnySession
          ? 'ended'
          : 'not-started';

      const totalLaborCost = completedCost + runningCost;

      return {
        department,
        status,
        activeHeadcount,
        currentHourlyLaborCost: Math.round(currentHourlyLaborCost * 100) / 100,
        runningLaborCost: Math.round(runningCost * 100) / 100,
        completedLaborCost: Math.round(completedCost * 100) / 100,
        totalLaborCost: Math.round(totalLaborCost * 100) / 100,
      };
    });

    const totals = departmentSummaries.reduce(
      (acc, row) => {
        acc.activeHeadcount += row.activeHeadcount;
        acc.currentHourlyLaborCost += row.currentHourlyLaborCost;
        acc.runningLaborCost += row.runningLaborCost;
        acc.totalLaborCost += row.totalLaborCost;
        return acc;
      },
      { activeHeadcount: 0, currentHourlyLaborCost: 0, runningLaborCost: 0, totalLaborCost: 0 }
    );

    return {
      date: targetDate,
      departments: departmentSummaries,
      totals: {
        activeHeadcount: totals.activeHeadcount,
        currentHourlyLaborCost: Math.round(totals.currentHourlyLaborCost * 100) / 100,
        runningLaborCost: Math.round(totals.runningLaborCost * 100) / 100,
        totalLaborCost: Math.round(totals.totalLaborCost * 100) / 100,
        trackerStartTime,
        trackerElapsedMinutes,
      },
    };
  }

  // ==================== PERFORMANCE TRACKING ====================

  updateCheckin(checkinId: number, updates: Partial<DockCheckin>, updatedBy: string): DockCheckin {
    // Get current check-in data
    const current = this.db.prepare('SELECT * FROM dock_checkins WHERE id = ?').get(checkinId) as any;
    if (!current) {
      throw new Error(`Check-in ${checkinId} not found`);
    }

    const now = getLocalISOString();

    // Map camelCase to snake_case
    const fieldMap: Record<string, string> = {
      doorId: 'doorId',
      status: 'status',
      inboundOutbound: 'inboundOutbound',
      company: 'company',
      driverName: 'driverName',
      pickupNumber: 'pickupNumber',
      pallets: 'pallets',
      actualPallets: 'actualPallets',
      commodity: 'commodity',
      forkliftDriver: 'forkliftDriver',
      checker: 'checker',
      plateNumber: 'plateNumber',
      phoneNumber: 'phoneNumber'
    };

    // Handle door changes first
    if ('doorId' in updates && updates.doorId !== current.doorId) {
      const oldDoorId = current.doorId;
      const newDoorId = updates.doorId;

      // Clear old door's current_checkin_id
      if (oldDoorId !== null) {
        this.db.prepare(`
          UPDATE dock_doors
          SET currentCheckinId = NULL, status = 'Open', statusStartTime = ?, updatedAt = ?
          WHERE doorId = ?
        `).run(now, now, oldDoorId);
      }

      // Set new door's current_checkin_id and status
      if (newDoorId !== null) {
        const door = this.db.prepare('SELECT * FROM dock_doors WHERE doorId = ?').get(newDoorId) as any;
        if (!door) {
          throw new Error(`Door ${newDoorId} not found`);
        }
        if (door.currentCheckinId && door.currentCheckinId !== checkinId) {
          throw new Error(`Door ${newDoorId} is already occupied`);
        }

        this.db.prepare(`
          UPDATE dock_doors
          SET currentCheckinId = ?, status = ?, statusStartTime = ?, updatedAt = ?
          WHERE doorId = ?
        `).run(checkinId, updates.status || current.status, now, now, newDoorId);
      }

      // Update check-in's doorId
      this.db.prepare('UPDATE dock_checkins SET doorId = ?, updatedAt = ? WHERE id = ?').run(newDoorId, now, checkinId);
      
      // Log door change
      this.db.prepare(`
        INSERT INTO checkin_audit_log (checkinId, fieldName, oldValue, newValue, changedBy, changedAt)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(checkinId, 'doorId', String(oldDoorId || ''), String(newDoorId || ''), updatedBy, now);
    }

    // Build update query for other fields
    const updateFields: string[] = [];
    const updateValues: any[] = [];

    for (const [camelKey, value] of Object.entries(updates)) {
      if (value === undefined || camelKey === 'doorId' || !fieldMap[camelKey]) continue;

      let normalizedValue: any = value;
      if (camelKey === 'pallets') {
        normalizedValue = this.sanitizePalletCount(value as number, 'pallets');
      } else if (camelKey === 'actualPallets') {
        normalizedValue = this.sanitizePalletCount(value as number, 'actualPallets', DatabaseService.MAX_REASONABLE_TRUCK_PALLETS);
      }
      
      const fieldName = fieldMap[camelKey];
      const oldValue = current[fieldName];
      
      // Only update and log if value actually changed
      if (oldValue !== normalizedValue) {
        updateFields.push(`${fieldName} = ?`);
        updateValues.push(normalizedValue);
        
        // Log the change
        this.db.prepare(`
          INSERT INTO checkin_audit_log (checkinId, fieldName, oldValue, newValue, changedBy, changedAt)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(checkinId, camelKey, String(oldValue || ''), String(normalizedValue || ''), updatedBy, now);
      }
    }

    // If there are fields to update
    if (updateFields.length > 0) {
      updateFields.push('updatedAt = ?');
      updateValues.push(now);
      updateValues.push(checkinId);

      const updateQuery = `
        UPDATE dock_checkins 
        SET ${updateFields.join(', ')}
        WHERE id = ?
      `;
      
      this.db.prepare(updateQuery).run(...updateValues);
    }

    // If status was changed, update status_start_time and door status
    if (updates.status && current.status !== updates.status) {
      this.db.prepare(`
        UPDATE dock_checkins
        SET statusStartTime = ?
        WHERE id = ?
      `).run(now, checkinId);
      
      // Update door status if there's a door assigned
      if (current.doorId) {
        this.db.prepare(`
          UPDATE dock_doors
          SET status = ?, statusStartTime = ?, updatedAt = ?
          WHERE currentCheckinId = ?
        `).run(updates.status, now, now, checkinId);
      }
    }

    // Return updated check-in
    return this.db.prepare('SELECT * FROM dock_checkins WHERE id = ?').get(checkinId) as DockCheckin;
  }

  getCheckinAuditLog(checkinId: number): any[] {
    return this.db.prepare(`
      SELECT * FROM checkin_audit_log 
      WHERE checkinId = ? 
      ORDER BY changedAt DESC
    `).all(checkinId) as any[];
  }

  async getCheckinById(checkinId: number): Promise<any | null> {
    return this.db.prepare('SELECT * FROM dock_checkins WHERE id = ?').get(checkinId) || null;
  }

  async saveProductionOrderVerification(payload: any): Promise<any> {
    const now = getLocalISOString();
    const submittedAt = payload.submittedAt || now;
    const isPassed = Boolean(
      payload.isOrderComplete
      && payload.quantitiesCorrect
      && payload.tagsVerified
      && payload.famousTransactionsVerified
      && payload.documentationReviewedSignedUploadedAndEmailed
      && payload.leadName
      && payload.qcName
      && payload.managerName
    );

    this.db.prepare(`
      INSERT INTO production_order_verifications (
        orderId, line, isOrderComplete, quantitiesCorrect, tagsVerified,
        famousTransactionsVerified, documentationReviewedSignedUploadedAndEmailed,
        leadName, qcName, managerName, notes, submittedBy, submittedAt,
        isPassed, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(orderId) DO UPDATE SET
        line = excluded.line,
        isOrderComplete = excluded.isOrderComplete,
        quantitiesCorrect = excluded.quantitiesCorrect,
        tagsVerified = excluded.tagsVerified,
        famousTransactionsVerified = excluded.famousTransactionsVerified,
        documentationReviewedSignedUploadedAndEmailed = excluded.documentationReviewedSignedUploadedAndEmailed,
        leadName = excluded.leadName,
        qcName = excluded.qcName,
        managerName = excluded.managerName,
        notes = excluded.notes,
        submittedBy = excluded.submittedBy,
        submittedAt = excluded.submittedAt,
        isPassed = excluded.isPassed,
        updatedAt = excluded.updatedAt
    `).run(
      payload.orderId,
      payload.line ?? null,
      payload.isOrderComplete ? 1 : 0,
      payload.quantitiesCorrect ? 1 : 0,
      payload.tagsVerified ? 1 : 0,
      payload.famousTransactionsVerified ? 1 : 0,
      payload.documentationReviewedSignedUploadedAndEmailed ? 1 : 0,
      payload.leadName || null,
      payload.qcName || null,
      payload.managerName || null,
      payload.notes || null,
      payload.submittedBy || 'System',
      submittedAt,
      isPassed ? 1 : 0,
      now,
      now
    );

    return this.getProductionOrderVerification(payload.orderId);
  }

  async getProductionOrderVerification(orderId: string): Promise<any | null> {
    const row = this.db.prepare('SELECT * FROM production_order_verifications WHERE orderId = ?').get(orderId) as any;
    if (!row) return null;
    return {
      ...row,
      isOrderComplete: Boolean(row.isOrderComplete),
      quantitiesCorrect: Boolean(row.quantitiesCorrect),
      tagsVerified: Boolean(row.tagsVerified),
      famousTransactionsVerified: Boolean(row.famousTransactionsVerified),
      documentationReviewedSignedUploadedAndEmailed: Boolean(row.documentationReviewedSignedUploadedAndEmailed),
      isPassed: Boolean(row.isPassed),
    };
  }

  async saveOutboundCheckinVerification(payload: any): Promise<any> {
    const now = getLocalISOString();
    const submittedAt = payload.submittedAt || now;
    const isPassed = Boolean(
      payload.isOrderComplete
      && payload.quantitiesCorrect
      && payload.tagsVerified
      && payload.famousTransactionsVerified
      && payload.documentationReviewedSignedUploadedAndEmailed
      && payload.leadName
      && payload.qcName
      && payload.managerName
    );

    this.db.prepare(`
      INSERT INTO outbound_checkin_verifications (
        checkinId, doorId, isOrderComplete, quantitiesCorrect, tagsVerified,
        famousTransactionsVerified, documentationReviewedSignedUploadedAndEmailed,
        leadName, qcName, managerName, notes, submittedBy, submittedAt,
        isPassed, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(checkinId) DO UPDATE SET
        doorId = excluded.doorId,
        isOrderComplete = excluded.isOrderComplete,
        quantitiesCorrect = excluded.quantitiesCorrect,
        tagsVerified = excluded.tagsVerified,
        famousTransactionsVerified = excluded.famousTransactionsVerified,
        documentationReviewedSignedUploadedAndEmailed = excluded.documentationReviewedSignedUploadedAndEmailed,
        leadName = excluded.leadName,
        qcName = excluded.qcName,
        managerName = excluded.managerName,
        notes = excluded.notes,
        submittedBy = excluded.submittedBy,
        submittedAt = excluded.submittedAt,
        isPassed = excluded.isPassed,
        updatedAt = excluded.updatedAt
    `).run(
      payload.checkinId,
      payload.doorId ?? null,
      payload.isOrderComplete ? 1 : 0,
      payload.quantitiesCorrect ? 1 : 0,
      payload.tagsVerified ? 1 : 0,
      payload.famousTransactionsVerified ? 1 : 0,
      payload.documentationReviewedSignedUploadedAndEmailed ? 1 : 0,
      payload.leadName || null,
      payload.qcName || null,
      payload.managerName || null,
      payload.notes || null,
      payload.submittedBy || 'System',
      submittedAt,
      isPassed ? 1 : 0,
      now,
      now
    );

    return this.getOutboundCheckinVerification(payload.checkinId);
  }

  async getOutboundCheckinVerification(checkinId: number): Promise<any | null> {
    const row = this.db.prepare('SELECT * FROM outbound_checkin_verifications WHERE checkinId = ?').get(checkinId) as any;
    if (!row) return null;
    return {
      ...row,
      isOrderComplete: Boolean(row.isOrderComplete),
      quantitiesCorrect: Boolean(row.quantitiesCorrect),
      tagsVerified: Boolean(row.tagsVerified),
      famousTransactionsVerified: Boolean(row.famousTransactionsVerified),
      documentationReviewedSignedUploadedAndEmailed: Boolean(row.documentationReviewedSignedUploadedAndEmailed),
      isPassed: Boolean(row.isPassed),
    };
  }

  async saveOutboundDockCheckerForm(payload: any): Promise<any> {
    const now = getLocalISOString();
    const submittedAt = String(payload.submittedAt || now);

    const result = this.db.prepare(`
      INSERT INTO outbound_dock_checker_forms (
        referenceNumber, company, doorId, checkinId, palletsOffloaded,
        checkerName, forkliftOperatorName,
        salesOrderPoMatchesPickTicket, qtyOnPickTicketsMatch, palletTagsMatchPickTicket,
        babyTagsAndLabelsRemoved, loadingSheetPalletQtyMatchesPickTicket,
        shipToAddressVerifiedWithClerk, palletsLoaded, paperworkVerifiedByClerkOrManager,
        tempRecorderRequired, palletsOnChep, picturesTakenEachPallet,
        imagePathsJson, notes, submittedBy, submittedAt, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(payload.referenceNumber || '').trim(),
      String(payload.company || '').trim() || null,
      Number.isFinite(Number(payload.doorId)) ? Number(payload.doorId) : null,
      Number.isFinite(Number(payload.checkinId)) ? Number(payload.checkinId) : null,
      Math.max(0, Math.round(Number(payload.palletsOffloaded || 0))),
      String(payload.checkerName || '').trim(),
      String(payload.forkliftOperatorName || '').trim(),
      payload.salesOrderPoMatchesPickTicket ? 1 : 0,
      payload.qtyOnPickTicketsMatch ? 1 : 0,
      payload.palletTagsMatchPickTicket ? 1 : 0,
      payload.babyTagsAndLabelsRemoved ? 1 : 0,
      payload.loadingSheetPalletQtyMatchesPickTicket ? 1 : 0,
      payload.shipToAddressVerifiedWithClerk ? 1 : 0,
      Math.max(0, Math.round(Number(payload.palletsLoaded || 0))),
      payload.paperworkVerifiedByClerkOrManager ? 1 : 0,
      payload.tempRecorderRequired ? 1 : 0,
      payload.palletsOnChep ? 1 : 0,
      payload.picturesTakenEachPallet ? 1 : 0,
      JSON.stringify(Array.isArray(payload.imagePaths) ? payload.imagePaths : []),
      String(payload.notes || '').trim() || null,
      String(payload.submittedBy || 'System').trim(),
      submittedAt,
      now,
      now
    );

    const row = this.db.prepare('SELECT * FROM outbound_dock_checker_forms WHERE id = ?').get(result.lastInsertRowid) as any;
    return {
      ...row,
      palletsOffloaded: Number(row.palletsOffloaded || 0),
      palletsLoaded: Number(row.palletsLoaded || 0),
      salesOrderPoMatchesPickTicket: Boolean(row.salesOrderPoMatchesPickTicket),
      qtyOnPickTicketsMatch: Boolean(row.qtyOnPickTicketsMatch),
      palletTagsMatchPickTicket: Boolean(row.palletTagsMatchPickTicket),
      babyTagsAndLabelsRemoved: Boolean(row.babyTagsAndLabelsRemoved),
      loadingSheetPalletQtyMatchesPickTicket: Boolean(row.loadingSheetPalletQtyMatchesPickTicket),
      shipToAddressVerifiedWithClerk: Boolean(row.shipToAddressVerifiedWithClerk),
      paperworkVerifiedByClerkOrManager: Boolean(row.paperworkVerifiedByClerkOrManager),
      tempRecorderRequired: Boolean(row.tempRecorderRequired),
      palletsOnChep: Boolean(row.palletsOnChep),
      picturesTakenEachPallet: Boolean(row.picturesTakenEachPallet),
      imagePaths: (() => {
        try {
          return JSON.parse(String(row.imagePathsJson || '[]'));
        } catch {
          return [];
        }
      })(),
    };
  }

  async saveInboundDockCheckerForm(payload: any): Promise<any> {
    const now = getLocalISOString();
    const submittedAt = String(payload.submittedAt || now);

    const result = this.db.prepare(`
      INSERT INTO inbound_dock_checker_forms (
        referenceNumber, company, doorId, checkinId, palletsOffloaded,
        appliedAllFamousLabels, manifestMatchedPallets, qcIssues, qcIssueNotes,
        damages, damageNotes, tempRecorderRemoved, trailerTemperatureChecked,
        paperworkSubmittedToShippingReceiving, imagePathsJson, notes,
        submittedBy, submittedAt, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(payload.referenceNumber || '').trim(),
      String(payload.company || '').trim() || null,
      Number.isFinite(Number(payload.doorId)) ? Number(payload.doorId) : null,
      Number.isFinite(Number(payload.checkinId)) ? Number(payload.checkinId) : null,
      Math.max(0, Math.round(Number(payload.palletsOffloaded || 0))),
      payload.appliedAllFamousLabels ? 1 : 0,
      payload.manifestMatchedPallets ? 1 : 0,
      payload.qcIssues ? 1 : 0,
      String(payload.qcIssueNotes || '').trim() || null,
      payload.damages ? 1 : 0,
      String(payload.damageNotes || '').trim() || null,
      payload.tempRecorderRemoved ? 1 : 0,
      payload.trailerTemperatureChecked ? 1 : 0,
      payload.paperworkSubmittedToShippingReceiving ? 1 : 0,
      JSON.stringify(Array.isArray(payload.imagePaths) ? payload.imagePaths : []),
      String(payload.notes || '').trim() || null,
      String(payload.submittedBy || 'System').trim(),
      submittedAt,
      now,
      now
    );

    const row = this.db.prepare('SELECT * FROM inbound_dock_checker_forms WHERE id = ?').get(result.lastInsertRowid) as any;
    return {
      ...row,
      palletsOffloaded: Number(row.palletsOffloaded || 0),
      appliedAllFamousLabels: Boolean(row.appliedAllFamousLabels),
      manifestMatchedPallets: Boolean(row.manifestMatchedPallets),
      qcIssues: Boolean(row.qcIssues),
      damages: Boolean(row.damages),
      tempRecorderRemoved: Boolean(row.tempRecorderRemoved),
      trailerTemperatureChecked: Boolean(row.trailerTemperatureChecked),
      paperworkSubmittedToShippingReceiving: Boolean(row.paperworkSubmittedToShippingReceiving),
      imagePaths: (() => {
        try {
          return JSON.parse(String(row.imagePathsJson || '[]'));
        } catch {
          return [];
        }
      })(),
    };
  }

  async getDockCheckerFormsHistory(filters?: {
    startDate?: string;
    endDate?: string;
    type?: 'inbound' | 'outbound' | 'all';
    search?: string;
  }): Promise<any[]> {
    const normalizedType = String(filters?.type || 'all').toLowerCase();
    const includeInbound = normalizedType === 'all' || normalizedType === 'inbound';
    const includeOutbound = normalizedType === 'all' || normalizedType === 'outbound';
    const searchText = String(filters?.search || '').trim().toLowerCase();
    const likeValue = `%${searchText}%`;

    const result: any[] = [];

    if (includeOutbound) {
      let query = 'SELECT * FROM outbound_dock_checker_forms WHERE 1=1';
      const params: any[] = [];

      if (filters?.startDate) {
        query += ' AND submittedAt >= ?';
        params.push(filters.startDate);
      }
      if (filters?.endDate) {
        query += ' AND submittedAt <= ?';
        params.push(filters.endDate);
      }
      if (searchText) {
        query += ' AND (LOWER(COALESCE(referenceNumber, "")) LIKE ? OR LOWER(COALESCE(company, "")) LIKE ? OR LOWER(COALESCE(checkerName, "")) LIKE ? OR LOWER(COALESCE(forkliftOperatorName, "")) LIKE ? OR LOWER(COALESCE(notes, "")) LIKE ? OR LOWER(COALESCE(submittedBy, "")) LIKE ?)';
        params.push(likeValue, likeValue, likeValue, likeValue, likeValue, likeValue);
      }

      const rows = this.db.prepare(`${query} ORDER BY submittedAt DESC`).all(...params) as any[];
      rows.forEach((row) => {
        result.push({
          ...row,
          formType: 'outbound',
          imagePaths: (() => {
            try {
              return JSON.parse(String(row.imagePathsJson || '[]'));
            } catch {
              return [];
            }
          })(),
        });
      });
    }

    if (includeInbound) {
      let query = 'SELECT * FROM inbound_dock_checker_forms WHERE 1=1';
      const params: any[] = [];

      if (filters?.startDate) {
        query += ' AND submittedAt >= ?';
        params.push(filters.startDate);
      }
      if (filters?.endDate) {
        query += ' AND submittedAt <= ?';
        params.push(filters.endDate);
      }
      if (searchText) {
        query += ' AND (LOWER(COALESCE(referenceNumber, "")) LIKE ? OR LOWER(COALESCE(company, "")) LIKE ? OR LOWER(COALESCE(qcIssueNotes, "")) LIKE ? OR LOWER(COALESCE(damageNotes, "")) LIKE ? OR LOWER(COALESCE(notes, "")) LIKE ? OR LOWER(COALESCE(submittedBy, "")) LIKE ?)';
        params.push(likeValue, likeValue, likeValue, likeValue, likeValue, likeValue);
      }

      const rows = this.db.prepare(`${query} ORDER BY submittedAt DESC`).all(...params) as any[];
      rows.forEach((row) => {
        result.push({
          ...row,
          formType: 'inbound',
          imagePaths: (() => {
            try {
              return JSON.parse(String(row.imagePathsJson || '[]'));
            } catch {
              return [];
            }
          })(),
        });
      });
    }

    return result.sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')));
  }

  private normalizeInventoryAuditText(value: unknown): string | null {
    const normalized = String(value || '').trim();
    return normalized || null;
  }

  private buildInventoryAuditCompositeKey(item: {
    locationCode?: string | null;
    palletTag?: string | null;
    sku?: string | null;
    lot?: string | null;
  }): string {
    const palletTag = String(item.palletTag || '').trim().toUpperCase();
    if (palletTag) {
      return `tag:${palletTag}`;
    }

    const locationCode = String(item.locationCode || '').trim().toUpperCase();
    const sku = String(item.sku || '').trim().toUpperCase();
    const lot = String(item.lot || '').trim().toUpperCase();
    return `fallback:${locationCode}|${sku}|${lot}`;
  }

  async createInventoryAuditReport(payload: {
    site: string;
    reportName: string;
    reportDate: string;
    uploadedBy: string;
    rows: Array<{
      locationCode: string;
      palletTag?: string;
      sku?: string;
      lot?: string;
      quantity: number;
    }>;
  }): Promise<any> {
    const site = String(payload.site || '').trim();
    const reportName = String(payload.reportName || '').trim();
    const reportDate = String(payload.reportDate || '').trim();
    const uploadedBy = String(payload.uploadedBy || '').trim();
    const rows = Array.isArray(payload.rows) ? payload.rows : [];

    if (!site) throw new Error('Site is required.');
    if (!reportName) throw new Error('Report name is required.');
    if (!reportDate) throw new Error('Report date is required.');
    if (!uploadedBy) throw new Error('Uploaded by is required.');
    if (!rows.length) throw new Error('At least one report row is required.');

    const normalizedRows = rows
      .map((row) => ({
        locationCode: String(row.locationCode || '').trim(),
        palletTag: this.normalizeInventoryAuditText(row.palletTag),
        sku: this.normalizeInventoryAuditText(row.sku),
        lot: this.normalizeInventoryAuditText(row.lot),
        quantity: Number(row.quantity || 0),
      }))
      .filter((row) => row.locationCode && Number.isFinite(row.quantity) && row.quantity >= 0);

    if (!normalizedRows.length) {
      throw new Error('No valid report rows were provided.');
    }

    const now = getLocalISOString();
    const createReport = this.db.transaction(() => {
      const result = this.db.prepare(`
        INSERT INTO inventory_audit_reports (
          site, reportName, reportDate, uploadedBy, rowCount, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(site, reportName, reportDate, uploadedBy, normalizedRows.length, now, now);

      const reportId = Number(result.lastInsertRowid);
      const insertRow = this.db.prepare(`
        INSERT INTO inventory_audit_report_rows (
          reportId, locationCode, palletTag, sku, lot, quantity, createdAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      normalizedRows.forEach((row) => {
        insertRow.run(reportId, row.locationCode, row.palletTag, row.sku, row.lot, row.quantity, now);
      });

      return reportId;
    });

    const reportId = createReport();
    return this.db.prepare('SELECT * FROM inventory_audit_reports WHERE id = ?').get(reportId);
  }

  async getFoodSafetyTinCatCycles(): Promise<any[]> {
    return this.db.prepare(`
      SELECT c.*, COUNT(s.id) AS scannedCount
      FROM food_safety_tin_cat_cycles c
      LEFT JOIN food_safety_tin_cat_scans s ON s.cycleId = c.id
      GROUP BY c.id
      ORDER BY c.startedAt DESC, c.id DESC
    `).all() as any[];
  }

  async getFoodSafetyTinCatCycle(cycleId: number): Promise<any | null> {
    const cycle = this.db.prepare(`
      SELECT c.*, COUNT(s.id) AS scannedCount
      FROM food_safety_tin_cat_cycles c
      LEFT JOIN food_safety_tin_cat_scans s ON s.cycleId = c.id
      WHERE c.id = ?
      GROUP BY c.id
    `).get(cycleId) as any;
    if (!cycle) return null;
    cycle.scans = await this.getFoodSafetyTinCatScans({ cycleId });
    return cycle;
  }

  async getFoodSafetyTinCatScans(filters: { startDate?: string; endDate?: string; search?: string; cycleId?: number; scanId?: number } = {}): Promise<any[]> {
    for (const date of [filters.startDate, filters.endDate]) {
      if (date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) {
        throw new Error('A valid YYYY-MM-DD scan date is required.');
      }
    }
    if (filters.startDate && filters.endDate && filters.startDate > filters.endDate) throw new Error('Start date must not be after end date.');
    const conditions: string[] = [];
    const params: any[] = [];
    if (filters.startDate) { conditions.push('s.scannedAt >= ?'); params.push(filters.startDate); }
    if (filters.endDate) { conditions.push('substr(s.scannedAt, 1, 10) <= ?'); params.push(filters.endDate); }
    if (filters.cycleId !== undefined) { conditions.push('s.cycleId = ?'); params.push(filters.cycleId); }
    if (filters.scanId !== undefined) { conditions.push('s.id = ?'); params.push(filters.scanId); }
    const search = String(filters.search || '').trim().toLowerCase();
    if (search) {
      conditions.push(`(instr(lower(s.assetCode || ' ' || s.scannedBy || ' ' || c.startedBy || ' ' || c.status || ' ' || c.id), ?) > 0
        OR EXISTS (SELECT 1 FROM food_safety_tin_cat_scan_edits e WHERE e.scanId = s.id
          AND instr(lower(e.originalAssetCode || ' ' || e.newAssetCode || ' ' || e.reason || ' ' || e.editedBy), ?) > 0))`);
      params.push(search, search);
    }
    const scans = this.db.prepare(`
      SELECT s.*, c.status AS cycleStatus, c.targetCount AS cycleTargetCount,
        c.startedBy AS cycleStartedBy, c.startedAt AS cycleStartedAt, c.dueAt AS cycleDueAt, c.completedAt AS cycleCompletedAt
      FROM food_safety_tin_cat_scans s JOIN food_safety_tin_cat_cycles c ON c.id = s.cycleId
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY s.scannedAt DESC, s.id DESC
    `).all(...params) as any[];
    const edits = this.db.prepare('SELECT * FROM food_safety_tin_cat_scan_edits WHERE scanId = ? ORDER BY id');
    return scans.map(scan => ({ ...scan, edits: edits.all(scan.id) }));
  }

  async updateFoodSafetyTinCatScan(scanId: number, assetCodeValue: string, reasonValue: string, editedBy: string): Promise<any> {
    const assetCode = normalizeTinCatCode(assetCodeValue);
    const reason = String(reasonValue || '').trim();
    const userName = String(editedBy || '').trim();
    if (!Number.isInteger(scanId) || scanId <= 0) throw new Error('Valid scan ID is required.');
    if (!assetCode || assetCode.length > 120) throw new Error('A valid tin-cat barcode is required.');
    if (!reason) throw new Error('A correction reason is required.');
    if (!userName) throw new Error('Signed-in user is required to correct a scan.');
    const save = this.db.transaction(() => {
      const scan = this.db.prepare('SELECT * FROM food_safety_tin_cat_scans WHERE id = ?').get(scanId) as any;
      if (!scan) throw new Error('Tin-cat scan not found.');
      this.db.prepare('UPDATE food_safety_tin_cat_scans SET assetCode = ? WHERE id = ?').run(assetCode, scanId);
      this.db.prepare(`INSERT INTO food_safety_tin_cat_scan_edits (scanId, originalAssetCode, newAssetCode, reason, editedBy, editedAt)
        VALUES (?, ?, ?, ?, ?, ?)`).run(scanId, scan.assetCode, assetCode, reason, userName, getLocalISOString(new Date()));
    });
    try {
      save.immediate();
    } catch (error: any) {
      if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new Error('This barcode is already scanned in this cycle.');
      throw error;
    }
    return (await this.getFoodSafetyTinCatScans({ scanId }))[0];
  }

  async deleteFoodSafetyTinCatScan(scanId: number): Promise<{ scanId: number; cycleId: number; scannedCount: number }> {
    if (!Number.isInteger(scanId) || scanId <= 0) throw new Error('Valid scan ID is required.');
    return this.db.transaction(() => {
      const scan = this.db.prepare('SELECT cycleId FROM food_safety_tin_cat_scans WHERE id = ?').get(scanId) as { cycleId: number } | undefined;
      if (!scan) throw new Error('Tin-cat scan not found.');
      this.db.prepare('DELETE FROM food_safety_tin_cat_scans WHERE id = ?').run(scanId);
      const scannedCount = Number((this.db.prepare('SELECT COUNT(*) AS count FROM food_safety_tin_cat_scans WHERE cycleId = ?').get(scan.cycleId) as { count: number }).count);
      return { scanId, cycleId: Number(scan.cycleId), scannedCount };
    }).immediate();
  }

  async createFoodSafetyTinCatCycle(startedBy: string): Promise<any> {
    const scannedBy = String(startedBy || '').trim();
    if (!scannedBy) throw new Error('Signed-in user is required to start a cycle.');
    const nowDate = new Date();
    const now = getLocalISOString(nowDate);
    const existing = this.db.prepare(`
      SELECT c.*, COUNT(s.id) AS scannedCount
      FROM food_safety_tin_cat_cycles c
      LEFT JOIN food_safety_tin_cat_scans s ON s.cycleId = c.id
      WHERE c.status = 'open'
      GROUP BY c.id
      ORDER BY c.id DESC LIMIT 1
    `).get() as any;
    if (existing && new Date(existing.dueAt).getTime() > nowDate.getTime() && Number(existing.scannedCount) < Number(existing.targetCount)) {
      throw new Error('The current Food Safety cycle is still open. Complete it or wait until it is due before starting another.');
    }
    if (existing) {
      this.db.prepare(`UPDATE food_safety_tin_cat_cycles SET status = 'overdue', updatedAt = ? WHERE id = ? AND status = 'open'`).run(now, existing.id);
    }

    const dueDate = new Date(nowDate.getTime() + FOOD_SAFETY_CYCLE_DAYS * 24 * 60 * 60 * 1000);
    const dueAt = getLocalISOString(dueDate);
    const result = this.db.prepare(`
      INSERT INTO food_safety_tin_cat_cycles (status, targetCount, startedBy, startedAt, dueAt, createdAt, updatedAt)
      VALUES ('open', ?, ?, ?, ?, ?, ?)
    `).run(FOOD_SAFETY_TIN_CAT_TARGET, scannedBy, now, dueAt, now, now);
    return this.getFoodSafetyTinCatCycle(Number(result.lastInsertRowid));
  }

  async addFoodSafetyTinCatScan(cycleId: number, assetCodeValue: string, scannedBy: string): Promise<any> {
    const normalizedCycleId = Number(cycleId);
    const assetCode = normalizeTinCatCode(assetCodeValue);
    const userName = String(scannedBy || '').trim();
    if (!Number.isInteger(normalizedCycleId) || normalizedCycleId <= 0) throw new Error('Valid cycle is required.');
    if (!assetCode || assetCode.length > 120) throw new Error('A valid tin-cat barcode is required.');
    if (!userName) throw new Error('Signed-in user is required to record a scan.');

    const saveScan = this.db.transaction(() => {
      const cycle = this.db.prepare('SELECT * FROM food_safety_tin_cat_cycles WHERE id = ?').get(normalizedCycleId) as any;
      if (!cycle) throw new Error('Food Safety cycle not found.');
      const existingScan = this.db.prepare('SELECT * FROM food_safety_tin_cat_scans WHERE cycleId = ? AND assetCode = ?').get(normalizedCycleId, assetCode) as any;
      if (existingScan) return { duplicate: true, scan: existingScan };
      const nowDate = new Date();
      const now = getLocalISOString(nowDate);
      if (cycle.status !== 'open') throw new Error('This Food Safety cycle is not open.');
      if (new Date(cycle.dueAt).getTime() <= nowDate.getTime()) {
        this.db.prepare(`UPDATE food_safety_tin_cat_cycles SET status = 'overdue', updatedAt = ? WHERE id = ?`).run(now, normalizedCycleId);
        return { error: 'This Food Safety cycle is overdue. Start a new cycle to continue scanning.' };
      }

      const scanCount = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM food_safety_tin_cat_scans WHERE cycleId = ?`).get(normalizedCycleId) as any).count);
      if (scanCount >= Number(cycle.targetCount)) {
        this.db.prepare(`UPDATE food_safety_tin_cat_cycles SET status = 'completed', completedAt = ?, updatedAt = ? WHERE id = ?`).run(now, now, normalizedCycleId);
        return { error: 'This Food Safety cycle is already complete.' };
      }

      this.db.prepare(`
        INSERT INTO food_safety_tin_cat_scans (cycleId, assetCode, scannedBy, scannedAt)
        VALUES (?, ?, ?, ?)
      `).run(normalizedCycleId, assetCode, userName, now);
      const count = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM food_safety_tin_cat_scans WHERE cycleId = ?`).get(normalizedCycleId) as any).count);
      if (count >= Number(cycle.targetCount)) {
        this.db.prepare(`UPDATE food_safety_tin_cat_cycles SET status = 'completed', completedAt = ?, updatedAt = ? WHERE id = ?`).run(now, now, normalizedCycleId);
      }
      return { duplicate: false, scan: this.db.prepare(`SELECT * FROM food_safety_tin_cat_scans WHERE cycleId = ? AND assetCode = ?`).get(normalizedCycleId, assetCode) };
    });
    const result = saveScan.immediate();
    if (result.error) throw new Error(result.error);
    return { ...result, cycle: await this.getFoodSafetyTinCatCycle(normalizedCycleId) };
  }

  async getInventoryAuditReports(filters?: { site?: string }): Promise<any[]> {
    let query = 'SELECT * FROM inventory_audit_reports WHERE 1=1';
    const params: any[] = [];

    if (filters?.site) {
      query += ' AND site = ?';
      params.push(String(filters.site).trim());
    }

    return this.db.prepare(`${query} ORDER BY reportDate DESC, id DESC`).all(...params) as any[];
  }

  async createInventoryAuditSession(payload: {
    site: string;
    reportId: number;
    sessionName: string;
    startedBy: string;
  }): Promise<any> {
    const site = String(payload.site || '').trim();
    const reportId = Number(payload.reportId || 0);
    const sessionName = String(payload.sessionName || '').trim();
    const startedBy = String(payload.startedBy || '').trim();

    if (!site) throw new Error('Site is required.');
    if (!Number.isFinite(reportId) || reportId <= 0) throw new Error('Valid report is required.');
    if (!sessionName) throw new Error('Session name is required.');
    if (!startedBy) throw new Error('Started by is required.');

    const report = this.db.prepare('SELECT * FROM inventory_audit_reports WHERE id = ?').get(reportId) as any;
    if (!report) throw new Error('Baseline report not found.');

    const now = getLocalISOString();
    const result = this.db.prepare(`
      INSERT INTO inventory_audit_sessions (
        site, reportId, sessionName, status, startedBy, startedAt, completedAt, createdAt, updatedAt
      ) VALUES (?, ?, ?, 'open', ?, ?, NULL, ?, ?)
    `).run(site, reportId, sessionName, startedBy, now, now, now);

    return this.db.prepare('SELECT * FROM inventory_audit_sessions WHERE id = ?').get(result.lastInsertRowid);
  }

  async getInventoryAuditSessions(filters?: { site?: string }): Promise<any[]> {
    let query = `
      SELECT s.*, r.reportName, r.reportDate, r.rowCount
      FROM inventory_audit_sessions s
      JOIN inventory_audit_reports r ON r.id = s.reportId
      WHERE 1=1
    `;
    const params: any[] = [];

    if (filters?.site) {
      query += ' AND s.site = ?';
      params.push(String(filters.site).trim());
    }

    query += ' ORDER BY s.startedAt DESC, s.id DESC';
    return this.db.prepare(query).all(...params) as any[];
  }

  async addInventoryAuditScan(sessionId: number, payload: {
    locationCode: string;
    palletTag?: string;
    sku?: string;
    lot?: string;
    quantity: number;
    scannedBy: string;
    source?: 'scanner' | 'camera' | 'manual';
  }): Promise<any> {
    const normalizedSessionId = Number(sessionId || 0);
    if (!Number.isFinite(normalizedSessionId) || normalizedSessionId <= 0) {
      throw new Error('Valid session ID is required.');
    }

    const session = this.db.prepare('SELECT * FROM inventory_audit_sessions WHERE id = ?').get(normalizedSessionId) as any;
    if (!session) throw new Error('Audit session not found.');

    const locationCode = String(payload.locationCode || '').trim();
    const palletTag = this.normalizeInventoryAuditText(payload.palletTag);
    const sku = this.normalizeInventoryAuditText(payload.sku);
    const lot = this.normalizeInventoryAuditText(payload.lot);
    const quantity = Number(payload.quantity || 0);
    const scannedBy = String(payload.scannedBy || '').trim();
    const source = ['scanner', 'camera', 'manual'].includes(String(payload.source || 'scanner'))
      ? String(payload.source || 'scanner')
      : 'scanner';

    if (!locationCode) throw new Error('Location code is required.');
    if (!palletTag && !sku) throw new Error('Pallet tag or SKU is required.');
    if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Quantity must be greater than 0.');
    if (!scannedBy) throw new Error('Scanned by is required.');

    const now = getLocalISOString();
    const result = this.db.prepare(`
      INSERT INTO inventory_audit_scans (
        sessionId, locationCode, palletTag, sku, lot, quantity, scannedBy, source, scannedAt, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(normalizedSessionId, locationCode, palletTag, sku, lot, quantity, scannedBy, source, now, now);

    return this.db.prepare('SELECT * FROM inventory_audit_scans WHERE id = ?').get(result.lastInsertRowid);
  }

  async getInventoryAuditSession(sessionId: number): Promise<any | null> {
    const normalizedSessionId = Number(sessionId || 0);
    if (!Number.isFinite(normalizedSessionId) || normalizedSessionId <= 0) {
      throw new Error('Valid session ID is required.');
    }

    const session = this.db.prepare(`
      SELECT s.*, r.reportName, r.reportDate, r.rowCount, r.uploadedBy
      FROM inventory_audit_sessions s
      JOIN inventory_audit_reports r ON r.id = s.reportId
      WHERE s.id = ?
    `).get(normalizedSessionId) as any;

    if (!session) return null;

    const scans = this.db.prepare(`
      SELECT * FROM inventory_audit_scans
      WHERE sessionId = ?
      ORDER BY scannedAt DESC, id DESC
    `).all(normalizedSessionId) as any[];

    const reportLocations = this.db.prepare(`
      SELECT DISTINCT locationCode
      FROM inventory_audit_report_rows
      WHERE reportId = ?
      ORDER BY locationCode ASC
    `).all(Number(session.reportId || 0)) as Array<{ locationCode: string }>;

    return {
      ...session,
      scans,
      reportLocations: reportLocations.map((row) => String(row.locationCode || '').trim()).filter(Boolean),
    };
  }

  async getInventoryAuditReconciliation(sessionId: number): Promise<any> {
    const normalizedSessionId = Number(sessionId || 0);
    if (!Number.isFinite(normalizedSessionId) || normalizedSessionId <= 0) {
      throw new Error('Valid session ID is required.');
    }

    const session = this.db.prepare('SELECT * FROM inventory_audit_sessions WHERE id = ?').get(normalizedSessionId) as any;
    if (!session) throw new Error('Audit session not found.');

    const reportRows = this.db.prepare(`
      SELECT * FROM inventory_audit_report_rows WHERE reportId = ? ORDER BY id ASC
    `).all(session.reportId) as any[];
    const scanRows = this.db.prepare(`
      SELECT * FROM inventory_audit_scans WHERE sessionId = ? ORDER BY id ASC
    `).all(normalizedSessionId) as any[];

    const expectedMap = new Map<string, any>();
    const actualMap = new Map<string, any>();

    reportRows.forEach((row) => {
      const key = this.buildInventoryAuditCompositeKey(row);
      const current = expectedMap.get(key) || {
        key,
        locationCode: row.locationCode,
        palletTag: row.palletTag || null,
        sku: row.sku || null,
        lot: row.lot || null,
        expectedQty: 0,
        actualQty: 0,
      };
      current.expectedQty += Number(row.quantity || 0);
      expectedMap.set(key, current);
    });

    scanRows.forEach((row) => {
      const key = this.buildInventoryAuditCompositeKey(row);
      const current = actualMap.get(key) || {
        key,
        locationCode: row.locationCode,
        palletTag: row.palletTag || null,
        sku: row.sku || null,
        lot: row.lot || null,
        expectedQty: 0,
        actualQty: 0,
      };
      current.actualQty += Number(row.quantity || 0);
      current.locationCode = current.locationCode || row.locationCode;
      actualMap.set(key, current);
    });

    const discrepancies: any[] = [];
    let matchedQty = 0;

    expectedMap.forEach((expectedRow, key) => {
      const actualRow = actualMap.get(key);
      if (!actualRow) {
        discrepancies.push({
          key,
          type: 'missing_in_scan',
          locationCode: expectedRow.locationCode,
          palletTag: expectedRow.palletTag,
          sku: expectedRow.sku,
          lot: expectedRow.lot,
          expectedQty: expectedRow.expectedQty,
          actualQty: 0,
          quantityDifference: 0 - expectedRow.expectedQty,
        });
        return;
      }

      const isTagged = Boolean(expectedRow.palletTag);
      const sameLocation = String(expectedRow.locationCode || '').trim().toUpperCase() === String(actualRow.locationCode || '').trim().toUpperCase();
      if (isTagged && !sameLocation) {
        discrepancies.push({
          key,
          type: 'wrong_location',
          locationCode: `${expectedRow.locationCode} -> ${actualRow.locationCode}`,
          palletTag: expectedRow.palletTag,
          sku: expectedRow.sku,
          lot: expectedRow.lot,
          expectedQty: expectedRow.expectedQty,
          actualQty: actualRow.actualQty,
          quantityDifference: actualRow.actualQty - expectedRow.expectedQty,
        });
        return;
      }

      matchedQty += Math.min(Number(expectedRow.expectedQty || 0), Number(actualRow.actualQty || 0));

      if (Number(expectedRow.expectedQty || 0) !== Number(actualRow.actualQty || 0)) {
        discrepancies.push({
          key,
          type: 'quantity_mismatch',
          locationCode: expectedRow.locationCode,
          palletTag: expectedRow.palletTag,
          sku: expectedRow.sku,
          lot: expectedRow.lot,
          expectedQty: expectedRow.expectedQty,
          actualQty: actualRow.actualQty,
          quantityDifference: actualRow.actualQty - expectedRow.expectedQty,
        });
      }
    });

    actualMap.forEach((actualRow, key) => {
      if (expectedMap.has(key)) {
        return;
      }

      discrepancies.push({
        key,
        type: 'unexpected_in_scan',
        locationCode: actualRow.locationCode,
        palletTag: actualRow.palletTag,
        sku: actualRow.sku,
        lot: actualRow.lot,
        expectedQty: 0,
        actualQty: actualRow.actualQty,
        quantityDifference: actualRow.actualQty,
      });
    });

    const totalExpectedQty = reportRows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
    const totalActualQty = scanRows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
    const accuracyPercent = totalExpectedQty > 0
      ? Math.max(0, Math.min(100, (matchedQty / totalExpectedQty) * 100))
      : (totalActualQty > 0 ? 0 : 100);

    return {
      sessionId: normalizedSessionId,
      reportId: Number(session.reportId || 0),
      summary: {
        totalExpectedQty,
        totalActualQty,
        matchedQty,
        discrepancyCount: discrepancies.length,
        accuracyPercent,
      },
      discrepancies,
    };
  }

  updateCheckinCompletion(checkinId: number, actualPallets: number): void {
    const sanitizedActualPallets = this.sanitizePalletCount(actualPallets, 'actualPallets', DatabaseService.MAX_REASONABLE_TRUCK_PALLETS);
    const checkin = this.db.prepare('SELECT * FROM dock_checkins WHERE id = ?').get(checkinId) as any;
    if (!checkin) {
      throw new Error(`Checkin ${checkinId} not found`);
    }

    const now = getLocalISOString();
    const loadStartTime = checkin.loadStartTime || checkin.statusStartTime;
    const totalMinutes = Math.round((new Date(now).getTime() - new Date(loadStartTime).getTime()) / 1000 / 60);

    this.db.prepare(`
      UPDATE dock_checkins
      SET actualPallets = ?, loadEndTime = ?, totalMinutes = ?, updatedAt = ?
      WHERE id = ?
    `).run(sanitizedActualPallets, now, totalMinutes, now, checkinId);
  }

  markLoadStart(checkinId: number): void {
    const now = getLocalISOString();
    this.db.prepare(`
      UPDATE dock_checkins
      SET loadStartTime = ?, updatedAt = ?
      WHERE id = ? AND loadStartTime IS NULL
    `).run(now, now, checkinId);
  }

  getExecutiveMetrics(startDate?: string, endDate?: string, allTime?: boolean): any {
    const today = getLocalISOString().split('T')[0];
    // When allTime=true, use a very wide date window so all date-filtered queries return all data.
    // activeNow query has no date filter and is always live regardless of mode.
    const start = allTime ? '1970-01-01T00:00:00' : (startDate ? `${startDate}T00:00:00` : `${today}T00:00:00`);
    const end = allTime ? '2099-12-31T23:59:59' : (endDate ? `${endDate}T23:59:59` : `${today}T23:59:59`);

    console.log('📊 getExecutiveMetrics query:', { start, end });

    // Get completed checkins for the period (all closed records, regardless of totalMinutes)
    const completedCheckins = this.db.prepare(`
      SELECT * FROM dock_checkins
      WHERE closedAt IS NOT NULL
        AND closedAt >= ? AND closedAt <= ?
    `).all(start, end) as any[];
    
    console.log('📊 Found completed checkins:', completedCheckins.length);
    if (completedCheckins.length > 0) {
      console.log('📊 Sample checkin:', completedCheckins[0]);
      console.log('📊 First 3 forklift drivers:', completedCheckins.slice(0, 3).map(c => c.forkliftDriver));
    }
    const inbound = completedCheckins.filter(c => c.inboundOutbound === 'Inbound');
    const outbound = completedCheckins.filter(c => c.inboundOutbound === 'Outbound');

    const totalPalletsLoaded = outbound.reduce((sum, c) => sum + this.getSafePalletCount(c.actualPallets, c.pallets), 0);
    const totalPalletsOffloaded = inbound.reduce((sum, c) => sum + this.getSafePalletCount(c.actualPallets, c.pallets), 0);

    // Ignore unrealistic legacy/outlier durations in dashboard averages.
    const isValidDockDuration = (minutes: any) => Number.isFinite(minutes) && minutes > 0 && minutes <= 240;
    const outboundTimed = outbound.filter(c => isValidDockDuration(c.totalMinutes));
    const inboundTimed = inbound.filter(c => isValidDockDuration(c.totalMinutes));
    const avgLoadTime = outboundTimed.length > 0
      ? outboundTimed.reduce((sum, c) => sum + c.totalMinutes, 0) / outboundTimed.length
      : 0;

    const avgOffloadTime = inboundTimed.length > 0
      ? inboundTimed.reduce((sum, c) => sum + c.totalMinutes, 0) / inboundTimed.length
      : 0;

    const avgPallets = completedCheckins.length > 0
      ? (totalPalletsLoaded + totalPalletsOffloaded) / completedCheckins.length
      : 0;

    // Top operators - derived from the same selected range (or all-time window when allTime=true)
    const operatorCheckins = this.db.prepare(`
      SELECT forkliftDriver, actualPallets, pallets, totalMinutes
      FROM dock_checkins
      WHERE closedAt IS NOT NULL
        AND forkliftDriver IS NOT NULL
        AND closedAt >= ? AND closedAt <= ?
    `).all(start, end) as any[];
    
    console.log('📊 Found completed checkins for operators:', operatorCheckins.length);
    
    // Normalize driver names to combine variants
    const normalizeDriverName = (name: string): string | null => {
      if (!name || typeof name !== 'string') return null;
      const n = name.trim().toUpperCase();
      
      // Combine J CARLOS variants
      if (n === 'J CARLOS' || n === 'JANCARLOS' || n === 'JCARLOS') return 'JAN CARLOS';
      
      // Combine LINWOOD variants
      if (n === 'LENNY' || n === 'LINDWOOD' || n === 'LYNWOOD') return 'LINWOOD';

      // Combine CESAR variants
      if (n === 'CEASAR' || n === 'CAESAR') return 'CESAR';
      
      // Whitelist of approved drivers (case-normalized)
      const approved = ['LINWOOD', 'JAN CARLOS', 'SANCHEZ', 'DRE', 'KYLE', 'BRIAN', 'CESAR', 'MIKE', 'CARLOS', 'ERIC', 'NOE'];
      
      if (approved.includes(n)) return n;
      return null; // Filter out non-approved drivers
    };
    
    // Track timedLoads separately so avgTimeMinutes only averages records that have time data
    const operatorStats: Record<string, { loads: number; pallets: number; totalMinutes: number; timedLoads: number }> = {};
    
    operatorCheckins.forEach(c => {
      const normalizedName = normalizeDriverName(c.forkliftDriver);
      if (!normalizedName) return; // Skip non-approved drivers
      
      if (!operatorStats[normalizedName]) {
        operatorStats[normalizedName] = { loads: 0, pallets: 0, totalMinutes: 0, timedLoads: 0 };
      }
      operatorStats[normalizedName].loads++;
      operatorStats[normalizedName].pallets += this.getSafePalletCount(c.actualPallets, c.pallets);
      if (isValidDockDuration(c.totalMinutes)) {
        operatorStats[normalizedName].totalMinutes += c.totalMinutes;
        operatorStats[normalizedName].timedLoads++;
      }
    });

    console.log('📊 Raw operator stats:', operatorStats);

    const topOperators = Object.entries(operatorStats)
      .map(([name, stats]) => ({
        operatorName: name,
        totalLoads: stats.loads,
        totalPallets: stats.pallets,
        avgTimeMinutes: stats.timedLoads > 0 ? Math.round(stats.totalMinutes / stats.timedLoads) : 0,
        avgPalletsPerLoad: Math.round((stats.pallets / stats.loads) * 10) / 10,
      }))
      .sort((a, b) => b.totalLoads - a.totalLoads)
      .slice(0, 15); // 3 columns × 5 rows

    console.log('📊 Top operators after filtering:', topOperators);

    const normalizeLeadName = (name: string): string | null => {
      if (!name || typeof name !== 'string') return null;
      const trimmed = name.trim();
      if (!trimmed) return null;

      const upper = trimmed.toUpperCase();
      if (upper === 'TBD' || upper === 'UNKNOWN' || upper === 'N/A' || upper === 'NA') {
        return null;
      }

      return trimmed
        .toLowerCase()
        .split(/\s+/)
        .map(part => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
    };

    const completedLeadWorkOrders = this.db.prepare(`
      SELECT lead, bagSize, completedCases
      FROM work_orders
      WHERE completedCases > 0
        AND status = 'Completed'
        AND lead IS NOT NULL
        AND updatedAt >= ? AND updatedAt <= ?
    `).all(start, end) as any[];

    const lineLeadStats: Record<string, { totalCases: number; totalBags: number; completedWorkOrders: number }> = {};

    completedLeadWorkOrders.forEach(workOrder => {
      const normalizedLead = normalizeLeadName(workOrder.lead);
      if (!normalizedLead) return;

      if (!lineLeadStats[normalizedLead]) {
        lineLeadStats[normalizedLead] = { totalCases: 0, totalBags: 0, completedWorkOrders: 0 };
      }

      const completedCases = Number(workOrder.completedCases) || 0;
      lineLeadStats[normalizedLead].totalCases += completedCases;
      lineLeadStats[normalizedLead].totalBags += completedCases * this.parseBagsPerCase(workOrder.bagSize);
      lineLeadStats[normalizedLead].completedWorkOrders += 1;
    });

    const topLineLeads = Object.entries(lineLeadStats)
      .map(([leadName, stats]) => ({
        leadName,
        totalCases: stats.totalCases,
        totalBags: stats.totalBags,
        completedWorkOrders: stats.completedWorkOrders,
      }))
      .sort((a, b) => {
        if (b.totalCases !== a.totalCases) return b.totalCases - a.totalCases;
        return b.completedWorkOrders - a.completedWorkOrders;
      })
      .slice(0, 15);

    // Current active count
    const activeNow = this.db.prepare(
      'SELECT COUNT(*) as count FROM dock_checkins WHERE closedAt IS NULL'
    ).get() as any;

    const totalDockHours = completedCheckins
      .filter(c => isValidDockDuration(c.totalMinutes))
      .reduce((sum, c) => sum + c.totalMinutes, 0) / 60;

    const dockDoorStatuses = (this.db.prepare(`
      SELECT status, COUNT(*) as count
      FROM dock_doors
      GROUP BY status
    `).all() as Array<{ status: string; count: number }>).reduce((acc: Record<string, number>, row) => {
      acc[String(row.status || 'Open')] = Number(row.count) || 0;
      return acc;
    }, {});
    const totalDoors = Object.values(dockDoorStatuses).reduce((sum, count) => sum + count, 0);
    const offlineDoors = dockDoorStatuses.Offline || 0;
    const activeDoors = Math.max(0, totalDoors - offlineDoors);
    const occupiedDoors = Object.entries(dockDoorStatuses)
      .filter(([status]) => status !== 'Open' && status !== 'Offline')
      .reduce((sum, [, count]) => sum + count, 0);
    const dockUtilization = activeDoors > 0 ? Math.round((occupiedDoors / activeDoors) * 1000) / 10 : 0;

    // Get latest labor snapshot
    const latestLabor = this.db.prepare(
      'SELECT * FROM labor_snapshots ORDER BY timestamp DESC LIMIT 1'
    ).get() as any;

    // Shared date windows for labor and production aggregates.
    const currentYear = new Date().getFullYear();
    const ytdStart = `${currentYear}-01-01T00:00:00`;
    const ytdEnd = `${today}T23:59:59`;

    // Sum the full selected-period labor total, then add the live active shift when it belongs to the range.
    const completedShiftTotal = this.db.prepare(`
      SELECT COALESCE(SUM(totalLaborCost), 0) as total
      FROM shift_sessions
      WHERE status = 'completed'
        AND endTime IS NOT NULL
        AND endTime >= ? AND endTime <= ?
    `).get(start, end) as any;
    let totalShiftLaborCost = completedShiftTotal?.total || 0;

    // Get current shift session to calculate live running labor cost.
    const currentShift = this.getCurrentShiftSession();
    if (currentShift && currentShift.status === 'active') {
      const runningCost = currentShift.runningLaborCost || 0;
      const shiftStart = currentShift.startTime;
      if (shiftStart >= start && shiftStart <= end) {
        totalShiftLaborCost += runningCost;
      }
    }

    const laborCostYTDRow = this.db.prepare(`
      SELECT COALESCE(SUM(totalLaborCost), 0) as total
      FROM shift_sessions
      WHERE status = 'completed'
        AND endTime IS NOT NULL
        AND endTime >= ? AND endTime <= ?
    `).get(ytdStart, ytdEnd) as any;
    let laborCostYTD = laborCostYTDRow.total || 0;
    if (currentShift && currentShift.status === 'active') {
      laborCostYTD += currentShift.runningLaborCost || 0;
    }

    const yesterday = getLocalISOString(new Date(Date.now() - 24 * 60 * 60 * 1000)).split('T')[0];
    const previousDayStart = `${yesterday}T00:00:00`;
    const previousDayEnd = `${yesterday}T23:59:59`;
    const laborCostPreviousDayRow = this.db.prepare(`
      SELECT COALESCE(SUM(totalLaborCost), 0) as total
      FROM shift_sessions
      WHERE status = 'completed'
        AND endTime IS NOT NULL
        AND endTime >= ? AND endTime <= ?
    `).get(previousDayStart, previousDayEnd) as any;
    const laborCostPreviousDay = laborCostPreviousDayRow.total || 0;

    // Production metrics - cases completed in date range
    const totalCasesCompleted = this.db.prepare(`
      SELECT COALESCE(SUM(completedCases), 0) as total
      FROM work_orders
      WHERE completedCases > 0
        AND status = 'Completed'
        AND updatedAt >= ? AND updatedAt <= ?
    `).get(start, end) as any;

    // Production metrics - bags completed in date range (cases × bags per case)
    const bagsRows = this.db.prepare(`
      SELECT bagSize, completedCases
      FROM work_orders
      WHERE completedCases > 0
        AND status = 'Completed'
        AND updatedAt >= ? AND updatedAt <= ?
    `).all(start, end) as any[];
    const totalBags = bagsRows.reduce((sum, row) => {
      const bagsPerCase = this.parseBagsPerCase(row.bagSize);
      return sum + (row.completedCases * bagsPerCase);
    }, 0);

    // Production metrics - cases completed YTD (Jan 1 to today)
    const casesCompletedYTD = this.db.prepare(`
      SELECT COALESCE(SUM(completedCases), 0) as total
      FROM work_orders
      WHERE completedCases > 0
        AND status = 'Completed'
        AND updatedAt >= ? AND updatedAt <= ?
    `).get(ytdStart, ytdEnd) as any;

    // Bags YTD
    const bagsYTDRows = this.db.prepare(`
      SELECT bagSize, completedCases
      FROM work_orders
      WHERE completedCases > 0
        AND status = 'Completed'
        AND updatedAt >= ? AND updatedAt <= ?
    `).all(ytdStart, ytdEnd) as any[];
    const totalBagsYTD = bagsYTDRows.reduce((sum, row) => {
      const bagsPerCase = this.parseBagsPerCase(row.bagSize);
      return sum + (row.completedCases * bagsPerCase);
    }, 0);

    // Best performing line YTD
    const bestLine = this.db.prepare(`
      SELECT line, COALESCE(SUM(completedCases), 0) as totalCases
      FROM work_orders
      WHERE completedCases > 0
        AND status = 'Completed'
        AND updatedAt >= ? AND updatedAt <= ?
      GROUP BY line
      ORDER BY totalCases DESC
      LIMIT 1
    `).get(ytdStart, ytdEnd) as any;

    return {
      totalTrucksLoaded: outbound.length,
      totalTrucksOffloaded: inbound.length,
      totalPalletsLoaded,
      totalPalletsOffloaded,
      avgLoadTimeMinutes: Math.round(avgLoadTime),
      avgOffloadTimeMinutes: Math.round(avgOffloadTime),
      avgPalletsPerTruck: Math.round(avgPallets * 10) / 10,
      topOperators,
      topLineLeads,
      totalDockTimeHours: Math.round(totalDockHours * 10) / 10,
      dockUtilization,
      completedToday: completedCheckins.length,
      activeNow: activeNow.count,
      shippingReceivingLaborCostPerHour: currentShift && currentShift.status === 'active'
        ? ((this.getDepartmentLaborLive(today).departments.find((row: any) => row.department === 'warehouse')?.currentHourlyLaborCost) || 0)
        : (latestLabor ? latestLabor.shippingReceivingLaborCost : 0),
      productionLaborCostPerHour: currentShift && currentShift.status === 'active'
        ? ((this.getDepartmentLaborLive(today).departments.find((row: any) => row.department === 'production')?.currentHourlyLaborCost) || 0)
        : (latestLabor ? latestLabor.productionLaborCost : 0),
      totalShiftLaborCost: Math.round(totalShiftLaborCost * 100) / 100,
      laborCostYTD: Math.round(laborCostYTD * 100) / 100,
      laborCostPreviousDay: Math.round(laborCostPreviousDay * 100) / 100,
      currentHeadcount: currentShift && currentShift.status === 'active'
        ? (currentShift.currentTotalHeadcount || 0)
        : (latestLabor ? latestLabor.totalHeadcount : 0),
      warehouseHeadcount: currentShift && currentShift.status === 'active'
        ? (currentShift.currentWarehouseHeadcount || 0)
        : (latestLabor ? latestLabor.shippingReceivingHeadcount : 0),
      productionHeadcount: currentShift && currentShift.status === 'active'
        ? (currentShift.currentProductionHeadcount || 0)
        : (latestLabor ? latestLabor.productionHeadcount : 0),
      totalCasesCompleted: totalCasesCompleted.total || 0,
      totalBagsCompleted: totalBags,
      casesCompletedYTD: casesCompletedYTD.total || 0,
      bagsCompletedYTD: totalBagsYTD,
      bestPerformingLine: bestLine ? {
        lineNumber: bestLine.line,
        totalCases: bestLine.totalCases || 0
      } : null,
    };
  }

  // ========== PRODUCTION TOOLS METHODS ==========

  // Production Costing Analytics
  getProductionCostingAnalytics(startDate?: string, endDate?: string): any {
    const PROD_HOURLY_WAGE = 24.50;
    const SHARED_SUPPORT_HEADCOUNT = 6; // 2 taggers + 2 strappers + 1 floor lead + 1 lumper
    const managerHourlyOverhead = (
      DatabaseService.PACK_MANAGER_ANNUAL_SALARY + DatabaseService.ASSISTANT_PACK_MANAGER_ANNUAL_SALARY
    ) / DatabaseService.ANNUAL_WORK_HOURS;
    const today = getLocalISOString().split('T')[0];
    const start = startDate || today;
    const end = endDate ? `${endDate}T23:59:59` : `${today}T23:59:59`;

    // Get all work orders with completed cases in date range
    const workOrders = this.db.prepare(`
      SELECT * FROM work_orders
      WHERE completedCases > 0
        AND status = 'Completed'
        AND updatedAt >= ? AND updatedAt <= ?
    `).all(start, end) as any[];

    const activeLines = new Set<number>();
    workOrders.forEach(wo => {
      const lineNumber = Number(wo.line);
      if (Number.isFinite(lineNumber) && lineNumber > 0) {
        activeLines.add(lineNumber);
      }
    });
    const activeLineCount = activeLines.size > 0 ? activeLines.size : 1;
    const supportWorkersPerLine = SHARED_SUPPORT_HEADCOUNT / activeLineCount;
    const managerHourlyOverheadPerLine = managerHourlyOverhead / activeLineCount;

    // Aggregate by commodity/product
    const productBreakdown: Record<string, {
      product: string;
      totalCases: number;
      directLaborCost: number;
      supportLaborCost: number;
      totalLaborCost: number;
      costPerCase: number;
      totalOrders: number;
      avgCasesPerOrder: number;
      totalWorkers: number;
      totalLaborHours: number;
      avgWorkersPerOrder: number;
    }> = {};

    // Aggregate by bag size
    const bagSizeBreakdown: Record<string, {
      bagSize: string;
      totalCases: number;
      directLaborCost: number;
      supportLaborCost: number;
      totalLaborCost: number;
      costPerCase: number;
    }> = {};

    // Aggregate by customer
    const customerBreakdown: Record<string, {
      customer: string;
      totalCases: number;
      directLaborCost: number;
      supportLaborCost: number;
      totalLaborCost: number;
      costPerCase: number;
    }> = {};

    // Line efficiency
    const lineBreakdown: Record<number, {
      lineNumber: number;
      totalCases: number;
      totalBags: number;
      directLaborCost: number;
      supportLaborCost: number;
      totalLaborCost: number;
      costPerCase: number;
      totalTimeHours: number;
      casesPerHour: number;
      bagsPerHour: number;
      overKpi?: boolean;
      kpiVariance?: number;
    }> = {};

    workOrders.forEach(wo => {
      // labor = number of workers; skip corrupted timers so they don't skew totals
      const timeHours = DatabaseService.getWorkOrderCompletedHours(wo);
      if (timeHours > DatabaseService.MAX_REASONABLE_WORK_ORDER_HOURS) return;
      const directLaborCost = (wo.labor || 0) * timeHours * PROD_HOURLY_WAGE;
      const supportLaborCost =
        supportWorkersPerLine * timeHours * PROD_HOURLY_WAGE +
        managerHourlyOverheadPerLine * timeHours;
      const laborCost = directLaborCost + supportLaborCost;

      // Product aggregation
      const productKey = wo.product || 'Unknown Product';
      if (!productBreakdown[productKey]) {
        productBreakdown[productKey] = {
          product: productKey,
          totalCases: 0,
          directLaborCost: 0,
          supportLaborCost: 0,
          totalLaborCost: 0,
          costPerCase: 0,
          totalOrders: 0,
          avgCasesPerOrder: 0,
          totalWorkers: 0,
          totalLaborHours: 0,
          avgWorkersPerOrder: 0,
        };
      }
      productBreakdown[productKey].totalCases += wo.completedCases;
      productBreakdown[productKey].directLaborCost += directLaborCost;
      productBreakdown[productKey].supportLaborCost += supportLaborCost;
      productBreakdown[productKey].totalLaborCost += laborCost;
      productBreakdown[productKey].totalOrders++;
      productBreakdown[productKey].totalWorkers += (wo.labor || 0);
      productBreakdown[productKey].totalLaborHours += timeHours * (wo.labor || 0);

      // Bag size aggregation
      const bagKey = wo.bagSize || 'Unknown Size';
      if (!bagSizeBreakdown[bagKey]) {
        bagSizeBreakdown[bagKey] = {
          bagSize: bagKey,
          totalCases: 0,
          directLaborCost: 0,
          supportLaborCost: 0,
          totalLaborCost: 0,
          costPerCase: 0,
        };
      }
      bagSizeBreakdown[bagKey].totalCases += wo.completedCases;
      bagSizeBreakdown[bagKey].directLaborCost += directLaborCost;
      bagSizeBreakdown[bagKey].supportLaborCost += supportLaborCost;
      bagSizeBreakdown[bagKey].totalLaborCost += laborCost;

      // Customer aggregation
      const customerKey = wo.customer || 'Unknown Customer';
      if (!customerBreakdown[customerKey]) {
        customerBreakdown[customerKey] = {
          customer: customerKey,
          totalCases: 0,
          directLaborCost: 0,
          supportLaborCost: 0,
          totalLaborCost: 0,
          costPerCase: 0,
        };
      }
      customerBreakdown[customerKey].totalCases += wo.completedCases;
      customerBreakdown[customerKey].directLaborCost += directLaborCost;
      customerBreakdown[customerKey].supportLaborCost += supportLaborCost;
      customerBreakdown[customerKey].totalLaborCost += laborCost;

      // Line aggregation
      if (!lineBreakdown[wo.line]) {
        lineBreakdown[wo.line] = {
          lineNumber: wo.line,
          totalCases: 0,
          totalBags: 0,
          directLaborCost: 0,
          supportLaborCost: 0,
          totalLaborCost: 0,
          costPerCase: 0,
          totalTimeHours: 0,
          casesPerHour: 0,
          bagsPerHour: 0,
        };
      }
      const bagsPerCase = this.parseBagsPerCase(wo.bagSize);
      lineBreakdown[wo.line].totalCases += wo.completedCases;
      lineBreakdown[wo.line].totalBags += wo.completedCases * bagsPerCase;
      lineBreakdown[wo.line].directLaborCost += directLaborCost;
      lineBreakdown[wo.line].supportLaborCost += supportLaborCost;
      lineBreakdown[wo.line].totalLaborCost += laborCost;
      lineBreakdown[wo.line].totalTimeHours += timeHours;
    });

    // Calculate cost per case for each category
    Object.values(productBreakdown).forEach(p => {
      p.costPerCase = p.totalCases > 0 ? p.totalLaborCost / p.totalCases : 0;
      p.avgCasesPerOrder = p.totalOrders > 0 ? p.totalCases / p.totalOrders : 0;
      p.avgWorkersPerOrder = p.totalOrders > 0 ? p.totalWorkers / p.totalOrders : 0;
    });

    Object.values(bagSizeBreakdown).forEach(b => {
      b.costPerCase = b.totalCases > 0 ? b.totalLaborCost / b.totalCases : 0;
    });

    Object.values(customerBreakdown).forEach(c => {
      c.costPerCase = c.totalCases > 0 ? c.totalLaborCost / c.totalCases : 0;
    });

    Object.values(lineBreakdown).forEach(l => {
      l.costPerCase = l.totalCases > 0 ? l.totalLaborCost / l.totalCases : 0;
      l.casesPerHour = l.totalTimeHours > 0 ? l.totalCases / l.totalTimeHours : 0;
      l.bagsPerHour = l.totalTimeHours > 0 ? l.totalBags / l.totalTimeHours : 0;
      l.kpiVariance = l.costPerCase - DatabaseService.PROD_COST_KPI_PER_CASE;
      l.overKpi = l.kpiVariance > 0;
    });

    // Sort arrays
    const products = Object.values(productBreakdown).sort((a, b) => b.totalCases - a.totalCases);
    const bagSizes = Object.values(bagSizeBreakdown).sort((a, b) => b.totalCases - a.totalCases);
    const customers = Object.values(customerBreakdown).sort((a, b) => b.totalCases - a.totalCases);
    const lines = Object.values(lineBreakdown).sort((a, b) => a.lineNumber - b.lineNumber);

    // Overall totals
    const totalCases = workOrders.reduce((sum, wo) => sum + wo.completedCases, 0);
    const totalDirectLaborCost = Object.values(productBreakdown).reduce((sum, p) => sum + p.directLaborCost, 0);
    const totalSupportLaborCost = Object.values(productBreakdown).reduce((sum, p) => sum + p.supportLaborCost, 0);
    const totalLaborCost = totalDirectLaborCost + totalSupportLaborCost;
    const avgCostPerCase = totalCases > 0 ? totalLaborCost / totalCases : 0;

    // Best/worst performers by cost efficiency
    const bestProduct = products.length > 0 ? products.reduce((best, p) => p.costPerCase < best.costPerCase ? p : best) : null;
    const worstProduct = products.length > 0 ? products.reduce((worst, p) => p.costPerCase > worst.costPerCase ? p : worst) : null;

    return {
      dateRange: { start: startDate || today, end: endDate || today },
      totals: {
        totalCases,
        directLaborCost: Math.round(totalDirectLaborCost * 100) / 100,
        supportLaborCost: Math.round(totalSupportLaborCost * 100) / 100,
        totalLaborCost: Math.round(totalLaborCost * 100) / 100,
        avgCostPerCase: Math.round(avgCostPerCase * 100) / 100,
        totalOrders: workOrders.length,
        activeLineCount,
        supportHeadcount: SHARED_SUPPORT_HEADCOUNT,
        managerHourlyOverhead: Math.round(managerHourlyOverhead * 100) / 100,
        kpiTargetCostPerCase: DatabaseService.PROD_COST_KPI_PER_CASE,
      },
      byProduct: products,
      byBagSize: bagSizes,
      byCustomer: customers,
      byLine: lines,
      bestPerformer: bestProduct,
      worstPerformer: worstProduct,
    };
  }

  // Work Orders
  async getWorkOrders(date?: string, startDate?: string, endDate?: string): Promise<any[]> {
    if (date) {
      return this.db.prepare('SELECT * FROM work_orders WHERE date = ? ORDER BY line, slot').all(date);
    }
    if (startDate && endDate) {
      return this.db.prepare('SELECT * FROM work_orders WHERE date >= ? AND date <= ? ORDER BY date, line, slot').all(startDate, endDate);
    }
    return this.db.prepare('SELECT * FROM work_orders ORDER BY line, slot').all();
  }

  async getWorkOrderById(id: string): Promise<any | null> {
    return this.db.prepare('SELECT * FROM work_orders WHERE id = ?').get(id) || null;
  }

  async createWorkOrder(workOrder: any): Promise<any> {
    try {
      console.log('🔧 createWorkOrder called with:', JSON.stringify(workOrder, null, 2));
      const now = getLocalISOString();
      const workOrderId = String(workOrder.id || '').trim();

      if (!workOrderId) {
        throw new Error('Sales Order Number is required');
      }
      
      const stmt = this.db.prepare(`
        INSERT INTO work_orders (
          id, line, slot, date, product, bagSize, plannedRunRate, customer, lead, countryOfOrigin, numPallets, 
          labor, priority, lot1, lot2, lot3, lot4, notes, status, 
          targetCases, completedCases, startTimestamp, elapsedMs, 
          isPaused, elapsedDisplay, createdAt, updatedAt, estimatedCompletionTime
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      try {
        console.log('  Attempting INSERT with ID:', workOrderId);
        stmt.run(
          workOrderId,
          workOrder.line,
          workOrder.slot,
          workOrder.date,
          workOrder.product || null,
          workOrder.bagSize || null,
          workOrder.plannedRunRate || null,
          workOrder.customer || null,
          workOrder.lead || null,
          workOrder.countryOfOrigin || null,
          workOrder.numPallets || null,
          workOrder.labor || null,
          workOrder.priority || null,
          workOrder.lot1 || null,
          workOrder.lot2 || null,
          workOrder.lot3 || null,
          workOrder.lot4 || null,
          workOrder.notes || null,
          workOrder.status || 'Scheduled',
          workOrder.targetCases || null,
          workOrder.completedCases || 0,
          workOrder.startTimestamp || null,
          workOrder.elapsedMs || 0,
          workOrder.isPaused ? 1 : 0,
          null,
          now,
          now,
          normalizeEstimatedCompletionTime(workOrder.estimatedCompletionTime)
        );

        const result = this.db.prepare('SELECT * FROM work_orders WHERE id = ?').get(workOrderId);
        console.log('  ✓ Work order created:', result);
        return result;
      } catch (insertError: any) {
        const isDuplicate = typeof insertError?.message === 'string'
          && insertError.message.includes('UNIQUE constraint failed: work_orders.id');
        if (isDuplicate) {
          throw new Error(`Work order ${workOrderId} already exists`);
        }
        throw insertError;
      }
    } catch (error) {
      console.error('❌ Error in createWorkOrder:', error);
      throw error;
    }
  }

  async updateWorkOrder(id: string, updates: any): Promise<any> {
    if (Object.prototype.hasOwnProperty.call(updates, 'estimatedCompletionTime')) {
      updates = { ...updates, estimatedCompletionTime: normalizeEstimatedCompletionTime(updates.estimatedCompletionTime) };
    }
    const now = getLocalISOString();
    const fields = [];
    const values = [];

    Object.keys(updates).forEach(key => {
      // Skip updatedAt since we'll add it manually
      if (key === 'updatedAt' || key === 'updated_at') return;
      
      fields.push(`${key} = ?`);
      // Convert boolean to integer for SQLite
      const value = updates[key];
      if (typeof value === 'boolean') {
        values.push(value ? 1 : 0);
      } else {
        values.push(value);
      }
    });

    fields.push('updatedAt = ?');
    values.push(now);
    values.push(id);

    const query = `UPDATE work_orders SET ${fields.join(', ')} WHERE id = ?`;
    this.db.prepare(query).run(...values);

    return this.db.prepare('SELECT * FROM work_orders WHERE id = ?').get(id) || null;
  }

  async incrementWorkOrderCase(id: string): Promise<any> {
    const now = getLocalISOString();
    const result = this.db.prepare(`
      UPDATE work_orders
      SET completedCases = COALESCE(completedCases, 0) + 1, updatedAt = ?
      WHERE id = ? AND status = 'Active'
    `).run(now, id);

    return result.changes > 0
      ? this.db.prepare('SELECT * FROM work_orders WHERE id = ?').get(id) || null
      : null;
  }

  async deleteWorkOrder(id: string): Promise<boolean> {
    const result = this.db.prepare('DELETE FROM work_orders WHERE id = ?').run(id);
    return result.changes > 0;
  }

  async getPalletTrackerOrders(): Promise<any[]> {
    return this.db.prepare(`
      SELECT id, line, date, product, customer, status
      FROM work_orders
      WHERE status IN ('Scheduled', 'Active')
      ORDER BY date DESC, line ASC, slot ASC
      LIMIT 200
    `).all();
  }

  async getPalletLocationInventory(): Promise<PalletLocationInventory> {
    this.db.transaction(() => {
      const migrationKey = 'legacy-pallet-scans-to-location-inventory-v1';
      const applied = this.db.prepare('SELECT migrationKey FROM pallet_tracker_migrations WHERE migrationKey = ?').get(migrationKey);
      if (applied) return;
      const now = getLocalISOString();
      this.db.prepare(`
        INSERT OR IGNORE INTO pallet_tracker_inventory (palletTag, locationType, receivedAt, updatedAt)
        SELECT event.palletTag, 'RECEIVING', event.scannedAt, ?
        FROM pallet_tracker_events event
        INNER JOIN (
          SELECT palletTag, MAX(id) AS latestId
          FROM pallet_tracker_events
          WHERE orderType = 'INV' AND orderId = 'GENERAL'
          GROUP BY palletTag
        ) latest ON latest.latestId = event.id
        WHERE event.direction IN ('IN', 'COUNT')
      `).run(now);
      this.db.prepare(`
        INSERT INTO pallet_tracker_location_events (action, palletTag, toLocation, scannedBy, scannedAt)
        SELECT CASE direction WHEN 'IN' THEN 'RECEIVED' WHEN 'COUNT' THEN 'COUNTED' ELSE 'SHIPPED' END,
          palletTag, CASE WHEN direction IN ('IN', 'COUNT') THEN 'RECEIVING' ELSE NULL END,
          scannedBy, scannedAt
        FROM pallet_tracker_events
        WHERE orderType = 'INV' AND orderId = 'GENERAL'
      `).run();
      this.db.prepare('INSERT INTO pallet_tracker_migrations (migrationKey, appliedAt) VALUES (?, ?)').run(migrationKey, now);
    })();
    const locations = this.db.prepare(`
      SELECT * FROM pallet_tracker_locations WHERE isActive = 1
      ORDER BY CASE locationType WHEN 'COOLER' THEN 0 ELSE 1 END, coolerPlacard, placardCode
    `).all() as PalletLocationInventory['locations'];
    const pallets = this.db.prepare(`
      SELECT * FROM pallet_tracker_inventory
      ORDER BY locationType, coolerPlacard, lanePlacard, position, palletTag
    `).all() as InventoryPallet[];
    const recentEvents = this.db.prepare(`
      SELECT * FROM pallet_tracker_location_events ORDER BY id DESC LIMIT 50
    `).all() as PalletLocationInventory['recentEvents'];
    return { locations, pallets, recentEvents };
  }

  async getPalletLocationHistory(searchValue?: string, customerValue?: string): Promise<PalletInventoryHistory> {
    const inventory = await this.getPalletLocationInventory();
    const search = String(searchValue || '').trim();
    const customer = String(customerValue || '').trim();
    const searchPattern = `%${search}%`;
    const events = this.db.prepare(`
      SELECT * FROM pallet_tracker_location_events
      WHERE (? = '' OR COALESCE(NULLIF(TRIM(customer), ''), 'Unassigned') = ?)
        AND (? = '' OR palletTag LIKE ? OR customer LIKE ? OR action LIKE ? OR fromLocation LIKE ?
        OR toLocation LIKE ? OR referenceNumber LIKE ? OR scannedBy LIKE ?)
      ORDER BY id DESC
    `).all(customer, customer, search, searchPattern, searchPattern, searchPattern, searchPattern, searchPattern, searchPattern, searchPattern) as PalletInventoryHistory['events'];
    const historicalCustomers = this.db.prepare('SELECT DISTINCT customer FROM pallet_tracker_location_events WHERE palletTag IS NOT NULL')
      .all() as Array<{ customer: string | null }>;
    const customers = Array.from(new Set([...inventory.pallets, ...historicalCustomers].map(row => inventoryCustomer(row.customer))))
      .sort((first, second) => first.localeCompare(second));
    return {
      ...inventory, events, customers,
      pallets: inventory.pallets.filter(pallet => !customer || inventoryCustomer(pallet.customer) === customer),
      recentEvents: inventory.recentEvents.filter(event => !customer || inventoryCustomer(event.customer) === customer),
    };
  }

  async receivePalletIntoReceiving(payload: ReceivePalletInput): Promise<InventoryPallet> {
    const palletTag = String(payload.palletTag || '').trim();
    const customer = String(payload.customer || '').trim();
    const scannedBy = String(payload.scannedBy || '').trim() || 'Unknown';
    const coolerPlacard = String(payload.coolerPlacard || '').trim();
    const cases = requirePalletCases(payload.cases);
    if (!palletTag) throw new Error('Pallet tag is required');
    if (!customer) throw new Error('Customer is required when receiving a pallet');
    if (!coolerPlacard) throw new Error('Cooler is required when receiving a pallet');
    const now = getLocalISOString();
    const receive = this.db.transaction(() => {
      const existing = this.db.prepare('SELECT palletTag FROM pallet_tracker_inventory WHERE palletTag = ?').get(palletTag);
      if (existing) throw new Error(`Pallet ${palletTag} is already in inventory`);
      const cooler = this.db.prepare(`
        SELECT placardCode FROM pallet_tracker_locations
        WHERE placardCode = ? AND locationType = 'COOLER' AND isActive = 1
      `).get(coolerPlacard);
      if (!cooler) throw new Error(`Cooler ${coolerPlacard} is not configured`);
      this.db.prepare(`
        INSERT INTO pallet_tracker_inventory (palletTag, customer, cases, locationType, coolerPlacard, receivedAt, updatedAt)
        VALUES (?, ?, ?, 'COOLER', ?, ?, ?)
      `).run(palletTag, customer, cases, coolerPlacard, now, now);
      this.db.prepare(`
        INSERT INTO pallet_tracker_location_events (action, palletTag, customer, cases, remainingCases, toLocation, scannedBy, scannedAt)
        VALUES ('RECEIVED', ?, ?, ?, ?, ?, ?, ?)
      `).run(palletTag, customer, cases, cases, coolerPlacard, scannedBy, now);
      return this.db.prepare('SELECT * FROM pallet_tracker_inventory WHERE palletTag = ?').get(palletTag) as InventoryPallet;
    });
    return receive.immediate();
  }

  async movePalletToLane(payload: {
    palletTag: string; coolerPlacard: string; lanePlacard: string; scannedBy: string;
  }): Promise<any> {
    const palletTag = String(payload.palletTag || '').trim();
    const coolerPlacard = String(payload.coolerPlacard || '').trim();
    const lanePlacard = String(payload.lanePlacard || '').trim();
    const scannedBy = String(payload.scannedBy || '').trim() || 'Unknown';
    if (!palletTag || !coolerPlacard || !lanePlacard) throw new Error('Pallet, cooler, and lane scans are required');
    const now = getLocalISOString();
    const move = this.db.transaction(() => {
      const pallet = this.db.prepare('SELECT * FROM pallet_tracker_inventory WHERE palletTag = ?').get(palletTag) as any;
      if (!pallet) throw new Error(`Pallet ${palletTag} is not in inventory. Receive it first.`);
      const cooler = this.db.prepare(`
        SELECT placardCode FROM pallet_tracker_locations
        WHERE placardCode = ? AND locationType = 'COOLER' AND isActive = 1
      `).get(coolerPlacard);
      if (!cooler) throw new Error(`Cooler placard ${coolerPlacard} is not configured`);
      const lane = this.db.prepare(`
        SELECT placardCode FROM pallet_tracker_locations
        WHERE placardCode = ? AND locationType = 'LANE' AND coolerPlacard = ? AND isActive = 1
      `).get(lanePlacard, coolerPlacard);
      if (!lane) throw new Error(`Lane placard ${lanePlacard} is not configured under cooler ${coolerPlacard}`);
      const occupied = new Set((this.db.prepare(`
        SELECT position FROM pallet_tracker_inventory WHERE lanePlacard = ?
      `).all(lanePlacard) as Array<{ position: number }>).map((slot) => Number(slot.position)));
      let position = 1;
      while (position <= 10 && occupied.has(position)) position += 1;
      if (position > 10) throw new Error(`Lane ${lanePlacard} is full (10 of 10 pallet positions)`);
      const fromLocation = pallet.locationType === 'RECEIVING'
        ? 'RECEIVING'
        : `${pallet.coolerPlacard}/${pallet.lanePlacard}/${pallet.position}`;
      this.db.prepare(`
        UPDATE pallet_tracker_inventory
        SET locationType = 'COOLER', coolerPlacard = ?, lanePlacard = ?, position = ?, updatedAt = ?
        WHERE palletTag = ?
      `).run(coolerPlacard, lanePlacard, position, now, palletTag);
      this.db.prepare(`
        INSERT INTO pallet_tracker_location_events (action, palletTag, customer, fromLocation, toLocation, scannedBy, scannedAt)
        VALUES ('MOVED', ?, ?, ?, ?, ?, ?)
      `).run(palletTag, pallet.customer, fromLocation, `${coolerPlacard}/${lanePlacard}/${position}`, scannedBy, now);
      return this.db.prepare('SELECT * FROM pallet_tracker_inventory WHERE palletTag = ?').get(palletTag);
    });
    return move();
  }

  async shipPalletFromInventory(payload: ShipPalletInput): Promise<PalletShipment> {
    const palletTag = String(payload.palletTag || '').trim();
    const referenceNumber = String(payload.referenceNumber || '').trim();
    const scannedBy = String(payload.scannedBy || '').trim() || 'Unknown';
    const cases = requirePalletCases(payload.cases, 'Cases to ship');
    const startingCases = payload.startingCases === undefined ? undefined : requirePalletCases(payload.startingCases, 'Current pallet cases');
    if (!palletTag || !referenceNumber) throw new Error('Pallet tag and sales order or pick ticket are required');
    const now = getLocalISOString();
    const ship = this.db.transaction(() => {
      const pallet = this.db.prepare('SELECT * FROM pallet_tracker_inventory WHERE palletTag = ?').get(palletTag) as InventoryPallet | undefined;
      if (!pallet) throw new Error(`Pallet ${palletTag} is not in inventory`);
      if (pallet.cases != null && startingCases !== undefined) throw new Error('This pallet already has a case count. Refresh and scan it again.');
      if (pallet.cases == null && startingCases === undefined) throw new Error('Current pallet case count is not recorded. Enter it before shipping.');
      const availableCases = requirePalletCases(pallet.cases ?? startingCases, 'Current pallet cases');
      if (cases > availableCases) throw new Error(`Only ${availableCases} cases are available on pallet ${palletTag}`);
      const remainingCases = availableCases - cases;
      const fromLocation = palletStorageLocation(pallet);
      if (pallet.cases == null) {
        this.db.prepare(`
          INSERT INTO pallet_tracker_location_events (action, palletTag, customer, cases, remainingCases, toLocation, scannedBy, scannedAt)
          VALUES ('COUNTED', ?, ?, ?, ?, ?, ?, ?)
        `).run(palletTag, pallet.customer, availableCases, availableCases, fromLocation, scannedBy, now);
      }
      if (remainingCases === 0) {
        this.db.prepare('DELETE FROM pallet_tracker_inventory WHERE palletTag = ?').run(palletTag);
      } else {
        this.db.prepare('UPDATE pallet_tracker_inventory SET cases = ?, updatedAt = ? WHERE palletTag = ?')
          .run(remainingCases, now, palletTag);
      }
      this.db.prepare(`
        INSERT INTO pallet_tracker_location_events (action, palletTag, customer, cases, remainingCases, fromLocation, referenceNumber, scannedBy, scannedAt)
        VALUES ('SHIPPED', ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(palletTag, pallet.customer, cases, remainingCases, fromLocation, referenceNumber, scannedBy, now);
      return { palletTag, customer: pallet.customer, cases, remainingCases, fromLocation, referenceNumber, scannedBy, scannedAt: now };
    });
    return ship.immediate();
  }

  async configurePalletLocation(payload: {
    locationType: 'COOLER' | 'LANE'; palletTag: string; coolerPlacard?: string; scannedBy: string;
  }): Promise<any> {
    const locationType = payload.locationType;
    const placardCode = String(payload.palletTag || '').trim();
    const coolerPlacard = String(payload.coolerPlacard || '').trim();
    const scannedBy = String(payload.scannedBy || '').trim() || 'Unknown';
    if (!['COOLER', 'LANE'].includes(locationType) || !placardCode) throw new Error('Location type and placard scan are required');
    if (locationType === 'LANE' && !coolerPlacard) throw new Error('Select the parent cooler before scanning a lane placard');
    const now = getLocalISOString();
    const configure = this.db.transaction(() => {
      if (locationType === 'LANE') {
        const cooler = this.db.prepare(`
          SELECT placardCode FROM pallet_tracker_locations
          WHERE placardCode = ? AND locationType = 'COOLER' AND isActive = 1
        `).get(coolerPlacard);
        if (!cooler) throw new Error(`Cooler placard ${coolerPlacard} is not configured`);
      }
      const existing = this.db.prepare('SELECT * FROM pallet_tracker_locations WHERE placardCode = ?').get(placardCode) as any;
      if (existing?.isActive) throw new Error(`Placard ${placardCode} is already configured`);
      if (existing && existing.locationType !== locationType) throw new Error(`Placard ${placardCode} is already registered as a ${existing.locationType.toLowerCase()}`);
      if (existing) {
        this.db.prepare(`UPDATE pallet_tracker_locations SET coolerPlacard = ?, isActive = 1, updatedAt = ? WHERE placardCode = ?`)
          .run(locationType === 'LANE' ? coolerPlacard : null, now, placardCode);
      } else {
        this.db.prepare(`
          INSERT INTO pallet_tracker_locations (placardCode, locationType, coolerPlacard, isActive, createdAt, updatedAt)
          VALUES (?, ?, ?, 1, ?, ?)
        `).run(placardCode, locationType, locationType === 'LANE' ? coolerPlacard : null, now, now);
      }
      this.db.prepare(`
        INSERT INTO pallet_tracker_location_events (action, toLocation, scannedBy, scannedAt)
        VALUES ('LOCATION_ADDED', ?, ?, ?)
      `).run(`${locationType}/${placardCode}${locationType === 'LANE' ? `/${coolerPlacard}` : ''}`, scannedBy, now);
      return this.db.prepare('SELECT * FROM pallet_tracker_locations WHERE placardCode = ?').get(placardCode);
    });
    return configure();
  }

  async removePalletLocation(placardCodeValue: string, scannedByValue: string): Promise<any> {
    const placardCode = String(placardCodeValue || '').trim();
    const scannedBy = String(scannedByValue || '').trim() || 'Unknown';
    const now = getLocalISOString();
    const remove = this.db.transaction(() => {
      const location = this.db.prepare(`
        SELECT * FROM pallet_tracker_locations WHERE placardCode = ? AND isActive = 1
      `).get(placardCode) as any;
      if (!location) throw new Error(`Active location ${placardCode} was not found`);
      const stock = location.locationType === 'COOLER'
        ? this.db.prepare('SELECT palletTag FROM pallet_tracker_inventory WHERE coolerPlacard = ? LIMIT 1').get(placardCode)
        : this.db.prepare('SELECT palletTag FROM pallet_tracker_inventory WHERE lanePlacard = ? LIMIT 1').get(placardCode);
      if (stock) throw new Error(`Location ${placardCode} still contains pallets; move or ship them first`);
      if (location.locationType === 'COOLER') {
        const child = this.db.prepare(`
          SELECT placardCode FROM pallet_tracker_locations WHERE coolerPlacard = ? AND locationType = 'LANE' AND isActive = 1 LIMIT 1
        `).get(placardCode);
        if (child) throw new Error(`Remove the cooler's active lanes before removing cooler ${placardCode}`);
      }
      this.db.prepare('UPDATE pallet_tracker_locations SET isActive = 0, updatedAt = ? WHERE placardCode = ?').run(now, placardCode);
      this.db.prepare(`
        INSERT INTO pallet_tracker_location_events (action, fromLocation, scannedBy, scannedAt)
        VALUES ('LOCATION_REMOVED', ?, ?, ?)
      `).run(`${location.locationType}/${placardCode}`, scannedBy, now);
      return { placardCode, locationType: location.locationType, removed: true };
    });
    return remove();
  }

  async recordPalletTrackerScan(payload: {
    action?: 'RECEIVED' | 'COUNT' | 'OUTBOUND' | 'IN' | 'OUT';
    line?: number | null;
    palletTag: string;
    scannedBy: string;
    scannerSource?: string;
    notes?: string;
  }): Promise<any> {
    const now = getLocalISOString();
    const orderType = 'INV';
    const orderId = 'GENERAL';
    const palletTag = String(payload.palletTag || '').trim();
    const rawAction = String(payload.action || 'RECEIVED').toUpperCase();
    const direction = rawAction === 'OUT' || rawAction === 'OUTBOUND'
      ? 'OUT'
      : rawAction === 'COUNT' || rawAction === 'AUDIT' || rawAction === 'INVENTORY'
        ? 'COUNT'
        : 'IN';
    const scannedBy = String(payload.scannedBy || '').trim() || 'Unknown';
    const scannerSource = String(payload.scannerSource || 'wireless').trim() || 'wireless';

    if (!palletTag) {
      throw new Error('Pallet tag is required');
    }

    const latestForTag = this.db.prepare(`
      SELECT direction, scannedAt
      FROM pallet_tracker_events
      WHERE orderType = ? AND orderId = ? AND palletTag = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(orderType, orderId, palletTag) as any;

    if (direction === 'IN' && latestForTag && latestForTag.direction !== 'OUT') {
      throw new Error(`Pallet ${palletTag} is already in inventory`);
    }

    if (direction === 'COUNT' && !latestForTag) {
      throw new Error(`Pallet tag ${palletTag} not found in inventory history`);
    }

    if (direction === 'COUNT' && latestForTag?.direction === 'OUT') {
      throw new Error(`Pallet ${palletTag} has already been shipped outbound`);
    }

    if (direction === 'OUT' && !latestForTag) {
      throw new Error(`Pallet tag ${palletTag} not found in inventory. Receive it first.`);
    }

    if (direction === 'OUT' && latestForTag?.direction === 'OUT') {
      throw new Error(`Duplicate OUTBOUND scan for pallet ${palletTag}`);
    }

    const result = this.db.prepare(`
      INSERT INTO pallet_tracker_events (
        orderType, orderId, line, palletTag, direction, scannedBy, scannedAt, scannerSource, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      orderType,
      orderId,
      payload.line ?? null,
      palletTag,
      direction,
      scannedBy,
      now,
      scannerSource,
      payload.notes || null
    );

    return this.db.prepare('SELECT * FROM pallet_tracker_events WHERE id = ?').get(result.lastInsertRowid);
  }

  async getPalletTrackerSummary(
    options?: {
      search?: string;
      startDate?: string;
      endDate?: string;
      limit?: number;
      offset?: number;
    }
  ): Promise<any> {
    const normalizedType = 'INV';
    const normalizedOrderId = 'GENERAL';
    const normalizedSearch = String(options?.search || '').trim();
    const normalizedStartDate = String(options?.startDate || '').trim();
    const normalizedEndDate = String(options?.endDate || '').trim();
    const limit = Math.min(Math.max(Number(options?.limit || 25), 1), 100);
    const offset = Math.max(Number(options?.offset || 0), 0);

    const whereClauses = ['orderType = ?', 'orderId = ?'];
    const params: any[] = [normalizedType, normalizedOrderId];

    if (normalizedSearch) {
      whereClauses.push('(palletTag LIKE ? OR scannedBy LIKE ?)');
      params.push(`%${normalizedSearch}%`, `%${normalizedSearch}%`);
    }

    if (normalizedStartDate) {
      whereClauses.push('scannedAt >= ?');
      params.push(`${normalizedStartDate}T00:00:00`);
    }

    if (normalizedEndDate) {
      const nextDay = new Date(`${normalizedEndDate}T00:00:00`);
      nextDay.setDate(nextDay.getDate() + 1);
      whereClauses.push('scannedAt < ?');
      params.push(getLocalISOString(nextDay).slice(0, 19));
    }

    const whereSql = whereClauses.join(' AND ');

    const counts = this.db.prepare(`
      SELECT
        SUM(CASE WHEN direction = 'IN' THEN 1 ELSE 0 END) AS inCount,
        SUM(CASE WHEN direction = 'OUT' THEN 1 ELSE 0 END) AS outCount,
        SUM(CASE WHEN direction = 'COUNT' THEN 1 ELSE 0 END) AS countScanCount,
        MAX(scannedAt) AS lastScannedAt
      FROM pallet_tracker_events
      WHERE ${whereSql}
    `).get(...params) as any;

    const totalResult = this.db.prepare(`
      SELECT COUNT(*) AS totalCount
      FROM pallet_tracker_events
      WHERE ${whereSql}
    `).get(...params) as any;

    const recent = this.db.prepare(`
      SELECT *
      FROM pallet_tracker_events
      WHERE ${whereSql}
      ORDER BY scannedAt DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    const inCount = Number(counts?.inCount || 0);
    const outCount = Number(counts?.outCount || 0);
    const countScanCount = Number(counts?.countScanCount || 0);
    const totalCount = Number(totalResult?.totalCount || 0);

    const onHandResult = this.db.prepare(`
      WITH latest AS (
        SELECT e.palletTag, e.direction
        FROM pallet_tracker_events e
        INNER JOIN (
          SELECT palletTag, MAX(id) AS latestId
          FROM pallet_tracker_events
          WHERE orderType = ? AND orderId = ?
          GROUP BY palletTag
        ) grouped ON grouped.latestId = e.id
      )
      SELECT COUNT(*) AS onHandCount
      FROM latest
      WHERE direction IN ('IN', 'COUNT')
    `).get(normalizedType, normalizedOrderId) as any;

    return {
      orderType: normalizedType,
      orderId: normalizedOrderId,
      receivedCount: inCount,
      countScanCount,
      outboundCount: outCount,
      onHandCount: Number(onHandResult?.onHandCount || 0),
      inCount,
      outCount,
      netWip: inCount - outCount,
      lastScannedAt: counts?.lastScannedAt || null,
      recentCount: totalCount,
      recentPage: Math.floor(offset / limit) + 1,
      recentPageSize: limit,
      appliedFilters: {
        search: normalizedSearch,
        startDate: normalizedStartDate || null,
        endDate: normalizedEndDate || null,
      },
      recent,
    };
  }

  // Production Downtime
  async createDowntime(downtime: any): Promise<any> {
    const now = getLocalISOString();
    const parsedStart = downtime.startTime ? new Date(downtime.startTime) : new Date();
    const startTime = Number.isNaN(parsedStart.getTime()) ? now : getLocalISOString(parsedStart);
    const stmt = this.db.prepare(`
      INSERT INTO production_downtime (
        line, reason, startTime, notes, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);

    const result = stmt.run(
      downtime.line,
      downtime.reason,
      startTime,
      downtime.notes || null,
      now,
      now
    );

    return this.db.prepare('SELECT * FROM production_downtime WHERE id = ?').get(result.lastInsertRowid);
  }

  async getDowntimes(filters?: { line?: number; startDate?: string; endDate?: string }): Promise<any[]> {
    let query = 'SELECT * FROM production_downtime WHERE 1=1';
    const params: any[] = [];

    if (filters?.line) {
      query += ' AND line = ?';
      params.push(filters.line);
    }
    if (filters?.startDate && filters?.endDate) {
      query += ` AND (
        (startTime >= ? AND startTime <= ?)
        OR (endTime IS NOT NULL AND endTime >= ? AND endTime <= ?)
        OR (startTime <= ? AND (endTime IS NULL OR endTime >= ?))
      )`;
      params.push(filters.startDate, filters.endDate, filters.startDate, filters.endDate, filters.startDate, filters.startDate);
    } else if (filters?.startDate) {
      query += ' AND (startTime >= ? OR (endTime IS NOT NULL AND endTime >= ?) OR endTime IS NULL)';
      params.push(filters.startDate, filters.startDate);
    } else if (filters?.endDate) {
      query += ' AND startTime <= ?';
      params.push(filters.endDate);
    }

    query += ' ORDER BY startTime DESC';
    console.log('getDowntimes query:', query, 'params:', params);

    const result = this.db.prepare(query).all(...params);
    console.log('getDowntimes returned', result.length, 'records');
    return result;
  }

  async endDowntime(id: number): Promise<any> {
    console.log('endDowntime called for ID:', id);
    const downtime = this.db.prepare('SELECT * FROM production_downtime WHERE id = ?').get(id) as any;
    if (!downtime) {
      console.error('Downtime record not found:', id);
      throw new Error('Downtime record not found');
    }

    console.log('Found downtime record:', downtime);
    const now = getLocalISOString();
    const startTime = new Date(downtime.startTime).getTime();
    if (Number.isNaN(startTime)) {
      throw new Error('Downtime start time is invalid');
    }
    const endTime = new Date(now).getTime();
    const durationMinutes = Math.max(0, Math.round((endTime - startTime) / 60000));
    console.log('Calculated duration:', durationMinutes, 'minutes');

    this.db.prepare(`
      UPDATE production_downtime 
      SET endTime = ?, durationMinutes = ?, updatedAt = ?
      WHERE id = ?
    `).run(now, durationMinutes, now, id);

    const updated = this.db.prepare('SELECT * FROM production_downtime WHERE id = ?').get(id) as any;
    console.log('Updated downtime:', updated);
    return updated;
  }

  // Production Dock Statuses
  async getProductionDockStatuses(): Promise<any[]> {
    return this.db.prepare('SELECT * FROM production_dock_statuses ORDER BY dockNumber').all();
  }

  async updateProductionDockStatus(dockNumber: number, updates: any): Promise<any> {
    const now = getLocalISOString();
    const fields = [];
    const values = [];

    Object.keys(updates).forEach(key => {
      fields.push(`${key} = ?`);
      values.push(updates[key]);
    });

    fields.push('updatedAt = ?');
    values.push(now);
    values.push(dockNumber);

    const query = `UPDATE production_dock_statuses SET ${fields.join(', ')} WHERE dockNumber = ?`;
    this.db.prepare(query).run(...values);

    return this.db.prepare('SELECT * FROM production_dock_statuses WHERE dockNumber = ?').get(dockNumber) || null;
  }

  // Production Dock Appointments
  async getProductionDockAppointments(date?: string): Promise<any[]> {
    if (date) {
      return this.db.prepare('SELECT * FROM production_dock_appointments WHERE appointmentDate = ? ORDER BY appointmentTime').all(date);
    }
    return this.db.prepare('SELECT * FROM production_dock_appointments ORDER BY appointmentDate, appointmentTime').all();
  }

  async createProductionDockAppointment(appointment: any): Promise<any> {
    const now = getLocalISOString();
    const stmt = this.db.prepare(`
      INSERT INTO production_dock_appointments (
        id, company, dockNumber, type, commodity, pickupNumber, 
        palletCount, notes, appointmentDate, appointmentTime, 
        createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      appointment.id || Date.now().toString(),
      appointment.company,
      appointment.dockNumber,
      appointment.type,
      appointment.commodity || null,
      appointment.pickupNumber || null,
      appointment.palletCount || null,
      appointment.notes || null,
      appointment.date,
      appointment.time,
      now,
      now
    );

    return this.db.prepare('SELECT * FROM production_dock_appointments WHERE id = ?').get(appointment.id || Date.now().toString());
  }

  async updateProductionDockAppointment(id: string, updates: any): Promise<any> {
    const now = getLocalISOString();
    const fields = [];
    const values = [];

    Object.keys(updates).forEach(key => {
      fields.push(`${key} = ?`);
      values.push(updates[key]);
    });

    fields.push('updatedAt = ?');
    values.push(now);
    values.push(id);

    const query = `UPDATE production_dock_appointments SET ${fields.join(', ')} WHERE id = ?`;
    this.db.prepare(query).run(...values);

    return this.db.prepare('SELECT * FROM production_dock_appointments WHERE id = ?').get(id) || null;
  }

  async deleteProductionDockAppointment(id: string): Promise<boolean> {
    const result = this.db.prepare('DELETE FROM production_dock_appointments WHERE id = ?').run(id);
    return result.changes > 0;
  }

  // Executive Authentication
  async verifyExecutivePin(pin: string): Promise<{ id: number; name: string; role: string } | null> {
    const exec = this.db.prepare('SELECT id, name, role FROM executives WHERE pin = ? AND isActive = 1').get(pin) as any;
    return exec || null;
  }

  async getExecutives(): Promise<any[]> {
    return this.db.prepare('SELECT id, name, isActive, createdAt FROM executives ORDER BY name').all();
  }

  // Session Management
  async createSession(userId: number): Promise<string> {
    const sessionToken = require('crypto').randomBytes(32).toString('hex');
    const now = getLocalISOString();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(); // 24 hours

    this.db.prepare(`
      INSERT INTO sessions (userId, sessionToken, createdAt, expiresAt, lastActivity)
      VALUES (?, ?, ?, ?, ?)
    `).run(userId, sessionToken, now, expiresAt, now);

    return sessionToken;
  }

  async validateSession(sessionToken: string): Promise<{ id: number; name: string; role: string } | null> {
    const result = this.db.prepare(`
      SELECT e.id, e.name, e.role, s.expiresAt, s.lastActivity
      FROM sessions s
      JOIN executives e ON e.id = s.userId
      WHERE s.sessionToken = ? AND e.isActive = 1
    `).get(sessionToken) as any;

    if (!result) return null;

    // Check if expired
    if (new Date(result.expiresAt) < new Date()) {
      this.db.prepare('DELETE FROM sessions WHERE sessionToken = ?').run(sessionToken);
      return null;
    }

    // Update last activity
    const now = getLocalISOString();
    this.db.prepare('UPDATE sessions SET lastActivity = ? WHERE sessionToken = ?').run(now, sessionToken);

    return { id: result.id, name: result.name, role: result.role };
  }

  async updateSessionActivity(sessionToken: string): Promise<void> {
    const now = getLocalISOString();
    this.db.prepare('UPDATE sessions SET lastActivity = ? WHERE sessionToken = ?').run(now, sessionToken);
  }

  async deleteSession(sessionToken: string): Promise<void> {
    this.db.prepare('DELETE FROM sessions WHERE sessionToken = ?').run(sessionToken);
  }

  async cleanupExpiredSessions(): Promise<void> {
    const now = getLocalISOString();
    this.db.prepare('DELETE FROM sessions WHERE expiresAt < ?').run(now);
  }

  async getActiveSessionUsers(): Promise<Array<{ id: number; name: string; role: string; lastActivity: string }>> {
    const rows = this.db.prepare(`
      SELECT e.id, e.name, e.role, s.lastActivity
      FROM sessions s
      JOIN executives e ON e.id = s.userId
      WHERE e.isActive = 1 AND s.expiresAt > ?
      ORDER BY s.lastActivity DESC
    `).all(getLocalISOString()) as any[];

    return rows.map((row) => ({
      id: Number(row.id),
      name: String(row.name),
      role: String(row.role),
      lastActivity: String(row.lastActivity),
    }));
  }

  async seedExecutives(): Promise<any[]> {
    // Delete existing executives
    this.db.prepare('DELETE FROM executives').run();
    
    const now = getLocalISOString();
    const executives = [
      { name: 'Phil Sr', pin: '14723', role: 'executive' },
      { name: 'Tyler', pin: '28591', role: 'executive' },
      { name: 'Phil Jr', pin: '36847', role: 'executive' },
      { name: 'Julia', pin: '45129', role: 'executive' },
      { name: 'Michelle', pin: '57263', role: 'executive' },
      { name: 'Izzy', pin: '69384', role: 'executive' },
      { name: 'John', pin: '78420', role: 'executive' },
      { name: 'Anthony Palma', pin: '24186', role: 'executive' },
      { name: 'Ryan', pin: '34090', role: 'executive' },
      { name: 'Victor Roman', pin: '86214', role: 'executive' },
      { name: 'Erasmo Sanchez', pin: '97531', role: 'executive' },
      { name: 'NJ Ship Receive', pin: '82147', role: 'manager' },
      { name: 'Sal', pin: '91356', role: 'manager' },
      { name: 'Jacob', pin: '53782', role: 'manager' }
    ];

    const insert = this.db.prepare(`
      INSERT INTO executives (name, pin, role, isActive, createdAt, updatedAt)
      VALUES (?, ?, ?, 1, ?, ?)
    `);

    for (const exec of executives) {
      insert.run(exec.name, exec.pin, exec.role, now, now);
    }
    
    console.log('✓ Force-seeded 13 users (10 executives + 3 managers)');
    return this.getExecutives();
  }

  async seedCompletedCheckins(): Promise<any> {
    console.log('🌱 Seeding historical dock data from Jan 2024 through Feb 2026...');
    
    const operators = ['Linwood', 'Jan Carlos', 'Sanchez', 'Dre', 'Kyle', 'Brian', 'Cesar', 'Mike', 'Carlos', 'Eric', 'Noe'];
    const companies = ['Sunkist', 'Wonderful Citrus', 'Limoneira', 'Sun Pacific', 'Bee Sweet Citrus'];
    const commodities = ['Lemons', 'Navels', 'Mandarins', 'Limes', 'Avocado'];
    const checkers = ['Sarah', 'Emma', 'Lisa', 'Maria'];
    const doors = [1, 2, 5, 11, 15, 17, 24, 26, 29, 31, 32]; // Common doors
    
    // Create historical data from Jan 1, 2024 through Feb 28, 2026 (over 2 years)
    const startDate = new Date('2024-01-01T08:00:00');
    const endDate = new Date('2026-02-28T17:00:00');
    const seedCount = 500; // Create 500 loads spread over 2 years
    
    const totalDays = Math.floor((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
    console.log(`📊 Creating ${seedCount} loads across ${totalDays} days...`);
    
    for (let i = 0; i < seedCount; i++) {
      // Random timestamp across the full date range
      const randomDay = Math.floor(Math.random() * totalDays);
      const hoursOffset = Math.floor(Math.random() * 10) + 6; // 6am-4pm
      const checkinTime = new Date(startDate);
      checkinTime.setDate(checkinTime.getDate() + randomDay);
      checkinTime.setHours(hoursOffset, Math.floor(Math.random() * 60), 0, 0);
      
      const loadDuration = Math.floor(Math.random() * 45) + 15; // 15-60 minutes
      const closeTime = new Date(checkinTime.getTime() + loadDuration * 60 * 1000);
      
      const operator = operators[Math.floor(Math.random() * operators.length)];
      const company = companies[Math.floor(Math.random() * companies.length)];
      const commodity = commodities[Math.floor(Math.random() * commodities.length)];
      const checker = checkers[Math.floor(Math.random() * checkers.length)];
      const type = Math.random() > 0.5 ? 'Inbound' : 'Outbound';
      const pallets = Math.floor(Math.random() * 20) + 5; // 5-25 pallets
      const doorId = doors[Math.floor(Math.random() * doors.length)];
      
      // Create the checkin
      const result = this.db.prepare(`
        INSERT INTO dock_checkins (
          inboundOutbound, company, driverName, pickupNumber, pallets, actualPallets,
          commodity, forkliftDriver, checker, plateNumber, phoneNumber,
          doorId, status, statusStartTime, loadStartTime, loadEndTime,
          totalMinutes, createdAt, updatedAt, closedAt, clientRequestId, hasAppointment
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        type, company, `Driver ${i}`, `PU${10000 + i}`, pallets, pallets,
        commodity, operator, checker, `ABC${10000 + i}`, '555-0100',
        doorId, 'Open', checkinTime.toISOString(), checkinTime.toISOString(), closeTime.toISOString(),
        loadDuration, checkinTime.toISOString(), closeTime.toISOString(), closeTime.toISOString(),
        `seed-${i}-${Date.now()}`, 0
      );
      
      const checkinId = result.lastInsertRowid;
      
      // Create corresponding dock events for this load (check-in and completion)
      // Event 1: Door assigned and loading started
      this.db.prepare(`
        INSERT INTO dock_events (doorId, checkinId, oldStatus, newStatus, eventTime, elapsedSeconds, updatedBy, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(doorId, checkinId, 'Open', 'Loading', checkinTime.toISOString(), 0, 'System', `${type} load started - ${company}`);
      
      // Event 2: Load completed
      this.db.prepare(`
        INSERT INTO dock_events (doorId, checkinId, oldStatus, newStatus, eventTime, elapsedSeconds, updatedBy, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(doorId, checkinId, 'Loading', 'Open', closeTime.toISOString(), loadDuration * 60, 'System', `${type} load completed - ${pallets} pallets`);
      
      if ((i + 1) % 50 === 0) {
        console.log(`   📦 Created ${i + 1}/${seedCount} loads with events...`);
      }
    }
    
    console.log(`✓ Seeded ${seedCount} completed loads with ${seedCount * 2} dock events`);
    console.log(`📅 Date range: ${startDate.toISOString()} to ${endDate.toISOString()}`);
    return { success: true, count: seedCount, events: seedCount * 2 };
  }

  // Executive Analytics - Chart Data
  getExecutiveAnalytics(startDate?: string, endDate?: string): any {
    const { start, end } = normalizeAnalyticsDateRange(startDate, endDate);

    // 1. Line Output - Cases per production line
    const lineOutputRows = this.db.prepare(`
      SELECT line, bagSize, completedCases
      FROM work_orders
      WHERE completedCases > 0
        AND status = 'Completed'
        AND updatedAt >= ? AND updatedAt <= ?
    `).all(start, end) as any[];
    
    // Aggregate by line with bags calculation
    const lineAggregation: Record<number, { totalCases: number; totalBags: number }> = {};
    lineOutputRows.forEach(row => {
      const line = row.line;
      if (!lineAggregation[line]) {
        lineAggregation[line] = { totalCases: 0, totalBags: 0 };
      }
      const cases = row.completedCases || 0;
      const bagsPerCase = this.parseBagsPerCase(row.bagSize);
      lineAggregation[line].totalCases += cases;
      lineAggregation[line].totalBags += cases * bagsPerCase;
    });
    
    const lineOutput = Object.entries(lineAggregation)
      .map(([line, data]) => ({
        line: parseInt(line),
        totalCases: data.totalCases,
        totalBags: data.totalBags
      }))
      .sort((a, b) => a.line - b.line);

    // 2. Inbound/Outbound Deliveries by date
    const deliveries = this.db.prepare(`
      SELECT 
        DATE(closedAt) as date,
        inboundOutbound,
        COUNT(*) as count,
        SUM(COALESCE(actualPallets, pallets, 0)) as totalPallets
      FROM dock_checkins
      WHERE closedAt IS NOT NULL
        AND closedAt >= ? AND closedAt <= ?
      GROUP BY DATE(closedAt), inboundOutbound
      ORDER BY date
    `).all(start, end) as any[];

    // 3. Forklift Driver Performance
    let completedCheckins = this.db.prepare(`
      SELECT
        COALESCE(
          NULLIF(TRIM(c.forkliftDriver), ''),
          (
            SELECT NULLIF(TRIM(a.newValue), '')
            FROM checkin_audit_log a
            WHERE a.checkinId = c.id
              AND a.fieldName = 'forkliftDriver'
            ORDER BY a.changedAt DESC, a.id DESC
            LIMIT 1
          ),
          ''
        ) as forkliftDriver,
        c.actualPallets,
        c.pallets,
        c.totalMinutes
      FROM dock_checkins c
      WHERE c.closedAt IS NOT NULL
        AND c.closedAt >= ? AND c.closedAt <= ?
    `).all(start, end) as any[];

    if (completedCheckins.length === 0) {
      completedCheckins = this.db.prepare(`
        SELECT
          COALESCE(
            NULLIF(TRIM(c.forkliftDriver), ''),
            (
              SELECT NULLIF(TRIM(a.newValue), '')
              FROM checkin_audit_log a
              WHERE a.checkinId = c.id
                AND a.fieldName = 'forkliftDriver'
              ORDER BY a.changedAt DESC, a.id DESC
              LIMIT 1
            ),
            ''
          ) as forkliftDriver,
          c.actualPallets as actualPallets,
          c.pallets as pallets,
          COALESCE(c.totalMinutes, 0) as totalMinutes
        FROM dock_events e
        LEFT JOIN dock_checkins c ON c.id = e.checkinId
        WHERE e.checkinId IS NOT NULL
          AND e.newStatus = 'Open'
          AND e.oldStatus IN ('Loading', 'Offload', 'Checked In')
          AND e.eventTime >= ? AND e.eventTime <= ?
        GROUP BY e.checkinId
      `).all(start, end) as any[];
    }

    const driverStats: Record<string, { loads: number; pallets: number; totalMinutes: number }> = {};
    completedCheckins.forEach(c => {
      const rawDriver = String(c.forkliftDriver || '').trim();
      if (!rawDriver || /^tbd$/i.test(rawDriver) || /^unknown$/i.test(rawDriver) || /^n\/a$/i.test(rawDriver) || /^na$/i.test(rawDriver)) {
        return;
      }

      if (!driverStats[rawDriver]) {
        driverStats[rawDriver] = { loads: 0, pallets: 0, totalMinutes: 0 };
      }
      driverStats[rawDriver].loads++;
      driverStats[rawDriver].pallets += this.getSafePalletCount(
        c.actualPallets,
        c.pallets,
        DatabaseService.MAX_REASONABLE_TRUCK_PALLETS
      );
      driverStats[rawDriver].totalMinutes += c.totalMinutes;
    });

    const driverPerformance = Object.entries(driverStats)
      .map(([name, stats]) => ({
        name,
        loads: stats.loads,
        pallets: stats.pallets,
        avgMinutes: Math.round(stats.totalMinutes / stats.loads),
      }))
      .sort((a, b) => b.loads - a.loads);

    // 4. Labor Costs Over Time
    const laborCosts = this.db.prepare(`
      SELECT 
        DATE(timestamp) as date,
        AVG(shippingReceivingLaborCost) as warehouseCost,
        AVG(productionLaborCost) as productionCost,
        AVG(totalLaborCost) as totalCost
      FROM labor_snapshots
      WHERE timestamp >= ? AND timestamp <= ?
      GROUP BY DATE(timestamp)
      ORDER BY date
    `).all(start, end) as any[];

    // 5. Pallets Flow (Received vs Shipped)
    const palletsFlow = this.db.prepare(`
      SELECT 
        DATE(closedAt) as date,
        SUM(CASE WHEN inboundOutbound = 'Inbound' AND COALESCE(actualPallets, pallets, 0) BETWEEN 0 AND 200 THEN COALESCE(actualPallets, pallets, 0) ELSE 0 END) as received,
        SUM(CASE WHEN inboundOutbound = 'Outbound' AND COALESCE(actualPallets, pallets, 0) BETWEEN 0 AND 200 THEN COALESCE(actualPallets, pallets, 0) ELSE 0 END) as shipped
      FROM dock_checkins
      WHERE closedAt IS NOT NULL
        AND closedAt >= ? AND closedAt <= ?
      GROUP BY DATE(closedAt)
      ORDER BY date
    `).all(start, end) as any[];
    console.log('📦 Pallets Flow Results (SQLite):', palletsFlow);

    // 6. Appointments vs Walk-ins
    const appointmentStats = this.db.prepare(`
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN hasAppointment = 1 THEN 1 ELSE 0 END) as withAppointment,
        SUM(CASE WHEN hasAppointment = 0 OR hasAppointment IS NULL THEN 1 ELSE 0 END) as walkIn
      FROM dock_checkins
      WHERE closedAt IS NOT NULL
        AND closedAt >= ? AND closedAt <= ?
    `).get(start, end) as any;

    return {
      lineOutput,
      deliveries,
      driverPerformance,
      laborCosts,
      palletsFlow,
      appointmentStats: {
        total: appointmentStats.total || 0,
        withAppointment: appointmentStats.withAppointment || 0,
        walkIn: appointmentStats.walkIn || 0,
      }
    };
  }

  // ==================== MESSAGES ====================
  
  createMessage(channel: string, senderName: string, messageText: string, priority: string): any {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO messages (channel, senderName, messageText, priority, createdAt, dismissed)
      VALUES (?, ?, ?, ?, ?, 0)
    `);
    const result = stmt.run(channel, senderName, messageText, priority, now);
    return this.db.prepare('SELECT * FROM messages WHERE id = ?').get(result.lastInsertRowid);
  }

  getMessages(channel: string, limit: number = 50): any[] {
    const messages = this.db.prepare(`
      SELECT * FROM messages 
      WHERE channel = ? AND dismissed = 0 AND sessionId IS NULL
      ORDER BY createdAt DESC 
      LIMIT ?
    `).all(channel, limit);
    return messages.reverse(); // Reverse to show oldest first
  }

  dismissMessage(id: number): void {
    this.db.prepare('UPDATE messages SET dismissed = 1 WHERE id = ?').run(id);
  }

  getLatestMessageId(channel: string): number {
    const result = this.db.prepare(`
      SELECT MAX(id) as latestId FROM messages WHERE channel = ? AND dismissed = 0 AND sessionId IS NULL
    `).get(channel) as any;
    return result?.latestId || 0;
  }

  completeChat(channel: string, completedBy: string): any {
    const now = getLocalISOString();
    
    // Get all active messages for this channel
    const activeMessages = this.db.prepare(`
      SELECT * FROM messages WHERE channel = ? AND sessionId IS NULL
    `).all(channel) as any[];
    
    if (activeMessages.length === 0) {
      return { success: false, message: 'No active messages to complete' };
    }
    
    // Find the earliest message timestamp
    const startedAt = activeMessages[0]?.createdAt || now;
    
    // Create chat session
    const sessionResult = this.db.prepare(`
      INSERT INTO chat_sessions (channel, startedAt, completedAt, completedBy, messageCount)
      VALUES (?, ?, ?, ?, ?)
    `).run(channel, startedAt, now, completedBy, activeMessages.length);
    
    const sessionId = sessionResult.lastInsertRowid;
    
    // Move all active messages to this session
    this.db.prepare(`
      UPDATE messages SET sessionId = ? WHERE channel = ? AND sessionId IS NULL
    `).run(sessionId, channel);
    
    return { 
      success: true, 
      sessionId, 
      messageCount: activeMessages.length,
      startedAt,
      completedAt: now
    };
  }

  getChatHistory(channel: string, limit: number = 10): any[] {
    return this.db.prepare(`
      SELECT * FROM chat_sessions 
      WHERE channel = ? 
      ORDER BY completedAt DESC 
      LIMIT ?
    `).all(channel, limit);
  }

  getChatSessionMessages(sessionId: number): any[] {
    return this.db.prepare(`
      SELECT * FROM messages 
      WHERE sessionId = ? 
      ORDER BY createdAt ASC
    `).all(sessionId);
  }

  getStorageBilling(): any {
    const rows = (this.db.prepare(`
      WITH monthly_movements AS (
        SELECT
          strftime('%Y-%m', closedAt) AS month,
          SUM(CASE WHEN inboundOutbound = 'Inbound' THEN COALESCE(actualPallets, pallets, 0) ELSE 0 END) AS palletsIn,
          SUM(CASE WHEN inboundOutbound = 'Outbound' THEN COALESCE(actualPallets, pallets, 0) ELSE 0 END) AS palletsOut
        FROM dock_checkins
        WHERE closedAt IS NOT NULL
          AND closedAt >= '2025-11-01'
          AND COALESCE(actualPallets, pallets, 0) BETWEEN 1 AND 200
        GROUP BY strftime('%Y-%m', closedAt)
      ),
      running_balance AS (
        SELECT
          month,
          palletsIn,
          palletsOut,
          SUM(palletsIn - palletsOut) OVER (ORDER BY month) AS balance
        FROM monthly_movements
      )
      SELECT
        month,
        CAST(palletsIn AS INTEGER) AS palletsIn,
        CAST(palletsOut AS INTEGER) AS palletsOut,
        MAX(CAST(balance AS INTEGER), 0) AS balance,
        MAX(CAST(balance AS INTEGER), 0) * 50 AS monthlyCharge
      FROM running_balance
      ORDER BY month
    `).all() as any[]).map((r: any) => {
      const [year, mon] = (r.month || '').split('-');
      const labels: Record<string, string> = {
        '01':'Jan','02':'Feb','03':'Mar','04':'Apr','05':'May','06':'Jun',
        '07':'Jul','08':'Aug','09':'Sep','10':'Oct','11':'Nov','12':'Dec',
      };
      return {
        month: r.month,
        monthLabel: `${labels[mon] || mon} ${year}`,
        palletsIn: r.palletsIn || 0,
        palletsOut: r.palletsOut || 0,
        balance: r.balance || 0,
        monthlyCharge: r.monthlyCharge || 0,
      };
    });

    const currentMonth = new Date().toISOString().slice(0, 7);
    const currentBalance = rows.length > 0 ? rows[rows.length - 1].balance : 0;
    const completedRows = rows.filter((r: any) => r.month < currentMonth);
    const totalBilledComplete = completedRows.reduce((sum: number, r: any) => sum + r.monthlyCharge, 0);
    const totalBilledAll = rows.reduce((sum: number, r: any) => sum + r.monthlyCharge, 0);
    const totalPalletsIn = rows.reduce((sum: number, r: any) => sum + r.palletsIn, 0);
    const totalPalletsOut = rows.reduce((sum: number, r: any) => sum + r.palletsOut, 0);

    return {
      months: rows,
      currentBalance,
      currentMonthCharge: currentBalance * 50,
      totalBilledComplete,
      totalBilledAll,
      totalPalletsIn,
      totalPalletsOut,
    };
  }

  close() {
    this.db.close();
  }
}

export const db = new DatabaseService();
