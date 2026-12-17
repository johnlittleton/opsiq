import { Pool, PoolClient } from 'pg';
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
import { FOOD_SAFETY_CYCLE_DAYS, FOOD_SAFETY_TIN_CAT_TARGET, normalizeTinCatCode } from '../shared/foodSafetyTinCats';
import { normalizeEstimatedCompletionTime } from '../shared/estimatedCompletionTime';
import { DEFAULT_KIOSK_EMPLOYEES, VALID_KIOSK_DEPARTMENTS } from './kiosk-employees';
import { FacService, createPostgresFacStorage } from './facService';
import { DockRequestService, postgresDockRequestStorage } from './dockRequests';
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

export class DatabaseService implements IDatabaseService {
  private pool: Pool;
  private facService?: FacService;
  private dockRequestService?: DockRequestService;

  getDockRequestService(): DockRequestService {
    return this.dockRequestService ??= new DockRequestService(postgresDockRequestStorage(this.pool, (input, client) => this.createAppointment(input, client)));
  }

  getFacService(): FacService {
    return this.facService ??= new FacService(createPostgresFacStorage(this.pool));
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

  private readonly DEFAULT_PROD_HOURLY_WAGE = 24.5;

  constructor() {
    // Railway provides DATABASE_URL automatically when Postgres addon is added
    const connectionString = process.env.DATABASE_URL;
    
    if (!connectionString) {
      throw new Error('DATABASE_URL environment variable is required for PostgreSQL');
    }

    this.pool = new Pool({
      connectionString,
      ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
    });

    // Don't call initialize in constructor - let server call it explicitly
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
      productionHeadcount * this.DEFAULT_PROD_HOURLY_WAGE;

    return { warehousePerHour, productionPerHour };
  }

  async initialize() {
    const client = await this.pool.connect();
    
    try {
      // Create tables
      await client.query(`
        CREATE TABLE IF NOT EXISTS dock_doors (
          door_id INTEGER PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'Open',
          current_checkin_id INTEGER,
          status_start_time TIMESTAMP NOT NULL,
          updated_at TIMESTAMP NOT NULL
        );

        CREATE TABLE IF NOT EXISTS dock_checkins (
          id SERIAL PRIMARY KEY,
          inbound_outbound TEXT NOT NULL,
          company TEXT NOT NULL,
          driver_name TEXT NOT NULL,
          pickup_number TEXT NOT NULL,
          pallets INTEGER NOT NULL,
          actual_pallets INTEGER,
          commodity TEXT NOT NULL,
          forklift_driver TEXT NOT NULL,
          checker TEXT NOT NULL,
          plate_number TEXT NOT NULL,
          phone_number TEXT NOT NULL,
          door_id INTEGER,
          status TEXT NOT NULL,
          status_start_time TIMESTAMP NOT NULL,
          load_start_time TIMESTAMP,
          load_end_time TIMESTAMP,
          total_minutes INTEGER,
          created_at TIMESTAMP NOT NULL,
          updated_at TIMESTAMP NOT NULL,
          closed_at TIMESTAMP,
          client_request_id TEXT NOT NULL UNIQUE,
          appointment_id INTEGER,
          FOREIGN KEY (door_id) REFERENCES dock_doors(door_id)
        );

        CREATE TABLE IF NOT EXISTS dock_events (
          id SERIAL PRIMARY KEY,
          door_id INTEGER NOT NULL,
          checkin_id INTEGER,
          old_status TEXT,
          new_status TEXT NOT NULL,
          event_time TIMESTAMP NOT NULL,
          elapsed_seconds INTEGER NOT NULL,
          updated_by TEXT NOT NULL,
          note TEXT,
          FOREIGN KEY (door_id) REFERENCES dock_doors(door_id),
          FOREIGN KEY (checkin_id) REFERENCES dock_checkins(id)
        );

        CREATE TABLE IF NOT EXISTS production_entries (
          id SERIAL PRIMARY KEY,
          date TEXT NOT NULL,
          shift TEXT NOT NULL,
          line_number INTEGER NOT NULL,
          labor_hours REAL NOT NULL,
          labor_rate REAL NOT NULL,
          pallets INTEGER NOT NULL,
          cases INTEGER NOT NULL,
          scrap_cases INTEGER NOT NULL,
          created_at TIMESTAMP NOT NULL
        );

        CREATE TABLE IF NOT EXISTS appointments (
          id SERIAL PRIMARY KEY,
          appointment_date TEXT NOT NULL,
          appointment_time TEXT NOT NULL,
          company TEXT NOT NULL,
          contact_name TEXT NOT NULL,
          contact_phone TEXT NOT NULL,
          pickup_number TEXT,
          pickup_number_2 TEXT,
          pickup_number_3 TEXT,
          type TEXT NOT NULL,
          door_id INTEGER,
          pallets INTEGER,
          commodity TEXT,
          notes TEXT,
          confirmation_number TEXT,
          status TEXT NOT NULL DEFAULT 'Scheduled',
          created_at TIMESTAMP NOT NULL,
          updated_at TIMESTAMP NOT NULL,
          FOREIGN KEY (door_id) REFERENCES dock_doors(door_id)
        );

        CREATE TABLE IF NOT EXISTS dock_checker_uploads (
          filename TEXT PRIMARY KEY,
          data BYTEA NOT NULL,
          mime_type TEXT NOT NULL,
          created_at TIMESTAMP NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_schedule_requests (
          id SERIAL PRIMARY KEY,
          customer TEXT NOT NULL,
          requested_date TEXT NOT NULL,
          order_number TEXT NOT NULL,
          commodity TEXT NOT NULL,
          quantity INTEGER NOT NULL,
          contact_name TEXT,
          contact_email TEXT,
          notes TEXT,
          status TEXT NOT NULL DEFAULT 'Pending Review',
          created_at TIMESTAMP NOT NULL,
          updated_at TIMESTAMP NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_portal_accounts (
          customer TEXT PRIMARY KEY,
          pin TEXT NOT NULL UNIQUE,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMP NOT NULL,
          updated_at TIMESTAMP NOT NULL
        );

        CREATE TABLE IF NOT EXISTS labor_snapshots (
          id SERIAL PRIMARY KEY,
          timestamp TIMESTAMP NOT NULL,
          shipping_receiving_headcount INTEGER NOT NULL,
          production_headcount INTEGER NOT NULL,
          shipping_receiving_labor_cost REAL NOT NULL,
          production_labor_cost REAL NOT NULL,
          total_headcount INTEGER NOT NULL,
          total_labor_cost REAL NOT NULL,
          recorded_by TEXT NOT NULL,
          shift TEXT NOT NULL,
          notes TEXT,
          warehouse_overtime_hours REAL DEFAULT 0,
          production_overtime_hours REAL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS shift_sessions (
          id SERIAL PRIMARY KEY,
          date TEXT NOT NULL,
          shift_number INTEGER NOT NULL,
          shift_name TEXT NOT NULL,
          start_time TIMESTAMP NOT NULL,
          end_time TIMESTAMP,
          status TEXT NOT NULL,
          starting_warehouse_headcount INTEGER NOT NULL,
          starting_production_headcount INTEGER NOT NULL,
          final_warehouse_headcount INTEGER,
          final_production_headcount INTEGER,
          total_labor_cost REAL DEFAULT 0,
          elapsed_minutes INTEGER DEFAULT 0,
          ended_by TEXT
        );

        CREATE TABLE IF NOT EXISTS department_shift_sessions (
          id SERIAL PRIMARY KEY,
          date TEXT NOT NULL,
          department TEXT NOT NULL,
          team_name TEXT,
          status TEXT NOT NULL,
          start_time TIMESTAMP NOT NULL,
          end_time TIMESTAMP,
          start_headcount INTEGER NOT NULL,
          end_headcount INTEGER,
          overtime_hours REAL DEFAULT 0,
          hourly_rate REAL NOT NULL,
          overtime_multiplier REAL DEFAULT 1.5,
          regular_labor_cost REAL DEFAULT 0,
          overtime_labor_cost REAL DEFAULT 0,
          total_labor_cost REAL DEFAULT 0,
          started_by TEXT NOT NULL,
          ended_by TEXT,
          notes TEXT
        );

        CREATE TABLE IF NOT EXISTS warehouse_employee_shifts (
          id SERIAL PRIMARY KEY,
          date TEXT NOT NULL,
          employee_name TEXT NOT NULL,
          status TEXT NOT NULL,
          start_time TIMESTAMP NOT NULL,
          end_time TIMESTAMP,
          overtime_hours REAL DEFAULT 0,
          hourly_rate REAL NOT NULL,
          overtime_multiplier REAL DEFAULT 1.5,
          regular_labor_cost REAL DEFAULT 0,
          overtime_labor_cost REAL DEFAULT 0,
          total_labor_cost REAL DEFAULT 0,
          started_by TEXT NOT NULL,
          ended_by TEXT,
          notes TEXT
        );

        CREATE TABLE IF NOT EXISTS department_employee_shifts (
          id SERIAL PRIMARY KEY,
          date TEXT NOT NULL,
          department TEXT NOT NULL,
          employee_id TEXT NOT NULL,
          employee_name TEXT NOT NULL,
          status TEXT NOT NULL,
          start_time TIMESTAMP NOT NULL,
          end_time TIMESTAMP,
          overtime_hours REAL DEFAULT 0,
          hourly_rate REAL NOT NULL,
          overtime_multiplier REAL DEFAULT 1.5,
          regular_labor_cost REAL DEFAULT 0,
          overtime_labor_cost REAL DEFAULT 0,
          total_labor_cost REAL DEFAULT 0,
          started_by TEXT NOT NULL,
          ended_by TEXT,
          scan_code TEXT,
          notes TEXT
        );

        CREATE TABLE IF NOT EXISTS kiosk_employees (
          id SERIAL PRIMARY KEY,
          department TEXT NOT NULL,
          employee_id TEXT NOT NULL,
          employee_name TEXT NOT NULL,
          badge_code TEXT,
          is_active BOOLEAN NOT NULL DEFAULT true,
          created_by TEXT,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
          UNIQUE (department, employee_id)
        );

        CREATE TABLE IF NOT EXISTS production_line_assignments (
          id SERIAL PRIMARY KEY,
          date TEXT NOT NULL,
          employee_id TEXT NOT NULL,
          employee_name TEXT NOT NULL,
          line_id INTEGER NOT NULL,
          assigned_at TIMESTAMP NOT NULL DEFAULT NOW(),
          UNIQUE (date, employee_id)
        );

        CREATE TABLE IF NOT EXISTS production_line_scan_history (
          id SERIAL PRIMARY KEY,
          date TEXT NOT NULL,
          employee_id TEXT NOT NULL,
          employee_name TEXT NOT NULL,
          action TEXT NOT NULL,
          from_line_id INTEGER,
          to_line_id INTEGER,
          scan_code TEXT,
          scanned_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS checkin_audit_log (
          id SERIAL PRIMARY KEY,
          checkin_id INTEGER NOT NULL,
          field_name TEXT NOT NULL,
          old_value TEXT,
          new_value TEXT,
          changed_by TEXT NOT NULL,
          changed_at TIMESTAMP NOT NULL,
          FOREIGN KEY (checkin_id) REFERENCES dock_checkins(id)
        );

        CREATE TABLE IF NOT EXISTS work_orders (
          id TEXT PRIMARY KEY,
          line INTEGER NOT NULL,
          slot INTEGER NOT NULL,
          date TEXT NOT NULL,
          product TEXT,
          bag_size TEXT,
          planned_run_rate REAL,
          customer TEXT,
          country_of_origin TEXT,
          num_pallets INTEGER,
          labor INTEGER,
          priority TEXT,
          lot1 TEXT,
          lot2 TEXT,
          lot3 TEXT,
          lot4 TEXT,
          notes TEXT,
          status TEXT NOT NULL DEFAULT 'Scheduled',
          target_cases INTEGER,
          completed_cases INTEGER DEFAULT 0,
          start_timestamp BIGINT,
          elapsed_ms BIGINT DEFAULT 0,
          is_paused BOOLEAN DEFAULT false,
          elapsed_display TEXT,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS pallet_tracker_events (
          id SERIAL PRIMARY KEY,
          order_type TEXT NOT NULL,
          order_id TEXT NOT NULL,
          line INTEGER,
          pallet_tag TEXT NOT NULL,
          direction TEXT NOT NULL,
          scanned_by TEXT NOT NULL,
          scanned_at TIMESTAMP NOT NULL DEFAULT NOW(),
          scanner_source TEXT DEFAULT 'wireless',
          notes TEXT
        );

        CREATE TABLE IF NOT EXISTS pallet_tracker_locations (
          placard_code TEXT PRIMARY KEY,
          location_type TEXT NOT NULL CHECK (location_type IN ('COOLER', 'LANE')),
          cooler_placard TEXT,
          is_active BOOLEAN NOT NULL DEFAULT true,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS pallet_tracker_inventory (
          pallet_tag TEXT PRIMARY KEY,
          customer TEXT,
          cases INTEGER CHECK (cases > 0),
          location_type TEXT NOT NULL CHECK (location_type IN ('RECEIVING', 'COOLER')),
          cooler_placard TEXT,
          lane_placard TEXT,
          position INTEGER CHECK (position BETWEEN 1 AND 10),
          received_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_pallet_tracker_inventory_slot
          ON pallet_tracker_inventory(lane_placard, position)
          WHERE lane_placard IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_pallet_tracker_locations_parent
          ON pallet_tracker_locations(cooler_placard, location_type, is_active);

        CREATE TABLE IF NOT EXISTS pallet_tracker_location_events (
          id SERIAL PRIMARY KEY,
          action TEXT NOT NULL,
          pallet_tag TEXT,
          customer TEXT,
          cases INTEGER CHECK (cases > 0),
          remaining_cases INTEGER CHECK (remaining_cases >= 0),
          from_location TEXT,
          to_location TEXT,
          reference_number TEXT,
          scanned_by TEXT NOT NULL,
          scanned_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        ALTER TABLE pallet_tracker_inventory ADD COLUMN IF NOT EXISTS customer TEXT;
        ALTER TABLE pallet_tracker_location_events ADD COLUMN IF NOT EXISTS customer TEXT;
        ALTER TABLE pallet_tracker_inventory ADD COLUMN IF NOT EXISTS cases INTEGER CHECK (cases > 0);
        ALTER TABLE pallet_tracker_location_events ADD COLUMN IF NOT EXISTS cases INTEGER CHECK (cases > 0);
        ALTER TABLE pallet_tracker_location_events ADD COLUMN IF NOT EXISTS remaining_cases INTEGER CHECK (remaining_cases >= 0);

        CREATE TABLE IF NOT EXISTS pallet_tracker_migrations (
          migration_key TEXT PRIMARY KEY,
          applied_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS production_order_verifications (
          id SERIAL PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          line INTEGER,
          is_order_complete BOOLEAN NOT NULL DEFAULT false,
          quantities_correct BOOLEAN NOT NULL DEFAULT false,
          tags_verified BOOLEAN NOT NULL DEFAULT false,
          famous_transactions_verified BOOLEAN NOT NULL DEFAULT false,
          documentation_reviewed_signed_uploaded_and_emailed BOOLEAN NOT NULL DEFAULT false,
          lead_name TEXT,
          qc_name TEXT,
          manager_name TEXT,
          notes TEXT,
          submitted_by TEXT,
          submitted_at TIMESTAMP,
          is_passed BOOLEAN NOT NULL DEFAULT false,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
          FOREIGN KEY (order_id) REFERENCES work_orders(id)
        );

        CREATE TABLE IF NOT EXISTS outbound_checkin_verifications (
          id SERIAL PRIMARY KEY,
          checkin_id INTEGER NOT NULL UNIQUE,
          door_id INTEGER,
          is_order_complete BOOLEAN NOT NULL DEFAULT false,
          quantities_correct BOOLEAN NOT NULL DEFAULT false,
          tags_verified BOOLEAN NOT NULL DEFAULT false,
          famous_transactions_verified BOOLEAN NOT NULL DEFAULT false,
          documentation_reviewed_signed_uploaded_and_emailed BOOLEAN NOT NULL DEFAULT false,
          lead_name TEXT,
          qc_name TEXT,
          manager_name TEXT,
          notes TEXT,
          submitted_by TEXT,
          submitted_at TIMESTAMP,
          is_passed BOOLEAN NOT NULL DEFAULT false,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
          FOREIGN KEY (checkin_id) REFERENCES dock_checkins(id)
        );

        CREATE TABLE IF NOT EXISTS outbound_dock_checker_forms (
          id SERIAL PRIMARY KEY,
          reference_number TEXT NOT NULL,
          company TEXT,
          door_id INTEGER,
          checkin_id INTEGER,
          pallets_offloaded INTEGER NOT NULL DEFAULT 0,
          checker_name TEXT NOT NULL,
          forklift_operator_name TEXT NOT NULL,
          sales_order_po_matches_pick_ticket BOOLEAN NOT NULL DEFAULT false,
          qty_on_pick_tickets_match BOOLEAN NOT NULL DEFAULT false,
          pallet_tags_match_pick_ticket BOOLEAN NOT NULL DEFAULT false,
          baby_tags_and_labels_removed BOOLEAN NOT NULL DEFAULT false,
          loading_sheet_pallet_qty_matches_pick_ticket BOOLEAN NOT NULL DEFAULT false,
          ship_to_address_verified_with_clerk BOOLEAN NOT NULL DEFAULT false,
          pallets_loaded INTEGER NOT NULL DEFAULT 0,
          paperwork_verified_by_clerk_or_manager BOOLEAN NOT NULL DEFAULT false,
          temp_recorder_required BOOLEAN NOT NULL DEFAULT false,
          pallets_on_chep BOOLEAN NOT NULL DEFAULT false,
          pictures_taken_each_pallet BOOLEAN NOT NULL DEFAULT false,
          image_paths_json TEXT,
          notes TEXT,
          submitted_by TEXT NOT NULL,
          submitted_at TIMESTAMP NOT NULL,
          created_at TIMESTAMP NOT NULL,
          updated_at TIMESTAMP NOT NULL
        );

        CREATE TABLE IF NOT EXISTS inbound_dock_checker_forms (
          id SERIAL PRIMARY KEY,
          reference_number TEXT NOT NULL,
          company TEXT,
          door_id INTEGER,
          checkin_id INTEGER,
          pallets_offloaded INTEGER NOT NULL DEFAULT 0,
          applied_all_famous_labels BOOLEAN NOT NULL DEFAULT false,
          manifest_matched_pallets BOOLEAN NOT NULL DEFAULT false,
          qc_issues BOOLEAN NOT NULL DEFAULT false,
          qc_issue_notes TEXT,
          damages BOOLEAN NOT NULL DEFAULT false,
          damage_notes TEXT,
          temp_recorder_removed BOOLEAN NOT NULL DEFAULT false,
          trailer_temperature_checked BOOLEAN NOT NULL DEFAULT false,
          paperwork_submitted_to_shipping_receiving BOOLEAN NOT NULL DEFAULT false,
          image_paths_json TEXT,
          notes TEXT,
          submitted_by TEXT NOT NULL,
          submitted_at TIMESTAMP NOT NULL,
          created_at TIMESTAMP NOT NULL,
          updated_at TIMESTAMP NOT NULL
        );

        CREATE TABLE IF NOT EXISTS production_dock_statuses (
          id SERIAL PRIMARY KEY,
          dock_number INTEGER NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'Open',
          company TEXT,
          arrival_time TEXT,
          last_status_change BIGINT NOT NULL,
          is_flashing BOOLEAN DEFAULT false,
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS production_dock_appointments (
          id TEXT PRIMARY KEY,
          company TEXT NOT NULL,
          dock_number INTEGER NOT NULL,
          type TEXT NOT NULL,
          commodity TEXT,
          pickup_number TEXT,
          pallet_count INTEGER,
          notes TEXT,
          appointment_date TEXT NOT NULL,
          appointment_time TEXT NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS production_downtime (
          id SERIAL PRIMARY KEY,
          line INTEGER NOT NULL,
          reason TEXT NOT NULL,
          start_time TIMESTAMP NOT NULL,
          end_time TIMESTAMP,
          duration_minutes INTEGER,
          notes TEXT,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS production_labor_plan_history (
          id SERIAL PRIMARY KEY,
          schedule_type TEXT NOT NULL,
          start_date TEXT NOT NULL,
          end_date TEXT NOT NULL,
          line_filter INTEGER,
          plan_payload JSONB NOT NULL,
          created_by TEXT,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS extra_service_entries (
          id SERIAL PRIMARY KEY,
          service_date TEXT NOT NULL,
          service_type TEXT NOT NULL,
          unit_type TEXT NOT NULL,
          quantity REAL NOT NULL,
          worker_count INTEGER NOT NULL,
          total_revenue REAL NOT NULL,
          notes TEXT,
          captured_by TEXT,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS container_forecasts (
          id SERIAL PRIMARY KEY,
          steamship_line TEXT,
          vessel TEXT NOT NULL,
          container_number TEXT NOT NULL UNIQUE,
          customer TEXT,
          commodity TEXT,
          carrier TEXT,
          carrier_type TEXT,
          chassis TEXT,
          weight REAL,
          addon_charge REAL,
          overweight_permit BOOLEAN NOT NULL DEFAULT false,
          permit_number TEXT,
          nd_nt_number TEXT,
          ratecon_number TEXT,
          rate_amount REAL,
          pickup_number TEXT,
          pickup_scac TEXT,
          driver_load TEXT,
          port_appointment_number TEXT,
          delivery_eta TEXT,
          drop_off_location TEXT NOT NULL,
          empty_return_date TEXT,
          empty_last_free_day TEXT,
          full_pickup_last_free_day TEXT,
          empty_return_driver TEXT,
          vessel_eta TEXT,
          release_status TEXT NOT NULL DEFAULT 'Pending',
          dispatch_status TEXT NOT NULL DEFAULT 'Pending',
          tir_document_file TEXT,
          delivery_order_file TEXT,
          notes TEXT,
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS executives (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          pin TEXT NOT NULL,
          is_active BOOLEAN DEFAULT true,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS messages (
          id SERIAL PRIMARY KEY,
          channel TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          message_text TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'normal',
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          dismissed BOOLEAN DEFAULT false,
          session_id INTEGER REFERENCES chat_sessions(id)
        );

        CREATE TABLE IF NOT EXISTS chat_sessions (
          id SERIAL PRIMARY KEY,
          channel TEXT NOT NULL,
          started_at TIMESTAMP NOT NULL,
          completed_at TIMESTAMP NOT NULL,
          completed_by TEXT NOT NULL,
          message_count INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          session_token TEXT NOT NULL UNIQUE,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMP NOT NULL,
          last_activity TIMESTAMP NOT NULL DEFAULT NOW(),
          FOREIGN KEY (user_id) REFERENCES executives(id)
        );

        CREATE TABLE IF NOT EXISTS inventory_audit_reports (
          id SERIAL PRIMARY KEY,
          site TEXT NOT NULL,
          report_name TEXT NOT NULL,
          report_date TEXT NOT NULL,
          uploaded_by TEXT NOT NULL,
          row_count INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS inventory_audit_report_rows (
          id SERIAL PRIMARY KEY,
          report_id INTEGER NOT NULL REFERENCES inventory_audit_reports(id) ON DELETE CASCADE,
          location_code TEXT NOT NULL,
          pallet_tag TEXT,
          sku TEXT,
          lot TEXT,
          quantity REAL NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS inventory_audit_sessions (
          id SERIAL PRIMARY KEY,
          site TEXT NOT NULL,
          report_id INTEGER NOT NULL REFERENCES inventory_audit_reports(id),
          session_name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          started_by TEXT NOT NULL,
          started_at TIMESTAMP NOT NULL,
          completed_at TIMESTAMP,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS inventory_audit_scans (
          id SERIAL PRIMARY KEY,
          session_id INTEGER NOT NULL REFERENCES inventory_audit_sessions(id) ON DELETE CASCADE,
          location_code TEXT NOT NULL,
          pallet_tag TEXT,
          sku TEXT,
          lot TEXT,
          quantity REAL NOT NULL,
          scanned_by TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'scanner',
          scanned_at TIMESTAMP NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS food_safety_tin_cat_cycles (
          id SERIAL PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'open',
          target_count INTEGER NOT NULL DEFAULT 147,
          started_by TEXT NOT NULL,
          started_at TIMESTAMP NOT NULL,
          due_at TIMESTAMP NOT NULL,
          completed_at TIMESTAMP,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS food_safety_tin_cat_scans (
          id SERIAL PRIMARY KEY,
          cycle_id INTEGER NOT NULL REFERENCES food_safety_tin_cat_cycles(id) ON DELETE CASCADE,
          asset_code TEXT NOT NULL,
          scanned_by TEXT NOT NULL,
          scanned_at TIMESTAMP NOT NULL,
          UNIQUE(cycle_id, asset_code)
        );

        CREATE TABLE IF NOT EXISTS food_safety_tin_cat_scan_edits (
          id SERIAL PRIMARY KEY,
          scan_id INTEGER NOT NULL REFERENCES food_safety_tin_cat_scans(id) ON DELETE CASCADE,
          original_asset_code TEXT NOT NULL,
          new_asset_code TEXT NOT NULL,
          reason TEXT NOT NULL,
          edited_by TEXT NOT NULL,
          edited_at TIMESTAMP NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_fs_tin_cat_scan_edits_scan ON food_safety_tin_cat_scan_edits(scan_id, id);
        CREATE INDEX IF NOT EXISTS idx_fs_tin_cat_scans_date ON food_safety_tin_cat_scans(scanned_at);
        CREATE INDEX IF NOT EXISTS idx_fs_tin_cat_cycles_status ON food_safety_tin_cat_cycles(status, started_at);
        CREATE INDEX IF NOT EXISTS idx_fs_tin_cat_scans_cycle ON food_safety_tin_cat_scans(cycle_id, scanned_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_fs_tin_cat_one_open_cycle ON food_safety_tin_cat_cycles(status) WHERE status = 'open';

        CREATE INDEX IF NOT EXISTS idx_checkins_door ON dock_checkins(door_id);
        CREATE INDEX IF NOT EXISTS idx_checkins_status ON dock_checkins(status);
        CREATE INDEX IF NOT EXISTS idx_checkins_created ON dock_checkins(created_at);
        CREATE INDEX IF NOT EXISTS idx_events_door ON dock_events(door_id);
        CREATE INDEX IF NOT EXISTS idx_events_checkin ON dock_events(checkin_id);
        CREATE INDEX IF NOT EXISTS idx_events_time ON dock_events(event_time);
        CREATE INDEX IF NOT EXISTS idx_production_date ON production_entries(date);
        CREATE INDEX IF NOT EXISTS idx_appointments_date ON appointments(appointment_date);
        CREATE INDEX IF NOT EXISTS idx_appointments_type ON appointments(type);
        CREATE INDEX IF NOT EXISTS idx_appointments_status ON appointments(status);
        CREATE INDEX IF NOT EXISTS idx_labor_timestamp ON labor_snapshots(timestamp);
        CREATE INDEX IF NOT EXISTS idx_labor_shift ON labor_snapshots(shift);
        CREATE INDEX IF NOT EXISTS idx_audit_checkin ON checkin_audit_log(checkin_id);
        CREATE INDEX IF NOT EXISTS idx_audit_time ON checkin_audit_log(changed_at);
        CREATE INDEX IF NOT EXISTS idx_work_orders_line_date ON work_orders(line, date);
        CREATE INDEX IF NOT EXISTS idx_work_orders_status ON work_orders(status);
        CREATE INDEX IF NOT EXISTS idx_work_orders_date_line_slot ON work_orders(date, line, slot);
        CREATE INDEX IF NOT EXISTS idx_checkins_closed_at ON dock_checkins(closed_at);
        CREATE INDEX IF NOT EXISTS idx_checkins_closed_inbound_outbound ON dock_checkins(closed_at, inbound_outbound);
        CREATE INDEX IF NOT EXISTS idx_pallet_tracker_order ON pallet_tracker_events(order_type, order_id, scanned_at);
        CREATE INDEX IF NOT EXISTS idx_pallet_tracker_tag ON pallet_tracker_events(order_type, order_id, pallet_tag);
        CREATE INDEX IF NOT EXISTS idx_prod_verification_order ON production_order_verifications(order_id);
        CREATE INDEX IF NOT EXISTS idx_prod_verification_submitted ON production_order_verifications(submitted_at);
        CREATE INDEX IF NOT EXISTS idx_outbound_verification_checkin ON outbound_checkin_verifications(checkin_id);
        CREATE INDEX IF NOT EXISTS idx_outbound_verification_submitted ON outbound_checkin_verifications(submitted_at);
        CREATE INDEX IF NOT EXISTS idx_outbound_checker_submitted ON outbound_dock_checker_forms(submitted_at);
        CREATE INDEX IF NOT EXISTS idx_outbound_checker_reference ON outbound_dock_checker_forms(reference_number);
        CREATE INDEX IF NOT EXISTS idx_inbound_checker_submitted ON inbound_dock_checker_forms(submitted_at);
        CREATE INDEX IF NOT EXISTS idx_inbound_checker_reference ON inbound_dock_checker_forms(reference_number);
        CREATE INDEX IF NOT EXISTS idx_inventory_audit_reports_site_date ON inventory_audit_reports(site, report_date);
        CREATE INDEX IF NOT EXISTS idx_inventory_audit_report_rows_report ON inventory_audit_report_rows(report_id);
        CREATE INDEX IF NOT EXISTS idx_inventory_audit_sessions_site_status ON inventory_audit_sessions(site, status);
        CREATE INDEX IF NOT EXISTS idx_inventory_audit_scans_session ON inventory_audit_scans(session_id);
        CREATE INDEX IF NOT EXISTS idx_production_dock_appt_date ON production_dock_appointments(appointment_date);
        CREATE INDEX IF NOT EXISTS idx_extra_service_date ON extra_service_entries(service_date);
        CREATE INDEX IF NOT EXISTS idx_extra_service_type_date ON extra_service_entries(service_type, service_date);
        CREATE INDEX IF NOT EXISTS idx_container_forecasts_vessel ON container_forecasts(vessel);
        CREATE INDEX IF NOT EXISTS idx_container_forecasts_location ON container_forecasts(drop_off_location);
        CREATE INDEX IF NOT EXISTS idx_container_forecasts_vessel_eta ON container_forecasts(vessel_eta);
        CREATE INDEX IF NOT EXISTS idx_dept_shifts_date ON department_shift_sessions(date);
        CREATE INDEX IF NOT EXISTS idx_dept_shifts_department ON department_shift_sessions(department);
        CREATE INDEX IF NOT EXISTS idx_dept_shifts_status ON department_shift_sessions(status);
        CREATE INDEX IF NOT EXISTS idx_warehouse_emp_date ON warehouse_employee_shifts(date);
        CREATE INDEX IF NOT EXISTS idx_warehouse_emp_status ON warehouse_employee_shifts(status);
        
        -- Partial unique index: only one active shift per date/shift_number
        CREATE UNIQUE INDEX IF NOT EXISTS idx_shift_active_unique 
        ON shift_sessions(date, shift_number) WHERE status = 'active';
      `);


      await client.query(`
        INSERT INTO customer_portal_accounts (customer, pin, created_at, updated_at)
        VALUES
          ('Kings River', '48273', NOW(), NOW()), ('ESU', '59384', NOW(), NOW()),
          ('Vanguard', '61495', NOW(), NOW()), ('Sunkist', '72516', NOW(), NOW()),
          ('Fresh Taste', '83627', NOW(), NOW()), ('SAFCO', '94738', NOW(), NOW()),
          ('Four Star', '15849', NOW(), NOW()), ('SlingShot', '26951', NOW(), NOW()),
          ('Produce Depot', '37162', NOW(), NOW()), ('Buffalo Repack', '48371', NOW(), NOW())
        ON CONFLICT (customer) DO NOTHING
      `);
      // Migration: Drop old shift_sessions unique constraint (allows multiple sessions per day/shift)
      try {
        await client.query(`
          ALTER TABLE shift_sessions 
          DROP CONSTRAINT IF EXISTS shift_sessions_date_shift_number_key;
        `);
        console.log('✅ Migration: Dropped old shift_sessions unique constraint');
      } catch (error: any) {
        // Constraint might not exist or already dropped
        if (!error.message.includes('does not exist')) {
          console.log('⚠️ Could not drop shift_sessions constraint:', error.message);
        }
      }

      await client.query(`
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS steamship_line TEXT;
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS customer TEXT;
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS commodity TEXT;
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS carrier TEXT;
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS carrier_type TEXT;
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS addon_charge REAL;
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS empty_last_free_day TEXT;
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS full_pickup_last_free_day TEXT;
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS dispatch_status TEXT NOT NULL DEFAULT 'Pending';
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS tir_document_file TEXT;
        ALTER TABLE container_forecasts ADD COLUMN IF NOT EXISTS delivery_order_file TEXT;
      `);

      // Add pickup_number column if it doesn't exist (migration)
      await client.query(`
        ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pickup_number TEXT;
      `);
      await client.query(`
        ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pickup_number_2 TEXT;
      `);
      await client.query(`
        ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pickup_number_3 TEXT;
      `);

      // Add country_of_origin column to work_orders if it doesn't exist (migration)
      await client.query(`
        ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS country_of_origin TEXT;
      `);
      await client.query(`
        ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS estimated_completion_time TEXT;
      `);

      // Add lead column to work_orders if it doesn't exist (migration)
      await client.query(`
        ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS lead TEXT;
      `);

      // Add planned_run_rate column to work_orders if it doesn't exist (migration)
      await client.query(`
        ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS planned_run_rate REAL;
      `);

      // Add overtime columns to labor_snapshots if they don't exist (migration)
      await client.query(`
        ALTER TABLE labor_snapshots ADD COLUMN IF NOT EXISTS warehouse_overtime_hours REAL DEFAULT 0;
      `);
      await client.query(`
        ALTER TABLE labor_snapshots ADD COLUMN IF NOT EXISTS production_overtime_hours REAL DEFAULT 0;
      `);

      // Migration: Allow NULL door_id for parked trucks
      try {
        await client.query(`
          ALTER TABLE dock_checkins ALTER COLUMN door_id DROP NOT NULL;
        `);
        console.log('✅ Migration: door_id now allows NULL for parked trucks');
      } catch (err: any) {
        // Constraint may already be dropped, ignore error
        if (!err.message.includes('does not exist')) {
          console.log('Migration note:', err.message);
        }
      }

      // Migration: Add hasAppointment column if it doesn't exist
      await client.query(`
        ALTER TABLE dock_checkins ADD COLUMN IF NOT EXISTS has_appointment BOOLEAN DEFAULT false;
        ALTER TABLE dock_checkins ADD COLUMN IF NOT EXISTS appointment_id INTEGER;
      `);

      // Migration: Add customer and carrier columns to appointments
      await client.query(`
        ALTER TABLE appointments ADD COLUMN IF NOT EXISTS customer TEXT;
      `);
      await client.query(`
        ALTER TABLE appointments ADD COLUMN IF NOT EXISTS carrier TEXT;
      `);
      await client.query(`
        ALTER TABLE appointments ADD COLUMN IF NOT EXISTS confirmation_number TEXT;
        UPDATE appointments
        SET confirmation_number = 'APPT-' || replace(appointment_date, '-', '') || '-' || lpad(id::text, 6, '0')
        WHERE confirmation_number IS NULL OR confirmation_number = '';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_confirmation ON appointments(confirmation_number)
        WHERE confirmation_number IS NOT NULL;
      `);

      // Migration: Add role column to executives
      await client.query(`
        ALTER TABLE executives ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'manager';
      `);

      // Migration: Add verification attestation columns for production and dock forms
      await client.query(`
        ALTER TABLE production_order_verifications
        ADD COLUMN IF NOT EXISTS famous_transactions_verified BOOLEAN NOT NULL DEFAULT false;
      `);
      await client.query(`
        ALTER TABLE production_order_verifications
        ADD COLUMN IF NOT EXISTS documentation_reviewed_signed_uploaded_and_emailed BOOLEAN NOT NULL DEFAULT false;
      `);
      await client.query(`
        ALTER TABLE outbound_checkin_verifications
        ADD COLUMN IF NOT EXISTS famous_transactions_verified BOOLEAN NOT NULL DEFAULT false;
      `);
      await client.query(`
        ALTER TABLE outbound_checkin_verifications
        ADD COLUMN IF NOT EXISTS documentation_reviewed_signed_uploaded_and_emailed BOOLEAN NOT NULL DEFAULT false;
      `);

      // Migration: Add session_id column to messages
      await client.query(`
        ALTER TABLE messages ADD COLUMN IF NOT EXISTS session_id INTEGER REFERENCES chat_sessions(id);
      `);

      // Migration: Backfill historical dock timing fields so Dock History has start/end for closed records.
      await client.query(`
        UPDATE dock_checkins
        SET
          load_start_time = COALESCE(load_start_time, status_start_time, created_at),
          load_end_time = COALESCE(load_end_time, closed_at, updated_at),
          total_minutes = COALESCE(
            total_minutes,
            GREATEST(
              0,
              ROUND(
                EXTRACT(
                  EPOCH FROM (
                    COALESCE(load_end_time, closed_at, updated_at) -
                    COALESCE(load_start_time, status_start_time, created_at)
                  )
                ) / 60.0
              )::INTEGER
            )
          )
        WHERE closed_at IS NOT NULL
          AND (load_start_time IS NULL OR load_end_time IS NULL OR total_minutes IS NULL);
      `);

      await client.query(`
        INSERT INTO pallet_tracker_locations (placard_code, location_type, is_active, created_at, updated_at)
        SELECT code, 'COOLER', true, NOW(), NOW() FROM unnest($1::text[]) AS coolers(code)
        ON CONFLICT (placard_code) DO NOTHING
      `, [DEFAULT_INVENTORY_COOLERS]);

      // Seed dock doors if empty
      const doorCount = await client.query('SELECT COUNT(*) as count FROM dock_doors');
      if (doorCount.rows[0].count === '0') {
        const now = getLocalISOString();
        for (let i = 1; i <= 39; i++) {
          await client.query(`
            INSERT INTO dock_doors (door_id, status, current_checkin_id, status_start_time, updated_at)
            VALUES ($1, 'Open', NULL, $2, $3)
          `, [i, now, now]);
        }
        console.log('✓ Initialized 39 dock doors');
      }

      // Seed/update executives (UPSERT to fix roles on existing users)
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

      for (const exec of executives) {
        await client.query(`
          INSERT INTO executives (name, pin, role, is_active)
          VALUES ($1, $2, $3, true)
          ON CONFLICT (name) 
          DO UPDATE SET pin = $2, role = $3, is_active = true
        `, [exec.name, exec.pin, exec.role]);
      }
      console.log('✓ Synced 14 users with PINs (6 executives + 8 managers)');

      await client.query('ALTER TABLE kiosk_employees ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true');
      await client.query('UPDATE kiosk_employees SET is_active = true WHERE is_active IS NULL');
      await client.query("ALTER TABLE production_line_assignments ADD COLUMN IF NOT EXISTS department TEXT NOT NULL DEFAULT 'production'");
      await client.query('ALTER TABLE production_line_assignments DROP CONSTRAINT IF EXISTS production_line_assignments_date_employee_id_key');
      await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_line_assignments_date_department_employee ON production_line_assignments (date, department, employee_id)');
      await client.query("ALTER TABLE production_line_scan_history ADD COLUMN IF NOT EXISTS department TEXT NOT NULL DEFAULT 'production'");

      const kioskEmployeeCount = await client.query('SELECT COUNT(*) as count FROM kiosk_employees');
      if (kioskEmployeeCount.rows[0].count === '0') {
        for (const employee of DEFAULT_KIOSK_EMPLOYEES) {
          await client.query(`
            INSERT INTO kiosk_employees (department, employee_id, employee_name, badge_code, is_active, created_by)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (department, employee_id) DO NOTHING
          `, [
            employee.department,
            employee.employeeId,
            employee.employeeName,
            employee.badgeCode || employee.employeeId,
            true,
            'System',
          ]);
        }
        console.log(`✓ Seeded ${DEFAULT_KIOSK_EMPLOYEES.length} kiosk employees`);
      }

      // Seed production dock statuses if empty
      const prodDockCount = await client.query('SELECT COUNT(*) as count FROM production_dock_statuses');
      if (prodDockCount.rows[0].count === '0') {
        const now = Date.now();
        for (let i = 1; i <= 39; i++) {
          await client.query(`
            INSERT INTO production_dock_statuses (dock_number, status, last_status_change)
            VALUES ($1, 'Open', $2)
          `, [i, now]);
        }
        console.log('✓ Initialized 39 production dock statuses');
      }
    } finally {
      client.release();
    }
  }

  // Helper to convert snake_case to camelCase
  // Convert PostgreSQL snake_case to JavaScript camelCase
  private toCamelCase(obj: any): any {
    if (obj === null || obj === undefined) {
      return obj;
    }
    
    if (Array.isArray(obj)) {
      return obj.map(item => this.toCamelCase(item));
    }
    
    if (obj instanceof Date) {
      return obj;
    }
    
    // Handle plain objects (including PostgreSQL result rows)
    if (typeof obj === 'object' && !(obj instanceof Date) && !Array.isArray(obj)) {
      const newObj: any = {};
      for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          // Convert snake_case to camelCase: appointment_date -> appointmentDate
          const camelKey = key.replace(/_([a-z])/g, (match) => match[1].toUpperCase());
          newObj[camelKey] = this.toCamelCase(obj[key]);
        }
      }
      return newObj;
    }
    
    return obj;
  }

  async getAllDoors(): Promise<DockDoor[]> {
    const result = await this.pool.query('SELECT * FROM dock_doors ORDER BY door_id');
    return this.toCamelCase(result.rows);
  }

  async getDoorWithCheckin(doorId: number): Promise<DockDoorWithCheckin | null> {
    const doorResult = await this.pool.query('SELECT * FROM dock_doors WHERE door_id = $1', [doorId]);
    if (doorResult.rows.length === 0) return null;

    const door = this.toCamelCase(doorResult.rows[0]);
    let checkin: DockCheckin | null = null;

    if (door.currentCheckinId) {
      const checkinResult = await this.pool.query('SELECT * FROM dock_checkins WHERE id = $1', [door.currentCheckinId]);
      if (checkinResult.rows.length > 0) {
        checkin = this.toCamelCase(checkinResult.rows[0]);
      }
    }

    return { ...door, checkin };
  }

  async getAllDoorsWithCheckins(): Promise<DockDoorWithCheckin[]> {
    const doors = await this.getAllDoors();
    const result: DockDoorWithCheckin[] = [];

    for (const door of doors) {
      let checkin: DockCheckin | null = null;
      if (door.currentCheckinId) {
        const checkinResult = await this.pool.query('SELECT * FROM dock_checkins WHERE id = $1', [door.currentCheckinId]);
        if (checkinResult.rows.length > 0) {
          checkin = this.toCamelCase(checkinResult.rows[0]);
        }
      }
      result.push({ ...door, checkin });
    }

    return result;
  }

  async createCheckin(data: CreateCheckinRequest): Promise<DockDoorWithCheckin> {
    const sanitizedPlannedPallets = this.sanitizePalletCount(data.pallets, 'pallets');
    const client = await this.pool.connect();
    
    try {
      await client.query('BEGIN');

      const now = getLocalISOString();

      // Check idempotency first
      const existing = await client.query('SELECT * FROM dock_checkins WHERE client_request_id = $1', [data.clientRequestId]);
      if (existing.rows.length > 0) {
        await client.query('COMMIT');
        // If doorId is null (parked/offline), return minimal structure
        if (data.doorId === null) {
          const checkin = this.toCamelCase(existing.rows[0]);
          return { checkin } as any;
        }
        return await this.getDoorWithCheckin(data.doorId) as DockDoorWithCheckin;
      }

      // Handle parked/offline trucks without door assignment
      if (data.doorId === null) {
        const shouldSetLoadStartTime = data.status === 'Checked In' || data.status === 'Loading' || data.status === 'Offload';

        let checkinResult;
        if (shouldSetLoadStartTime) {
          checkinResult = await client.query(`
            INSERT INTO dock_checkins (
              inbound_outbound, company, driver_name, pickup_number, pallets,
              commodity, forklift_driver, checker, plate_number, phone_number,
              door_id, status, status_start_time, load_start_time, created_at, updated_at, client_request_id, has_appointment, appointment_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
            RETURNING *
          `, [
            data.inboundOutbound, data.company, data.driverName, data.pickupNumber, sanitizedPlannedPallets,
            data.commodity, data.forkliftDriver, data.checker, data.plateNumber, data.phoneNumber,
            null, data.status, now, now, now, now, data.clientRequestId, data.hasAppointment, data.appointmentId || null
          ]);
        } else {
          checkinResult = await client.query(`
            INSERT INTO dock_checkins (
              inbound_outbound, company, driver_name, pickup_number, pallets,
              commodity, forklift_driver, checker, plate_number, phone_number,
              door_id, status, status_start_time, created_at, updated_at, client_request_id, has_appointment, appointment_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
            RETURNING *
          `, [
            data.inboundOutbound, data.company, data.driverName, data.pickupNumber, sanitizedPlannedPallets,
            data.commodity, data.forkliftDriver, data.checker, data.plateNumber, data.phoneNumber,
            null, data.status, now, now, now, data.clientRequestId, data.hasAppointment, data.appointmentId || null
          ]);
        }

        await client.query('COMMIT');
        
        // Return just the checkin data (no door involved)
        const checkin = this.toCamelCase(checkinResult.rows[0]);
        return { checkin } as any;
      }

      // Check if door is available
      const doorResult = await client.query('SELECT * FROM dock_doors WHERE door_id = $1', [data.doorId]);
      if (doorResult.rows.length === 0) {
        throw new Error(`Door ${data.doorId} not found`);
      }
      const door = this.toCamelCase(doorResult.rows[0]);
      
      if (door.currentCheckinId !== null) {
        throw new Error(`Door ${data.doorId} is already occupied`);
      }

      // Determine if we should set loadStartTime
      const shouldSetLoadStartTime = data.status === 'Checked In' || data.status === 'Loading' || data.status === 'Offload';

      let checkinResult;
      if (shouldSetLoadStartTime) {
        console.log('✅ Setting initial loadStartTime for new checkin with status:', data.status);
        checkinResult = await client.query(`
          INSERT INTO dock_checkins (
            inbound_outbound, company, driver_name, pickup_number, pallets,
            commodity, forklift_driver, checker, plate_number, phone_number,
            door_id, status, status_start_time, load_start_time, created_at, updated_at, client_request_id, has_appointment, appointment_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
          RETURNING id
        `, [
          data.inboundOutbound, data.company, data.driverName, data.pickupNumber, sanitizedPlannedPallets,
          data.commodity, data.forkliftDriver, data.checker, data.plateNumber, data.phoneNumber,
          data.doorId, data.status, now, now, now, now, data.clientRequestId, data.hasAppointment, data.appointmentId || null
        ]);
      } else {
        checkinResult = await client.query(`
          INSERT INTO dock_checkins (
            inbound_outbound, company, driver_name, pickup_number, pallets,
            commodity, forklift_driver, checker, plate_number, phone_number,
            door_id, status, status_start_time, created_at, updated_at, client_request_id, has_appointment, appointment_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
          RETURNING id
        `, [
          data.inboundOutbound, data.company, data.driverName, data.pickupNumber, sanitizedPlannedPallets,
          data.commodity, data.forkliftDriver, data.checker, data.plateNumber, data.phoneNumber,
          data.doorId, data.status, now, now, now, data.clientRequestId, data.hasAppointment, data.appointmentId || null
        ]);
      }

      const checkinId = checkinResult.rows[0].id;

      // Calculate elapsed time
      const elapsedSeconds = Math.floor((new Date(now).getTime() - new Date(door.statusStartTime).getTime()) / 1000);

      // Update door
      await client.query(`
        UPDATE dock_doors
        SET status = $1, current_checkin_id = $2, status_start_time = $3, updated_at = $4
        WHERE door_id = $5
      `, [data.status, checkinId, now, now, data.doorId]);

      // Log event
      await client.query(`
        INSERT INTO dock_events (door_id, checkin_id, old_status, new_status, event_time, elapsed_seconds, updated_by, note)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [data.doorId, checkinId, door.status, data.status, now, elapsedSeconds, 'System', 'Driver checked in']);

      await client.query('COMMIT');

      return await this.getDoorWithCheckin(data.doorId) as DockDoorWithCheckin;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async updateDoorStatus(data: UpdateDoorStatusRequest): Promise<DockDoorWithCheckin> {
    const client = await this.pool.connect();
    
    try {
      await client.query('BEGIN');

      const now = getLocalISOString();
      const doorResult = await client.query('SELECT * FROM dock_doors WHERE door_id = $1', [data.doorId]);
      
      if (doorResult.rows.length === 0) {
        throw new Error(`Door ${data.doorId} not found`);
      }

      const door = this.toCamelCase(doorResult.rows[0]);
      const elapsedSeconds = Math.floor((new Date(now).getTime() - new Date(door.statusStartTime).getTime()) / 1000);

      console.log('🔄 Updating door status:', {
        doorId: data.doorId,
        oldStatus: door.status,
        newStatus: data.newStatus,
        checkinId: door.currentCheckinId
      });

      // Update door
      await client.query(`
        UPDATE dock_doors
        SET status = $1, status_start_time = $2, updated_at = $3
        WHERE door_id = $4
      `, [data.newStatus, now, now, data.doorId]);

      // Update checkin if exists
      if (door.currentCheckinId) {
        await client.query(`
          UPDATE dock_checkins
          SET status = $1, status_start_time = $2, updated_at = $3
          WHERE id = $4
        `, [data.newStatus, now, now, door.currentCheckinId]);
        
        // Mark load start time if status is Loading or Offload
        if (data.newStatus === 'Checked In' || data.newStatus === 'Loading' || data.newStatus === 'Offload') {
          const checkinResult = await client.query('SELECT * FROM dock_checkins WHERE id = $1', [door.currentCheckinId]);
          const checkin = this.toCamelCase(checkinResult.rows[0]);
          
          if (!checkin.loadStartTime) {
            console.log('✅ Setting loadStartTime for checkin', door.currentCheckinId, 'at', now);
            await client.query(`
              UPDATE dock_checkins
              SET load_start_time = $1
              WHERE id = $2
            `, [now, door.currentCheckinId]);
          }
        }
      }

      // Log event
      await client.query(`
        INSERT INTO dock_events (door_id, checkin_id, old_status, new_status, event_time, elapsed_seconds, updated_by, note)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [data.doorId, door.currentCheckinId, door.status, data.newStatus, now, elapsedSeconds, data.updatedBy, data.note || null]);

      await client.query('COMMIT');

      return await this.getDoorWithCheckin(data.doorId) as DockDoorWithCheckin;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async clearDoor(data: ClearDoorRequest): Promise<DockDoorWithCheckin> {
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
    const client = await this.pool.connect();
    
    try {
      await client.query('BEGIN');

      const now = getLocalISOString();
      const doorResult = await client.query('SELECT * FROM dock_doors WHERE door_id = $1', [data.doorId]);
      
      if (doorResult.rows.length === 0) {
        throw new Error(`Door ${data.doorId} not found`);
      }

      const door = this.toCamelCase(doorResult.rows[0]);
      const elapsedSeconds = Math.floor((new Date(now).getTime() - new Date(door.statusStartTime).getTime()) / 1000);

      // Save the checkin ID before we clear it
      const savedCheckinId = door.currentCheckinId;
      const savedStatus = door.status;

      // Close checkin if exists and record performance metrics
      if (savedCheckinId) {
        const checkinResult = await client.query('SELECT * FROM dock_checkins WHERE id = $1', [savedCheckinId]);
        const checkin = this.toCamelCase(checkinResult.rows[0]);
        const effectiveActualPallets = this.getSafePalletCount(
          sanitizedActualPallets,
          checkin.pallets,
          DatabaseService.MAX_REASONABLE_TRUCK_PALLETS
        );
        
        console.log('🚪 Clearing door - Checkin data:', {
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
          checkinId: savedCheckinId,
          forkliftDriver: checkin.forkliftDriver
        });

        await client.query(`
          UPDATE dock_checkins
          SET closed_at = $1, updated_at = $2, actual_pallets = $3, load_start_time = COALESCE(load_start_time, $4), load_end_time = $5, total_minutes = $6
          WHERE id = $7
        `, [now, now, effectiveActualPallets, effectiveLoadStartTime, loadEndTime, totalMinutes, savedCheckinId]);

        // Verify the update
        const verifyResult = await client.query('SELECT id, load_start_time, total_minutes, actual_pallets, load_end_time, closed_at, forklift_driver FROM dock_checkins WHERE id = $1', [savedCheckinId]);
        console.log('✅ Verified data after update:', verifyResult.rows[0]);

        console.log('✅ Checkin closed successfully:', {
          id: savedCheckinId,
          closedAt: now,
          forkliftDriver: checkin.forkliftDriver,
          totalMinutes,
          actualPallets: data.actualPallets || checkin.pallets
        });
      }

      // Log event BEFORE clearing the door (while we still have checkin_id)
      console.log('📝 Logging dock event:', {
        doorId: data.doorId,
        checkinId: savedCheckinId,
        oldStatus: savedStatus,
        newStatus: 'Open',
        eventTime: now
      });

      await client.query(`
        INSERT INTO dock_events (door_id, checkin_id, old_status, new_status, event_time, elapsed_seconds, updated_by, note)
        VALUES ($1, $2, $3, 'Open', $4, $5, $6, 'Door cleared')
      `, [data.doorId, savedCheckinId, savedStatus, now, elapsedSeconds, data.updatedBy]);

      // Update door to Open
      await client.query(`
        UPDATE dock_doors
        SET status = 'Open', current_checkin_id = NULL, status_start_time = $1, updated_at = $2
        WHERE door_id = $3
      `, [now, now, data.doorId]);

      await client.query('COMMIT');
      console.log('✅ Door cleared and event logged successfully');

      return await this.getDoorWithCheckin(data.doorId) as DockDoorWithCheckin;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // ==================== DOCK HISTORY ====================

  async getDockEvents(filters?: {
    startDate?: string;
    endDate?: string;
    doorId?: number;
    status?: DoorStatus;
  }): Promise<DockEvent[]> {
    let query = `
      SELECT 
        e.id,
        e.door_id,
        e.checkin_id,
        e.old_status,
        e.new_status,
        e.event_time,
        e.elapsed_seconds,
        e.updated_by,
        e.note,
        c.company,
        c.driver_name,
        c.pickup_number,
        c.pallets,
        c.actual_pallets,
        c.inbound_outbound,
        c.forklift_driver,
        c.checker,
        COALESCE(c.load_start_time, c.status_start_time, c.created_at, e.event_time) AS load_start_time,
        COALESCE(c.load_end_time, c.closed_at, e.event_time) AS load_end_time
      FROM dock_events e
      LEFT JOIN dock_checkins c ON e.checkin_id = c.id
      WHERE 1=1
    `;
    const params: any[] = [];
    let paramIndex = 1;

    if (filters?.startDate) {
      query += ` AND e.event_time >= $${paramIndex++}`;
      params.push(filters.startDate);
    }

    if (filters?.endDate) {
      query += ` AND e.event_time <= $${paramIndex++}`;
      params.push(filters.endDate);
    }

    if (filters?.doorId) {
      query += ` AND e.door_id = $${paramIndex++}`;
      params.push(filters.doorId);
    }

    if (filters?.status) {
      query += ` AND e.new_status = $${paramIndex++}`;
      params.push(filters.status);
    }

    query += ' ORDER BY e.event_time DESC LIMIT 10000';

    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
  }

  async getActiveCheckins(): Promise<DockCheckin[]> {
    const result = await this.pool.query(`
      SELECT * FROM dock_checkins 
      WHERE closed_at IS NULL 
      ORDER BY created_at DESC
    `);
    return this.toCamelCase(result.rows);
  }

  async getAllCheckins(filters?: {
    startDate?: string;
    endDate?: string;
    doorId?: number;
    company?: string;
    driverName?: string;
    pickupNumber?: string;
    type?: string;
    includeActive?: boolean;
  }): Promise<DockCheckin[]> {
    let query = 'SELECT * FROM dock_checkins WHERE 1=1';
    const params: any[] = [];
    let paramIndex = 1;

    if (filters?.startDate) {
      query += ` AND created_at >= $${paramIndex++}`;
      params.push(filters.startDate);
    }

    if (filters?.endDate) {
      query += ` AND created_at <= $${paramIndex++}`;
      params.push(filters.endDate);
    }

    if (filters?.doorId) {
      query += ` AND door_id = $${paramIndex++}`;
      params.push(filters.doorId);
    }

    if (filters?.company) {
      query += ` AND company ILIKE $${paramIndex++}`;
      params.push(`%${filters.company}%`);
    }

    if (filters?.driverName) {
      query += ` AND driver_name ILIKE $${paramIndex++}`;
      params.push(`%${filters.driverName}%`);
    }

    if (filters?.pickupNumber) {
      query += ` AND pickup_number ILIKE $${paramIndex++}`;
      params.push(`%${filters.pickupNumber}%`);
    }

    if (filters?.type) {
      query += ` AND inbound_outbound = $${paramIndex++}`;
      params.push(filters.type);
    }

    if (filters?.includeActive === false) {
      query += ' AND closed_at IS NOT NULL';
    }

    query += ' ORDER BY created_at DESC';

    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
  }

  async listContainerForecasts(filters?: { vessel?: string; location?: string; releaseStatus?: string; search?: string }): Promise<any[]> {
    let query = 'SELECT * FROM container_forecasts WHERE 1=1';
    const params: any[] = [];
    if (filters?.vessel) { params.push(filters.vessel); query += ` AND vessel = $${params.length}`; }
    if (filters?.location) { params.push(filters.location); query += ` AND drop_off_location = $${params.length}`; }
    if (filters?.releaseStatus) { params.push(filters.releaseStatus); query += ` AND release_status = $${params.length}`; }
    if (filters?.search) {
      params.push(`%${filters.search}%`);
      const index = params.length;
      query += ` AND (vessel ILIKE $${index} OR container_number ILIKE $${index} OR chassis ILIKE $${index} OR pickup_number ILIKE $${index} OR drop_off_location ILIKE $${index} OR release_status ILIKE $${index})`;
    }
    query += ' ORDER BY vessel_eta ASC NULLS LAST, vessel ASC, container_number ASC';
    return this.toCamelCase((await this.pool.query(query, params)).rows);
  }

  async getContainerForecastSummary(filters?: { startDate?: string; endDate?: string }): Promise<any[]> {
    let query = `SELECT vessel, drop_off_location, COUNT(*)::INTEGER AS container_count,
      COUNT(*) FILTER (WHERE release_status = 'Released')::INTEGER AS released_count,
      COUNT(*) FILTER (WHERE overweight_permit = true)::INTEGER AS overweight_count
      FROM container_forecasts WHERE 1=1`;
    const params: any[] = [];
    if (filters?.startDate) { params.push(filters.startDate); query += ` AND vessel_eta >= $${params.length}`; }
    if (filters?.endDate) { params.push(filters.endDate); query += ` AND vessel_eta <= $${params.length}`; }
    query += ' GROUP BY vessel, drop_off_location ORDER BY vessel ASC, drop_off_location ASC';
    return this.toCamelCase((await this.pool.query(query, params)).rows);
  }

  async createContainerForecast(data: any, actor: string): Promise<any> {
    const vessel = String(data.vessel || '').trim();
    const containerNumber = String(data.containerNumber || '').trim().toUpperCase();
    const dropOffLocation = String(data.dropOffLocation || '').trim();
    if (!vessel || !containerNumber || !dropOffLocation) throw new Error('Vessel, full container number, and drop-off location are required.');
    const now = getLocalISOString();
    const result = await this.pool.query(`INSERT INTO container_forecasts (
      steamship_line, vessel, container_number, customer, commodity, carrier, carrier_type, chassis, weight, addon_charge, overweight_permit,
      permit_number, nd_nt_number, ratecon_number, rate_amount, pickup_number, pickup_scac, driver_load, port_appointment_number,
      delivery_eta, drop_off_location, empty_return_date, empty_last_free_day, full_pickup_last_free_day, empty_return_driver,
      vessel_eta, release_status, dispatch_status, tir_document_file, delivery_order_file, notes, created_by, updated_by, created_at, updated_at
    ) VALUES (${Array.from({ length: 35 }, (_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, [
      data.steamshipLine || null, vessel, containerNumber, data.customer || null, data.commodity || null, data.carrier || null,
      data.carrierType || null,
      data.chassis || null, data.weight ?? null, data.addonCharge ?? null, Boolean(data.overweightPermit),
      data.permitNumber || null, data.ndNtNumber || null, data.rateconNumber || null, data.rateAmount ?? null,
      data.pickupNumber || null, data.pickupScac || null, data.driverLoad || null, data.portAppointmentNumber || null,
      data.deliveryEta || null, dropOffLocation, data.emptyReturnDate || null, data.emptyLastFreeDay || null,
      data.fullPickupLastFreeDay || null, data.emptyReturnDriver || null, data.vesselEta || null,
      data.releaseStatus || 'Pending', data.dispatchStatus || 'Pending', data.tirDocumentFile || null,
      data.deliveryOrderFile || null, data.notes || null, actor, actor, now, now,
    ]);
    return this.toCamelCase(result.rows[0]);
  }

  async updateContainerForecast(id: number, data: any, actor: string): Promise<any> {
    const columns: Record<string, string> = {
      steamshipLine: 'steamship_line', vessel: 'vessel', containerNumber: 'container_number', customer: 'customer',
      commodity: 'commodity', carrier: 'carrier', carrierType: 'carrier_type', chassis: 'chassis', weight: 'weight', addonCharge: 'addon_charge',
      overweightPermit: 'overweight_permit', permitNumber: 'permit_number', ndNtNumber: 'nd_nt_number',
      rateconNumber: 'ratecon_number', rateAmount: 'rate_amount', pickupNumber: 'pickup_number', pickupScac: 'pickup_scac',
      driverLoad: 'driver_load', portAppointmentNumber: 'port_appointment_number', deliveryEta: 'delivery_eta',
      dropOffLocation: 'drop_off_location', emptyReturnDate: 'empty_return_date', emptyLastFreeDay: 'empty_last_free_day',
      fullPickupLastFreeDay: 'full_pickup_last_free_day', emptyReturnDriver: 'empty_return_driver',
      vesselEta: 'vessel_eta', releaseStatus: 'release_status', dispatchStatus: 'dispatch_status',
      tirDocumentFile: 'tir_document_file', deliveryOrderFile: 'delivery_order_file', notes: 'notes',
    };
    const fields: string[] = [];
    const values: any[] = [];
    for (const [key, column] of Object.entries(columns)) {
      if (data[key] === undefined) continue;
      values.push(key === 'overweightPermit' ? Boolean(data[key]) : data[key] === '' ? null : data[key]);
      fields.push(`${column} = $${values.length}`);
    }
    if (data.vessel !== undefined && !String(data.vessel).trim()) throw new Error('Vessel is required.');
    if (data.containerNumber !== undefined && !String(data.containerNumber).trim()) throw new Error('Full container number is required.');
    if (data.dropOffLocation !== undefined && !String(data.dropOffLocation).trim()) throw new Error('Drop-off location is required.');
    if (!fields.length) throw new Error('No forecast changes supplied.');
    values.push(actor);
    fields.push(`updated_by = $${values.length}`);
    values.push(getLocalISOString());
    fields.push(`updated_at = $${values.length}`);
    values.push(id);
    const result = await this.pool.query(`UPDATE container_forecasts SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`, values);
    return result.rows.length ? this.toCamelCase(result.rows[0]) : null;
  }

  async deleteContainerForecast(id: number): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM container_forecasts WHERE id = $1', [id]);
    return (result.rowCount || 0) > 0;
  }

  async createExtraServiceEntry(data: {
    serviceDate: string;
    serviceType: string;
    unitType: string;
    quantity: number;
    workerCount: number;
    totalRevenue: number;
    notes?: string;
    capturedBy?: string;
  }): Promise<any> {
    const now = getLocalISOString();
    const result = await this.pool.query(`
      INSERT INTO extra_service_entries (
        service_date, service_type, unit_type, quantity, worker_count, total_revenue, notes, captured_by, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
    `, [
      data.serviceDate,
      data.serviceType,
      data.unitType,
      data.quantity,
      data.workerCount,
      data.totalRevenue,
      data.notes || null,
      data.capturedBy || null,
      now,
      now,
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async getExtraServiceEntries(filters?: {
    date?: string;
    startDate?: string;
    endDate?: string;
  }): Promise<any[]> {
    let query = 'SELECT * FROM extra_service_entries WHERE 1=1';
    const params: any[] = [];
    let paramIndex = 1;

    if (filters?.date) {
      query += ` AND service_date = $${paramIndex++}`;
      params.push(filters.date);
    } else {
      if (filters?.startDate) {
        query += ` AND service_date >= $${paramIndex++}`;
        params.push(filters.startDate);
      }

      if (filters?.endDate) {
        query += ` AND service_date <= $${paramIndex++}`;
        params.push(filters.endDate);
      }
    }

    query += ' ORDER BY created_at DESC';
    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
  }

  async updateCheckin(checkinId: number, updates: Partial<DockCheckin>, updatedBy: string): Promise<DockCheckin> {
    const client = await this.pool.connect();
    
    try {
      await client.query('BEGIN');

      // Get current check-in data
      const currentResult = await client.query('SELECT * FROM dock_checkins WHERE id = $1', [checkinId]);
      if (currentResult.rows.length === 0) {
        throw new Error(`Check-in ${checkinId} not found`);
      }
      
      const current = currentResult.rows[0];
      const now = getLocalISOString();
      
      // Handle door changes first
      if ('doorId' in updates && updates.doorId !== current.door_id) {
        const oldDoorId = current.door_id;
        const newDoorId = updates.doorId;

        // Clear old door's current_checkin_id
        if (oldDoorId !== null) {
          await client.query(`
            UPDATE dock_doors
            SET current_checkin_id = NULL, status = 'Open', status_start_time = $1, updated_at = $2
            WHERE door_id = $3
          `, [now, now, oldDoorId]);
        }

        // Set new door's current_checkin_id and status
        if (newDoorId !== null) {
          const doorResult = await client.query('SELECT * FROM dock_doors WHERE door_id = $1', [newDoorId]);
          if (doorResult.rows.length === 0) {
            throw new Error(`Door ${newDoorId} not found`);
          }
          const door = doorResult.rows[0];
          if (door.current_checkin_id && door.current_checkin_id !== checkinId) {
            throw new Error(`Door ${newDoorId} is already occupied`);
          }

          await client.query(`
            UPDATE dock_doors
            SET current_checkin_id = $1, status = $2, status_start_time = $3, updated_at = $4
            WHERE door_id = $5
          `, [checkinId, updates.status || current.status, now, now, newDoorId]);
        }

        // Update check-in's door_id
        await client.query('UPDATE dock_checkins SET door_id = $1, updated_at = $2 WHERE id = $3', [newDoorId, now, checkinId]);
        
        // Log door change
        await client.query(`
          INSERT INTO checkin_audit_log (checkin_id, field_name, old_value, new_value, changed_by, changed_at)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, [checkinId, 'doorId', String(oldDoorId || ''), String(newDoorId || ''), updatedBy, now]);
      }
      
      // Map camelCase to snake_case
      const fieldMap: Record<string, string> = {
        status: 'status',
        inboundOutbound: 'inbound_outbound',
        company: 'company',
        driverName: 'driver_name',
        pickupNumber: 'pickup_number',
        pallets: 'pallets',
        actualPallets: 'actual_pallets',
        commodity: 'commodity',
        forkliftDriver: 'forklift_driver',
        checker: 'checker',
        plateNumber: 'plate_number',
        phoneNumber: 'phone_number'
      };

      // Build update query and log changes
      const updateFields: string[] = [];
      const updateValues: any[] = [];
      let paramIndex = 1;

      for (const [camelKey, value] of Object.entries(updates)) {
        if (value === undefined || camelKey === 'doorId' || !fieldMap[camelKey]) continue;

        let normalizedValue: any = value;
        if (camelKey === 'pallets') {
          normalizedValue = this.sanitizePalletCount(value as number, 'pallets');
        } else if (camelKey === 'actualPallets') {
          normalizedValue = this.sanitizePalletCount(value as number, 'actualPallets', DatabaseService.MAX_REASONABLE_TRUCK_PALLETS);
        }
        
        const snakeKey = fieldMap[camelKey];
        const oldValue = current[snakeKey];
        
        // Only update and log if value actually changed
        if (oldValue !== normalizedValue) {
          updateFields.push(`${snakeKey} = $${paramIndex++}`);
          updateValues.push(normalizedValue);
          
          // Log the change
          await client.query(`
            INSERT INTO checkin_audit_log (checkin_id, field_name, old_value, new_value, changed_by, changed_at)
            VALUES ($1, $2, $3, $4, $5, $6)
          `, [checkinId, camelKey, String(oldValue || ''), String(normalizedValue || ''), updatedBy, now]);
        }
      }

      if (updateFields.length === 0) {
        await client.query('COMMIT');
        return this.toCamelCase(current);
      }

      // Add updated_at
      updateFields.push(`updated_at = $${paramIndex++}`);
      updateValues.push(now);
      updateValues.push(checkinId);

      // Execute update
      const updateQuery = `
        UPDATE dock_checkins 
        SET ${updateFields.join(', ')}
        WHERE id = $${paramIndex}
        RETURNING *
      `;
      
      const result = await client.query(updateQuery, updateValues);
      
      // If status was changed, also update the door's status and check-in's status_start_time
      if (updates.status && current.status !== updates.status) {
        // Update check-in status_start_time
        await client.query(`
          UPDATE dock_checkins
          SET status_start_time = $1
          WHERE id = $2
        `, [now, checkinId]);
        
        // Update door status
        await client.query(`
          UPDATE dock_doors
          SET status = $1, status_start_time = $2, updated_at = $3
          WHERE current_checkin_id = $4
        `, [updates.status, now, now, checkinId]);
      }
      
      await client.query('COMMIT');
      return this.toCamelCase(result.rows[0]);
      
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getCheckinAuditLog(checkinId: number): Promise<any[]> {
    const result = await this.pool.query(`
      SELECT * FROM checkin_audit_log 
      WHERE checkin_id = $1 
      ORDER BY changed_at DESC
    `, [checkinId]);
    
    return result.rows.map(row => this.toCamelCase(row));
  }

  // ==================== PRODUCTION ====================

  async createProductionEntry(data: CreateProductionEntryRequest): Promise<ProductionEntry> {
    const now = getLocalISOString();

    const result = await this.pool.query(`
      INSERT INTO production_entries (
        date, shift, line_number, labor_hours, labor_rate, pallets, cases, scrap_cases, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `, [
      data.date,
      data.shift,
      data.lineNumber,
      data.laborHours,
      data.laborRate,
      data.pallets,
      data.cases,
      data.scrapCases,
      now
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async getProductionEntries(filters?: {
    startDate?: string;
    endDate?: string;
    shift?: string;
    lineNumber?: number;
  }): Promise<ProductionEntry[]> {
    let query = 'SELECT * FROM production_entries WHERE 1=1';
    const params: any[] = [];
    let paramIndex = 1;

    if (filters?.startDate) {
      query += ` AND date >= $${paramIndex++}`;
      params.push(filters.startDate);
    }

    if (filters?.endDate) {
      query += ` AND date <= $${paramIndex++}`;
      params.push(filters.endDate);
    }

    if (filters?.shift) {
      query += ` AND shift = $${paramIndex++}`;
      params.push(filters.shift);
    }

    if (filters?.lineNumber) {
      query += ` AND line_number = $${paramIndex++}`;
      params.push(filters.lineNumber);
    }

    query += ' ORDER BY date DESC, shift, line_number';

    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
  }

  // ==================== APPOINTMENTS ====================

  async createAppointment(data: {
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
  }, connection: Pool | PoolClient = this.pool): Promise<DockRequestAppointment> {
    const now = getLocalISOString();
    const result = await connection.query(`
      INSERT INTO appointments (
        appointment_date, appointment_time, company, contact_name, contact_phone,
        pickup_number, pickup_number_2, pickup_number_3, customer, carrier, type, door_id, pallets, commodity, notes, confirmation_number, status, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
      RETURNING *
    `, [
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
    ]);

    const appointment = result.rows[0];
    const confirmationNumber = `APPT-${data.appointmentDate.replace(/-/g, '')}-${String(appointment.id).padStart(6, '0')}`;
    const updated = await connection.query(
      'UPDATE appointments SET confirmation_number = $1 WHERE id = $2 RETURNING *',
      [confirmationNumber, appointment.id]
    );
    return this.toCamelCase(updated.rows[0]);
  }

  async getAppointments(filters?: {
    startDate?: string;
    endDate?: string;
    type?: string;
    status?: string;
  }) {
    let query = 'SELECT * FROM appointments WHERE 1=1';
    const params: any[] = [];
    let paramIndex = 1;

    if (filters?.startDate) {
      query += ` AND appointment_date >= $${paramIndex++}`;
      params.push(filters.startDate);
    }

    if (filters?.endDate) {
      query += ` AND appointment_date <= $${paramIndex++}`;
      params.push(filters.endDate);
    }

    if (filters?.type) {
      query += ` AND type = $${paramIndex++}`;
      params.push(filters.type);
    }

    if (filters?.status) {
      query += ` AND status = $${paramIndex++}`;
      params.push(filters.status);
    }

    query += ' ORDER BY appointment_date, appointment_time';

    const result = await this.pool.query(query, params);
    console.log('PostgreSQL raw result rows:', result.rows);
    const converted = this.toCamelCase(result.rows);
    console.log('After toCamelCase:', converted);
    return converted;
  }

  async authenticateCustomerPortalCode(code: string): Promise<string | null> {
    const result = await this.pool.query(
      'SELECT customer FROM customer_portal_accounts WHERE pin = $1 AND active = TRUE',
      [String(code || '').trim()]
    );
    return result.rows[0]?.customer || null;
  }

  async saveDockCheckerUpload(filename: string, data: Buffer, mimeType: string) {
    await this.saveDispatchDocument(filename, data, mimeType);
  }

  async getDockCheckerUpload(filename: string) {
    return this.getDispatchDocument(filename);
  }

  async saveDispatchDocument(filename: string, data: Buffer, mimeType: string) {
    await this.pool.query(
      'INSERT INTO dock_checker_uploads (filename, data, mime_type, created_at) VALUES ($1, $2, $3, $4)',
      [filename, data, mimeType, getLocalISOString()]
    );
  }

  async getDispatchDocument(filename: string) {
    const result = await this.pool.query(
      'SELECT data, mime_type FROM dock_checker_uploads WHERE filename = $1',
      [filename]
    );
    const row = result.rows[0];
    return row ? { data: row.data, mimeType: row.mime_type } : null;
  }

  async deleteDispatchDocument(filename: string) {
    await this.pool.query('DELETE FROM dock_checker_uploads WHERE filename = $1', [filename]);
  }

  async getCustomerPortalAccounts() {
    const result = await this.pool.query('SELECT customer, pin, active, created_at, updated_at FROM customer_portal_accounts ORDER BY customer');
    return this.toCamelCase(result.rows);
  }

  async createCustomerPortalAccount(customer: string, pin: string) {
    const now = getLocalISOString();
    const result = await this.pool.query(`
      INSERT INTO customer_portal_accounts (customer, pin, created_at, updated_at)
      VALUES ($1, $2, $3, $3)
      RETURNING customer, pin, active, created_at, updated_at
    `, [customer.trim(), pin.trim(), now]);
    return this.toCamelCase(result.rows[0]);
  }

  async updateCustomerPortalAccount(customer: string, data: { pin?: string; active?: boolean }) {
    const fields: string[] = [];
    const params: any[] = [];
    if (data.pin !== undefined) { fields.push(`pin = $${params.length + 1}`); params.push(data.pin.trim()); }
    if (data.active !== undefined) { fields.push(`active = $${params.length + 1}`); params.push(data.active); }
    if (fields.length === 0) throw new Error('No account changes supplied.');
    fields.push(`updated_at = $${params.length + 1}`);
    params.push(getLocalISOString());
    params.push(customer.trim());
    const result = await this.pool.query(
      `UPDATE customer_portal_accounts SET ${fields.join(', ')} WHERE customer = $${params.length} RETURNING customer, pin, active, created_at, updated_at`,
      params
    );
    if (!result.rows[0]) throw new Error('Customer portal account not found.');
    return this.toCamelCase(result.rows[0]);
  }

  async createCustomerScheduleRequest(request: {
    customer: string;
    requestedDate: string;
    orderNumber: string;
    commodity: string;
    quantity: number;
    contactName?: string;
    contactEmail?: string;
    notes?: string;
  }) {
    const now = getLocalISOString();
    const result = await this.pool.query(`
      INSERT INTO customer_schedule_requests (
        customer, requested_date, order_number, commodity, quantity,
        contact_name, contact_email, notes, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
      RETURNING *
    `, [
      request.customer,
      request.requestedDate,
      request.orderNumber,
      request.commodity,
      request.quantity,
      request.contactName || null,
      request.contactEmail || null,
      request.notes || null,
      now,
    ]);
    return this.toCamelCase(result.rows[0]);
  }

  async updateAppointment(id: number, data: {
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
    let paramIndex = 1;

    if (data.appointmentDate !== undefined) {
      fields.push(`appointment_date = $${paramIndex++}`);
      params.push(data.appointmentDate);
    }
    if (data.appointmentTime !== undefined) {
      fields.push(`appointment_time = $${paramIndex++}`);
      params.push(data.appointmentTime);
    }
    if (data.company !== undefined) {
      fields.push(`company = $${paramIndex++}`);
      params.push(data.company);
    }
    if (data.contactName !== undefined) {
      fields.push(`contact_name = $${paramIndex++}`);
      params.push(data.contactName);
    }
    if (data.contactPhone !== undefined) {
      fields.push(`contact_phone = $${paramIndex++}`);
      params.push(data.contactPhone);
    }
    if (data.pickupNumber !== undefined) {
      fields.push(`pickup_number = $${paramIndex++}`);
      params.push(data.pickupNumber);
    }
    if (data.pickupNumber2 !== undefined) {
      fields.push(`pickup_number_2 = $${paramIndex++}`);
      params.push(data.pickupNumber2 || null);
    }
    if (data.pickupNumber3 !== undefined) {
      fields.push(`pickup_number_3 = $${paramIndex++}`);
      params.push(data.pickupNumber3 || null);
    }
    if (data.customer !== undefined) {
      fields.push(`customer = $${paramIndex++}`);
      params.push(data.customer);
    }
    if (data.carrier !== undefined) {
      fields.push(`carrier = $${paramIndex++}`);
      params.push(data.carrier);
    }
    if (data.type !== undefined) {
      fields.push(`type = $${paramIndex++}`);
      params.push(data.type);
    }
    if (data.doorId !== undefined) {
      fields.push(`door_id = $${paramIndex++}`);
      params.push(data.doorId);
    }
    if (data.pallets !== undefined) {
      fields.push(`pallets = $${paramIndex++}`);
      params.push(data.pallets);
    }
    if (data.commodity !== undefined) {
      fields.push(`commodity = $${paramIndex++}`);
      params.push(data.commodity);
    }
    if (data.notes !== undefined) {
      fields.push(`notes = $${paramIndex++}`);
      params.push(data.notes);
    }
    if (data.status !== undefined) {
      fields.push(`status = $${paramIndex++}`);
      params.push(data.status);
    }

    fields.push(`updated_at = $${paramIndex++}`);
    params.push(now);
    params.push(id);

    const result = await this.pool.query(
      `UPDATE appointments SET ${fields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      params
    );

    return this.toCamelCase(result.rows[0]);
  }

  async deleteAppointment(id: number) {
    const result = await this.pool.query('DELETE FROM appointments WHERE id = $1', [id]);
    return result;
  }

  // ==================== LABOR TRACKING ====================

  async createLaborSnapshot(data: { 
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
    await this.startOrGetShiftSession(shiftNumber, data.shift, data.shippingReceivingHeadcount, data.productionHeadcount);

    const result = await this.pool.query(`
      INSERT INTO labor_snapshots (
        timestamp, shipping_receiving_headcount, production_headcount,
        shipping_receiving_labor_cost, production_labor_cost,
        total_headcount, total_labor_cost, recorded_by, shift, notes,
        warehouse_overtime_hours, production_overtime_hours
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *
    `, [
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
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async getLatestLaborSnapshot() {
    const result = await this.pool.query(
      'SELECT * FROM labor_snapshots ORDER BY timestamp DESC LIMIT 1'
    );
    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  async getLaborSnapshots(options?: { 
    startDate?: string; 
    endDate?: string; 
    shift?: string; 
    limit?: number 
  }) {
    let query = 'SELECT * FROM labor_snapshots WHERE 1=1';
    const params: any[] = [];
    let paramIndex = 1;

    if (options?.startDate) {
      query += ` AND timestamp >= $${paramIndex++}`;
      params.push(options.startDate);
    }
    if (options?.endDate) {
      query += ` AND timestamp <= $${paramIndex++}`;
      params.push(options.endDate);
    }
    if (options?.shift) {
      query += ` AND shift = $${paramIndex++}`;
      params.push(options.shift);
    }

    query += ' ORDER BY timestamp DESC';

    if (options?.limit) {
      query += ` LIMIT $${paramIndex++}`;
      params.push(options.limit);
    }

    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
  }

  async getLaborSummary(): Promise<LaborSummary> {
    // Check if there's an active shift first
    const today = getLocalISOString().split('T')[0];
    const activeShiftResult = await this.pool.query(`
      SELECT id FROM shift_sessions 
      WHERE date = $1 AND status = 'active'
      LIMIT 1
    `, [today]);
    
    const hasActiveShift = activeShiftResult.rows.length > 0;
    const departmentLive = await this.getDepartmentLaborLive(today);
    const productionLive = departmentLive.departments.find((row: any) => row.department === 'production');
    const warehouseLive = departmentLive.departments.find((row: any) => row.department === 'warehouse');
    const hasDepartmentTrackerData = departmentLive.departments.some((row: any) => row.status !== 'not-started');
    
    const latest = await this.getLatestLaborSnapshot();
    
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
    const todayResult = await this.pool.query(
      `SELECT * FROM labor_snapshots 
       WHERE DATE(timestamp) = $1 
       ORDER BY timestamp`,
      [today]
    );
    const todaySnapshots = this.toCamelCase(todayResult.rows);

    // Get week's data
    const weekAgo = getLocalISOString(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
    const weekResult = await this.pool.query(
      'SELECT * FROM labor_snapshots WHERE timestamp >= $1',
      [weekAgo]
    );
    const weekSnapshots = this.toCamelCase(weekResult.rows);

    const dailyLaborCost = todaySnapshots.reduce((sum: number, s: any) => sum + s.totalLaborCost, 0);
    const weeklyLaborCost = weekSnapshots.reduce((sum: number, s: any) => sum + s.totalLaborCost, 0);

    const avgSR = weekSnapshots.length > 0
      ? weekSnapshots.reduce((sum: number, s: any) => sum + s.shippingReceivingHeadcount, 0) / weekSnapshots.length
      : 0;
    const avgProd = weekSnapshots.length > 0
      ? weekSnapshots.reduce((sum: number, s: any) => sum + s.productionHeadcount, 0) / weekSnapshots.length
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
  async startOrGetShiftSession(shiftNumber: number, shiftName: string, warehouseHeadcount: number, productionHeadcount: number): Promise<any> {
    const today = getLocalISOString().split('T')[0];
    console.log('🚀 startOrGetShiftSession called:', { today, shiftNumber, shiftName, warehouseHeadcount, productionHeadcount });
    
    // Check if ACTIVE shift already exists today
    const existingResult = await this.pool.query(`
      SELECT * FROM shift_sessions 
      WHERE date = $1 AND shift_number = $2 AND status = 'active'
    `, [today, shiftNumber]);

    if (existingResult.rows.length > 0) {
      console.log('✅ Active shift already exists:', existingResult.rows[0]);
      return this.toCamelCase(existingResult.rows[0]);
    }

    console.log('📝 Creating new shift session (no active shift found)...');
    // Create new shift session
    const now = getLocalISOString();
    const result = await this.pool.query(`
      INSERT INTO shift_sessions (
        date, shift_number, shift_name, start_time, status,
        starting_warehouse_headcount, starting_production_headcount,
        total_labor_cost, elapsed_minutes
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `, [today, shiftNumber, shiftName, now, 'active', warehouseHeadcount, productionHeadcount, 0, 0]);

    console.log('✅ Shift created successfully:', result.rows[0]);
    return this.toCamelCase(result.rows[0]);
  }

  async getCurrentShiftSession(): Promise<any> {
    const today = getLocalISOString().split('T')[0];
    console.log('🔍 getCurrentShiftSession called for date:', today);
    
    // Get active shift for today
    const shiftResult = await this.pool.query(`
      SELECT * FROM shift_sessions 
      WHERE date = $1 AND status = 'active'
      ORDER BY shift_number DESC
      LIMIT 1
    `, [today]);

    console.log('Query result:', {
      rowCount: shiftResult.rows.length,
      rows: shiftResult.rows
    });

    if (shiftResult.rows.length === 0) {
      console.log('❌ No active shift found for today');
      return null;
    }

    const activeShift = this.toCamelCase(shiftResult.rows[0]);
    console.log('✅ Found active shift:', activeShift);

    // Calculate elapsed time
    const startTime = new Date(activeShift.startTime);
    const now = new Date();
    const elapsedMs = now.getTime() - startTime.getTime();
    const elapsedMinutes = Math.floor(elapsedMs / (1000 * 60));

    // Get latest labor snapshot for current headcount (use most recent snapshot today)
    const todayStart = `${today}T00:00:00`;
    const snapshotResult = await this.pool.query(`
      SELECT * FROM labor_snapshots 
      WHERE timestamp >= $1 
      ORDER BY timestamp DESC 
      LIMIT 1
    `, [todayStart]);

    const latestSnapshot = snapshotResult.rows.length > 0 ? this.toCamelCase(snapshotResult.rows[0]) : null;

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

    const departmentLive = await this.getDepartmentLaborLive(today);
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

  async endShiftSession(shiftNumber: number, endedBy: string): Promise<any> {
    const today = getLocalISOString().split('T')[0];
    const now = getLocalISOString();

    // Get the active shift
    const shiftResult = await this.pool.query(`
      SELECT * FROM shift_sessions 
      WHERE date = $1 AND shift_number = $2 AND status = 'active'
    `, [today, shiftNumber]);

    if (shiftResult.rows.length === 0) {
      throw new Error('No active shift found to end');
    }

    const shift = this.toCamelCase(shiftResult.rows[0]);

    // Calculate final metrics
    const startTime = new Date(shift.startTime);
    const endTime = new Date(now);
    const elapsedMs = endTime.getTime() - startTime.getTime();
    const elapsedMinutes = Math.floor(elapsedMs / (1000 * 60));

    // Get final headcount from latest snapshot
    const snapshotResult = await this.pool.query(`
      SELECT * FROM labor_snapshots 
      WHERE timestamp >= $1 
      ORDER BY timestamp DESC 
      LIMIT 1
    `, [shift.startTime]);

    const latestSnapshot = snapshotResult.rows.length > 0 ? this.toCamelCase(snapshotResult.rows[0]) : null;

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
    const updateResult = await this.pool.query(`
      UPDATE shift_sessions 
      SET end_time = $1, status = 'completed', 
          final_warehouse_headcount = $2, final_production_headcount = $3,
          total_labor_cost = $4, elapsed_minutes = $5, ended_by = $6
      WHERE id = $7
      RETURNING *
    `, [now, finalWarehouseHeadcount, finalProductionHeadcount, 
        Math.round(totalLaborCost * 100) / 100, elapsedMinutes, endedBy, shift.id]);

    return this.toCamelCase(updateResult.rows[0]);
  }

  async getShiftSessions(date?: string): Promise<any[]> {
    let query = 'SELECT * FROM shift_sessions ORDER BY date DESC, shift_number ASC';
    const params: any[] = [];

    if (date) {
      query = 'SELECT * FROM shift_sessions WHERE date = $1 ORDER BY shift_number ASC';
      params.push(date);
    }

    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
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
      ? this.DEFAULT_PROD_HOURLY_WAGE
      : DatabaseService.DEFAULT_SR_HOURLY_WAGE;
  }

  async startDepartmentShift(data: {
    department: string;
    startedBy: string;
    headcount: number;
    teamName?: string;
    notes?: string;
  }): Promise<any> {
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

    let existingResult;
    if (department !== 'warehouse' && teamName) {
      existingResult = await this.pool.query(`
        SELECT id FROM department_shift_sessions
        WHERE date = $1 AND department = $2 AND team_name = $3 AND status = 'active'
        LIMIT 1
      `, [date, department, teamName]);
    } else {
      existingResult = await this.pool.query(`
        SELECT id FROM department_shift_sessions
        WHERE date = $1 AND department = $2 AND status = 'active'
        LIMIT 1
      `, [date, department]);
    }

    if (existingResult.rows.length > 0) {
      throw new Error(`${department} shift is already active${teamName ? ` for ${teamName}` : ''}`);
    }

    const hourlyRate = this.getDepartmentHourlyRate(department);
    const result = await this.pool.query(`
      INSERT INTO department_shift_sessions (
        date, department, team_name, status, start_time,
        start_headcount, hourly_rate, started_by, notes
      ) VALUES ($1, $2, $3, 'active', $4, $5, $6, $7, $8)
      RETURNING *
    `, [
      date,
      department,
      teamName,
      now,
      headcount,
      hourlyRate,
      data.startedBy,
      data.notes || null,
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async endDepartmentShift(sessionId: number, data: {
    endedBy: string;
    endHeadcount?: number;
    overtimeHours?: number;
    notes?: string;
  }): Promise<any> {
    const sessionResult = await this.pool.query(`
      SELECT * FROM department_shift_sessions
      WHERE id = $1
      LIMIT 1
    `, [sessionId]);

    if (sessionResult.rows.length === 0) {
      throw new Error('Department shift session not found');
    }

    const session = this.toCamelCase(sessionResult.rows[0]);
    if (session.status !== 'active') {
      throw new Error('Department shift session is not active');
    }

    const now = getLocalISOString();
    const endHeadcount = data.endHeadcount !== undefined
      ? Math.max(0, Math.floor(data.endHeadcount))
      : session.startHeadcount;
    const overtimeHours = Math.max(0, Number(data.overtimeHours ?? session.overtimeHours ?? 0));
    const elapsedHours = Math.max(0, (new Date(now).getTime() - new Date(session.startTime).getTime()) / (1000 * 60 * 60));
    const effectiveHeadcount = endHeadcount || session.startHeadcount || 0;

    const regularLaborCost = elapsedHours * session.hourlyRate * effectiveHeadcount;
    const overtimeLaborCost = overtimeHours * session.hourlyRate * effectiveHeadcount * (session.overtimeMultiplier || 1.5);
    const totalLaborCost = regularLaborCost + overtimeLaborCost;

    const updateResult = await this.pool.query(`
      UPDATE department_shift_sessions
      SET status = 'completed',
          end_time = $1,
          end_headcount = $2,
          overtime_hours = $3,
          regular_labor_cost = $4,
          overtime_labor_cost = $5,
          total_labor_cost = $6,
          ended_by = $7,
          notes = $8
      WHERE id = $9
      RETURNING *
    `, [
      now,
      endHeadcount,
      overtimeHours,
      Math.round(regularLaborCost * 100) / 100,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.endedBy || 'Manager',
      data.notes || session.notes,
      sessionId,
    ]);

    return this.toCamelCase(updateResult.rows[0]);
  }

  async updateDepartmentShiftOvertime(sessionId: number, data: {
    overtimeHours: number;
    updatedBy: string;
  }): Promise<any> {
    const sessionResult = await this.pool.query('SELECT * FROM department_shift_sessions WHERE id = $1', [sessionId]);

    if (sessionResult.rows.length === 0) {
      throw new Error('Department shift session not found');
    }

    const session = this.toCamelCase(sessionResult.rows[0]);
    const overtimeHours = Math.max(0, Number(data.overtimeHours || 0));
    const effectiveHeadcount = session.endHeadcount || session.startHeadcount || 0;
    const overtimeLaborCost = overtimeHours * session.hourlyRate * effectiveHeadcount * (session.overtimeMultiplier || 1.5);
    const totalLaborCost = (session.regularLaborCost || 0) + overtimeLaborCost;

    const updateResult = await this.pool.query(`
      UPDATE department_shift_sessions
      SET overtime_hours = $1,
          overtime_labor_cost = $2,
          total_labor_cost = $3,
          ended_by = $4
      WHERE id = $5
      RETURNING *
    `, [
      overtimeHours,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.updatedBy || session.endedBy,
      sessionId,
    ]);

    return this.toCamelCase(updateResult.rows[0]);
  }

  async getDepartmentShiftSessions(date?: string): Promise<any[]> {
    const targetDate = date || getLocalISOString().split('T')[0];
    // Auto-close any department sessions or employee shifts that have been "active" for more
    // than 24 hours — these are stale records that were never properly ended and would otherwise
    // produce wildly inflated elapsed-time readings on the executive dashboard.
    await this.pool.query(`
      UPDATE department_shift_sessions
      SET status = 'completed', end_time = NOW(), ended_by = 'System (auto-closed stale)'
      WHERE status = 'active' AND start_time < NOW() - INTERVAL '24 hours'
    `);
    await this.pool.query(`
      UPDATE warehouse_employee_shifts
      SET status = 'completed', end_time = NOW(), ended_by = 'System (auto-closed stale)'
      WHERE status = 'active' AND start_time < NOW() - INTERVAL '24 hours'
    `);
    await this.pool.query(`
      UPDATE department_employee_shifts
      SET status = 'completed', end_time = NOW(), ended_by = 'System (auto-closed stale)'
      WHERE status = 'active' AND start_time < NOW() - INTERVAL '24 hours'
    `);
    const result = await this.pool.query(`
      SELECT * FROM department_shift_sessions
      WHERE date = $1
      ORDER BY department ASC, team_name ASC, start_time ASC
    `, [targetDate]);
    return this.toCamelCase(result.rows);
  }

  async startWarehouseEmployeeShift(data: {
    employeeName: string;
    startedBy: string;
    notes?: string;
  }): Promise<any> {
    const now = getLocalISOString();
    const date = now.split('T')[0];

    if (!data.employeeName?.trim()) {
      throw new Error('employeeName is required');
    }

    const activeDeptResult = await this.pool.query(`
      SELECT id FROM department_shift_sessions
      WHERE date = $1 AND department = 'warehouse' AND status = 'active'
      LIMIT 1
    `, [date]);

    if (activeDeptResult.rows.length === 0) {
      throw new Error('Start Warehouse department shift before starting employee shifts');
    }

    const existingResult = await this.pool.query(`
      SELECT id FROM warehouse_employee_shifts
      WHERE date = $1 AND employee_name = $2 AND status = 'active'
      LIMIT 1
    `, [date, data.employeeName.trim()]);

    if (existingResult.rows.length > 0) {
      throw new Error(`${data.employeeName} already has an active warehouse shift`);
    }

    const result = await this.pool.query(`
      INSERT INTO warehouse_employee_shifts (
        date, employee_name, status, start_time, hourly_rate, started_by, notes
      ) VALUES ($1, $2, 'active', $3, $4, $5, $6)
      RETURNING *
    `, [
      date,
      data.employeeName.trim(),
      now,
      DatabaseService.DEFAULT_SR_HOURLY_WAGE,
      data.startedBy || 'Manager',
      data.notes || null,
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async endWarehouseEmployeeShift(shiftId: number, data: {
    endedBy: string;
    overtimeHours?: number;
    notes?: string;
  }): Promise<any> {
    const shiftResult = await this.pool.query('SELECT * FROM warehouse_employee_shifts WHERE id = $1', [shiftId]);

    if (shiftResult.rows.length === 0) {
      throw new Error('Warehouse employee shift not found');
    }

    const shift = this.toCamelCase(shiftResult.rows[0]);
    if (shift.status !== 'active') {
      throw new Error('Warehouse employee shift is not active');
    }

    const now = getLocalISOString();
    const overtimeHours = Math.max(0, Number(data.overtimeHours ?? shift.overtimeHours ?? 0));
    const elapsedHours = Math.max(0, (new Date(now).getTime() - new Date(shift.startTime).getTime()) / (1000 * 60 * 60));
    const regularLaborCost = elapsedHours * shift.hourlyRate;
    const overtimeLaborCost = overtimeHours * shift.hourlyRate * (shift.overtimeMultiplier || 1.5);
    const totalLaborCost = regularLaborCost + overtimeLaborCost;

    const updateResult = await this.pool.query(`
      UPDATE warehouse_employee_shifts
      SET status = 'completed',
          end_time = $1,
          overtime_hours = $2,
          regular_labor_cost = $3,
          overtime_labor_cost = $4,
          total_labor_cost = $5,
          ended_by = $6,
          notes = $7
      WHERE id = $8
      RETURNING *
    `, [
      now,
      overtimeHours,
      Math.round(regularLaborCost * 100) / 100,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.endedBy || 'Manager',
      data.notes || shift.notes,
      shiftId,
    ]);

    return this.toCamelCase(updateResult.rows[0]);
  }

  async updateWarehouseEmployeeOvertime(shiftId: number, data: {
    overtimeHours: number;
    updatedBy: string;
  }): Promise<any> {
    const shiftResult = await this.pool.query('SELECT * FROM warehouse_employee_shifts WHERE id = $1', [shiftId]);

    if (shiftResult.rows.length === 0) {
      throw new Error('Warehouse employee shift not found');
    }

    const shift = this.toCamelCase(shiftResult.rows[0]);
    const overtimeHours = Math.max(0, Number(data.overtimeHours || 0));
    const overtimeLaborCost = overtimeHours * shift.hourlyRate * (shift.overtimeMultiplier || 1.5);
    const totalLaborCost = (shift.regularLaborCost || 0) + overtimeLaborCost;

    const updateResult = await this.pool.query(`
      UPDATE warehouse_employee_shifts
      SET overtime_hours = $1,
          overtime_labor_cost = $2,
          total_labor_cost = $3,
          ended_by = $4
      WHERE id = $5
      RETURNING *
    `, [
      overtimeHours,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.updatedBy || shift.endedBy,
      shiftId,
    ]);

    return this.toCamelCase(updateResult.rows[0]);
  }

  async getWarehouseEmployeeShifts(date?: string): Promise<any[]> {
    const targetDate = date || getLocalISOString().split('T')[0];
    const result = await this.pool.query(`
      SELECT * FROM warehouse_employee_shifts
      WHERE date = $1
      ORDER BY status ASC, employee_name ASC, start_time ASC
    `, [targetDate]);
    return this.toCamelCase(result.rows);
  }

  async startDepartmentEmployeeShift(data: {
    department: string;
    employeeId: string;
    employeeName: string;
    startedBy: string;
    scanCode?: string;
    notes?: string;
  }): Promise<any> {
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

    const activeDeptResult = await this.pool.query(`
      SELECT id FROM department_shift_sessions
      WHERE date = $1 AND department = $2 AND status = 'active'
      LIMIT 1
    `, [date, department]);

    // Allow kiosk scans even without a manually-started department session
    // (kiosk data is the source of truth for headcount/cost)

    const existingResult = await this.pool.query(`
      SELECT id FROM department_employee_shifts
      WHERE date = $1 AND department = $2 AND employee_id = $3 AND status = 'active'
      LIMIT 1
    `, [date, department, employeeId]);

    if (existingResult.rows.length > 0) {
      throw new Error(`${employeeName} already has an active ${department} shift`);
    }

    const hourlyRate = this.getDepartmentHourlyRate(department);
    const result = await this.pool.query(`
      INSERT INTO department_employee_shifts (
        date, department, employee_id, employee_name, status, start_time,
        hourly_rate, started_by, scan_code, notes
      ) VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8, $9)
      RETURNING *
    `, [
      date,
      department,
      employeeId,
      employeeName,
      now,
      hourlyRate,
      data.startedBy || 'Manager',
      data.scanCode || null,
      data.notes || null,
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async endDepartmentEmployeeShift(shiftId: number, data: {
    endedBy: string;
    overtimeHours?: number;
    notes?: string;
  }): Promise<any> {
    const shiftResult = await this.pool.query('SELECT * FROM department_employee_shifts WHERE id = $1', [shiftId]);

    if (shiftResult.rows.length === 0) {
      throw new Error('Department employee shift not found');
    }

    const shift = this.toCamelCase(shiftResult.rows[0]);
    if (shift.status !== 'active') {
      throw new Error('Department employee shift is not active');
    }

    const now = getLocalISOString();
    const overtimeHours = Math.max(0, Number(data.overtimeHours ?? shift.overtimeHours ?? 0));
    const elapsedHours = Math.max(0, (new Date(now).getTime() - new Date(shift.startTime).getTime()) / (1000 * 60 * 60));
    const regularLaborCost = elapsedHours * shift.hourlyRate;
    const overtimeLaborCost = overtimeHours * shift.hourlyRate * (shift.overtimeMultiplier || 1.5);
    const totalLaborCost = regularLaborCost + overtimeLaborCost;

    const updateResult = await this.pool.query(`
      UPDATE department_employee_shifts
      SET status = 'completed',
          end_time = $1,
          overtime_hours = $2,
          regular_labor_cost = $3,
          overtime_labor_cost = $4,
          total_labor_cost = $5,
          ended_by = $6,
          notes = $7
      WHERE id = $8
      RETURNING *
    `, [
      now,
      overtimeHours,
      Math.round(regularLaborCost * 100) / 100,
      Math.round(overtimeLaborCost * 100) / 100,
      Math.round(totalLaborCost * 100) / 100,
      data.endedBy || 'Manager',
      data.notes || shift.notes,
      shiftId,
    ]);

    return this.toCamelCase(updateResult.rows[0]);
  }

  async getDepartmentEmployeeShifts(date?: string, department?: string): Promise<any[]> {
    const targetDate = date || getLocalISOString().split('T')[0];
    if (department) {
      const normalizedDepartment = this.normalizeDepartmentName(department);
      const result = await this.pool.query(`
        SELECT * FROM department_employee_shifts
        WHERE date = $1 AND department = $2
        ORDER BY status ASC, employee_name ASC, start_time ASC
      `, [targetDate, normalizedDepartment]);
      return this.toCamelCase(result.rows);
    }

    const result = await this.pool.query(`
      SELECT * FROM department_employee_shifts
      WHERE date = $1
      ORDER BY department ASC, status ASC, employee_name ASC, start_time ASC
    `, [targetDate]);
    return this.toCamelCase(result.rows);
  }

  async autoCloseProductionEmployeeShiftsAtCutoff(): Promise<number> {
    const eastern = getEasternClockParts();
    if (eastern.hour < 20) return 0;

    const now = getLocalISOString();
    const result = await this.pool.query(`
      UPDATE department_employee_shifts
      SET status = 'completed',
          end_time = $1,
          ended_by = 'System (8 PM Eastern auto-close)',
          notes = CASE
            WHEN notes IS NULL OR notes = '' THEN 'Automatically closed at 8 PM Eastern.'
            ELSE notes || ' Automatically closed at 8 PM Eastern.'
          END
      WHERE date = $2 AND department = 'production' AND status = 'active'
    `, [now, eastern.date]);

    return result.rowCount || 0;
  }

  async scanDepartmentEmployee(data: {
    department: string;
    employeeId: string;
    employeeName: string;
    scannedBy: string;
    scanCode?: string;
    overtimeHours?: number;
  }): Promise<any> {
    const date = getLocalISOString().split('T')[0];
    const department = this.normalizeDepartmentName(data.department);
    const employeeId = (data.employeeId || '').trim();

    if (!employeeId) {
      throw new Error('employeeId is required');
    }

    const activeResult = await this.pool.query(`
      SELECT * FROM department_employee_shifts
      WHERE date = $1 AND department = $2 AND employee_id = $3 AND status = 'active'
      ORDER BY start_time DESC
      LIMIT 1
    `, [date, department, employeeId]);

    if (activeResult.rows.length === 0) {
      const started = await this.startDepartmentEmployeeShift({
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

    const activeShift = this.toCamelCase(activeResult.rows[0]);
    const ended = await this.endDepartmentEmployeeShift(activeShift.id, {
      endedBy: data.scannedBy || 'Kiosk',
      overtimeHours: data.overtimeHours,
      notes: `Kiosk scan out (${data.scanCode || employeeId})`,
    });

    return {
      action: 'clock-out',
      shift: ended,
    };
  }

  async getKioskEmployees(includeInactive: boolean = false): Promise<any[]> {
    const result = includeInactive
      ? await this.pool.query(`
          SELECT * FROM kiosk_employees
          ORDER BY department ASC, employee_name ASC, employee_id ASC
        `)
      : await this.pool.query(`
          SELECT * FROM kiosk_employees
          WHERE is_active = true
          ORDER BY department ASC, employee_name ASC, employee_id ASC
        `);

    return this.toCamelCase(result.rows);
  }

  async getProductionLineAssignments(date: string): Promise<any[]> {
    const result = await this.pool.query(`
      SELECT date, employee_id, employee_name, department, line_id, assigned_at
      FROM production_line_assignments
      WHERE date = $1
      ORDER BY line_id ASC, employee_name ASC
    `, [date]);
    return this.toCamelCase(result.rows);
  }

  async getProductionLineScanHistory(date: string, lineId?: number): Promise<any[]> {
    const result = await this.pool.query(`
      SELECT date, employee_id, employee_name, department, action, from_line_id, to_line_id, scan_code, scanned_at
      FROM production_line_scan_history
      WHERE date = $1 ${lineId === undefined ? '' : 'AND (from_line_id = $2 OR to_line_id = $2)'}
      ORDER BY scanned_at DESC, id DESC
    `, lineId === undefined ? [date] : [date, lineId]);
    return this.toCamelCase(result.rows);
  }

  async assignProductionEmployeeToLine(data: { date: string; employeeId: string; employeeName: string; department: string; lineId: number; expectedLineId: number | null; scanCode?: string }): Promise<any> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [data.date, `${data.department}:${data.employeeId}`]);
      const existingResult = await client.query(`
        SELECT line_id FROM production_line_assignments
        WHERE date = $1 AND department = $2 AND employee_id = $3 FOR UPDATE
      `, [data.date, data.department, data.employeeId]);
      const existingLineId = existingResult.rows[0]?.line_id ?? null;
      if (existingLineId !== data.expectedLineId) {
        await client.query('ROLLBACK');
        return null;
      }
      const assignedAt = getLocalISOString();
      const result = await client.query(`
        INSERT INTO production_line_assignments (date, employee_id, employee_name, department, line_id, assigned_at)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (date, department, employee_id) DO UPDATE SET
          employee_name = EXCLUDED.employee_name,
          line_id = EXCLUDED.line_id,
          assigned_at = EXCLUDED.assigned_at
        RETURNING date, employee_id, employee_name, department, line_id, assigned_at
      `, [data.date, data.employeeId, data.employeeName, data.department, data.lineId, assignedAt]);
      await client.query(`
        INSERT INTO production_line_scan_history
          (date, employee_id, employee_name, department, action, from_line_id, to_line_id, scan_code, scanned_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `, [data.date, data.employeeId, data.employeeName, data.department, existingLineId == null ? 'assigned' : 'moved', existingLineId, data.lineId, data.scanCode || null, assignedAt]);
      await client.query('COMMIT');
      return this.toCamelCase(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async removeProductionLineAssignment(date: string, employeeId: string, department = 'production', expectedLineId?: number, scanCode?: string): Promise<boolean> {
    const removedAt = getLocalISOString();
    const result = await this.pool.query(`
      WITH removed AS (
        DELETE FROM production_line_assignments
        WHERE date = $1 AND employee_id = $2 AND department = $3 AND ($4::integer IS NULL OR line_id = $4)
        RETURNING employee_name, line_id
      )
        INSERT INTO production_line_scan_history
          (date, employee_id, employee_name, department, action, from_line_id, scan_code, scanned_at)
        SELECT $1, $2, employee_name, $3, $5, line_id, $6, $7 FROM removed
        RETURNING id
    `, [date, employeeId, department, expectedLineId ?? null, expectedLineId === undefined ? 'removed' : 'scanned_out', scanCode || null, removedAt]);
    return (result.rowCount || 0) > 0;
  }

  async createKioskEmployee(data: {
    department: string;
    employeeId: string;
    employeeName: string;
    badgeCode?: string;
    createdBy?: string;
  }): Promise<any> {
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

    const existing = await this.pool.query(
      'SELECT * FROM kiosk_employees WHERE department = $1 AND employee_id = $2 LIMIT 1',
      [department, employeeId],
    );

    if (existing.rows.length > 0) {
      const result = await this.pool.query(`
        UPDATE kiosk_employees
        SET employee_name = $1,
            badge_code = $2,
            is_active = true,
            updated_at = NOW()
        WHERE id = $3
        RETURNING *
      `, [employeeName, badgeCode, existing.rows[0].id]);
      return this.toCamelCase(result.rows[0]);
    }

    const result = await this.pool.query(`
      INSERT INTO kiosk_employees (department, employee_id, employee_name, badge_code, is_active, created_by)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `, [department, employeeId, employeeName, badgeCode, true, data.createdBy || 'Manager']);

    return this.toCamelCase(result.rows[0]);
  }

  async updateKioskEmployee(id: number, data: {
    department: string;
    employeeId: string;
    employeeName: string;
    badgeCode?: string;
  }): Promise<any> {
    const existing = await this.pool.query('SELECT id FROM kiosk_employees WHERE id = $1 LIMIT 1', [id]);
    if (existing.rows.length === 0) {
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

    const conflict = await this.pool.query(
      'SELECT id FROM kiosk_employees WHERE department = $1 AND employee_id = $2 AND id != $3 LIMIT 1',
      [department, employeeId, id],
    );

    if (conflict.rows.length > 0) {
      throw new Error('Another employee already uses this ID in that department');
    }

    const result = await this.pool.query(`
      UPDATE kiosk_employees
      SET department = $1,
          employee_id = $2,
          employee_name = $3,
          badge_code = $4,
          updated_at = NOW()
      WHERE id = $5
      RETURNING *
    `, [department, employeeId, employeeName, badgeCode, id]);

    return this.toCamelCase(result.rows[0]);
  }

  async deactivateKioskEmployee(id: number): Promise<any> {
    const result = await this.pool.query(`
      UPDATE kiosk_employees
      SET is_active = false,
          updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `, [id]);

    if (result.rows.length === 0) {
      throw new Error('Employee not found');
    }

    return this.toCamelCase(result.rows[0]);
  }

  async getDepartmentLaborLive(date?: string): Promise<any> {
    const targetDate = date || getLocalISOString().split('T')[0];
    const departments = ['production', 'warehouse', 'qc', 'maintenance', 'food-safety', 'housekeeping'];
    const now = new Date();

    const activeShiftResult = await this.pool.query(`
      SELECT start_time
      FROM shift_sessions
      WHERE date = $1 AND status = 'active'
      ORDER BY start_time DESC
      LIMIT 1
    `, [targetDate]);
    const activeShiftStartMs = activeShiftResult.rows.length > 0
      ? new Date(activeShiftResult.rows[0].start_time).getTime()
      : null;
    const isWithinActiveShiftWindow = (startTime?: string | Date | null) => {
      if (activeShiftStartMs === null) return true;
      if (!startTime) return false;
      const ms = new Date(startTime).getTime();
      return Number.isFinite(ms) && ms >= activeShiftStartMs;
    };

    const sessionsResult = await this.pool.query(`
      SELECT * FROM department_shift_sessions
      WHERE date = $1
    `, [targetDate]);
    const employeeResult = await this.pool.query(`
      SELECT * FROM warehouse_employee_shifts
      WHERE date = $1
    `, [targetDate]);
    const kioskEmployeeResult = await this.pool.query(`
      SELECT * FROM department_employee_shifts
      WHERE date = $1
    `, [targetDate]);

    const departmentSessions = this.toCamelCase(sessionsResult.rows);
    const warehouseEmployeeShifts = this.toCamelCase(employeeResult.rows);
    const kioskEmployeeShifts = this.toCamelCase(kioskEmployeeResult.rows);

    const activeDepartmentStarts = departmentSessions
      .filter((s: any) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime))
      .map((s: any) => new Date(s.startTime).getTime())
      .filter((ms: number) => Number.isFinite(ms));
    const activeWarehouseEmployeeStarts = warehouseEmployeeShifts
      .filter((s: any) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime))
      .map((s: any) => new Date(s.startTime).getTime())
      .filter((ms: number) => Number.isFinite(ms));
    const activeKioskStarts = kioskEmployeeShifts
      .filter((s: any) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime))
      .map((s: any) => new Date(s.startTime).getTime())
      .filter((ms: number) => Number.isFinite(ms));
    const allActiveStarts = [...activeDepartmentStarts, ...activeWarehouseEmployeeStarts, ...activeKioskStarts];
    const trackerStartMs = allActiveStarts.length > 0 ? Math.min(...allActiveStarts) : null;
    const trackerStartTime = trackerStartMs !== null ? new Date(trackerStartMs).toISOString() : null;
    const trackerElapsedMinutes = trackerStartMs !== null
      ? Math.max(0, Math.floor((now.getTime() - trackerStartMs) / (1000 * 60)))
      : 0;

    const departmentSummaries = departments.map((department) => {
      const deptSessions = departmentSessions.filter((s: any) => s.department === department);
      const activeSessions = deptSessions.filter((s: any) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime));
      const completedSessions = deptSessions.filter((s: any) => s.status === 'completed');

      const kioskDeptShifts = kioskEmployeeShifts.filter((s: any) => s.department === department);
      const activeKioskShifts = kioskDeptShifts.filter((s: any) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime));
      const completedKioskShifts = kioskDeptShifts.filter((s: any) => s.status === 'completed');

      let runningCost = 0;
      let completedCost = completedSessions.reduce((sum: number, s: any) => sum + (s.totalLaborCost || 0), 0);
      completedCost += completedKioskShifts.reduce((sum: number, s: any) => sum + (s.totalLaborCost || 0), 0);
      let activeHeadcount = 0;
      let currentHourlyLaborCost = 0;

      if (department === 'warehouse') {
        const activeEmployees = warehouseEmployeeShifts.filter((s: any) => s.status === 'active' && isWithinActiveShiftWindow(s.startTime));
        const completedEmployees = warehouseEmployeeShifts.filter((s: any) => s.status === 'completed');

        const allActiveWarehouse = [
          ...activeEmployees.map((s: any) => ({ startTime: s.startTime, hourlyRate: s.hourlyRate || DatabaseService.DEFAULT_SR_HOURLY_WAGE })),
          ...activeKioskShifts.map((s: any) => ({ startTime: s.startTime, hourlyRate: s.hourlyRate || DatabaseService.DEFAULT_SR_HOURLY_WAGE })),
        ];

        activeHeadcount = allActiveWarehouse.length;
        completedCost += completedEmployees.reduce((sum: number, s: any) => sum + (s.totalLaborCost || 0), 0);
        currentHourlyLaborCost = allActiveWarehouse.reduce((sum: number, s: any) => sum + s.hourlyRate, 0);
        runningCost = allActiveWarehouse.reduce((sum: number, s: any) => {
          const elapsedHours = Math.max(0, (now.getTime() - new Date(s.startTime).getTime()) / (1000 * 60 * 60));
          return sum + (elapsedHours * s.hourlyRate);
        }, 0);
      } else {
        if (activeKioskShifts.length > 0) {
          activeHeadcount = activeKioskShifts.length;
          currentHourlyLaborCost = activeKioskShifts.reduce((sum: number, s: any) => {
            return sum + (s.hourlyRate || this.getDepartmentHourlyRate(department));
          }, 0);
          runningCost = activeKioskShifts.reduce((sum: number, s: any) => {
            const elapsedHours = Math.max(0, (now.getTime() - new Date(s.startTime).getTime()) / (1000 * 60 * 60));
            return sum + (elapsedHours * (s.hourlyRate || this.getDepartmentHourlyRate(department)));
          }, 0);
        } else {
          activeHeadcount = activeSessions.reduce((sum: number, s: any) => sum + (s.startHeadcount || 0), 0);
          currentHourlyLaborCost = activeSessions.reduce((sum: number, session: any) => {
            return sum + ((session.hourlyRate || this.getDepartmentHourlyRate(department)) * (session.startHeadcount || 0));
          }, 0);
          runningCost = activeSessions.reduce((sum: number, session: any) => {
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

  async updateCheckinCompletion(checkinId: number, actualPallets: number): Promise<void> {
    const sanitizedActualPallets = this.sanitizePalletCount(actualPallets, 'actualPallets', DatabaseService.MAX_REASONABLE_TRUCK_PALLETS);
    const checkinResult = await this.pool.query('SELECT * FROM dock_checkins WHERE id = $1', [checkinId]);
    if (checkinResult.rows.length === 0) {
      throw new Error(`Checkin ${checkinId} not found`);
    }

    const checkin = this.toCamelCase(checkinResult.rows[0]);
    const now = getLocalISOString();
    const loadStartTime = checkin.loadStartTime || checkin.statusStartTime;
    const totalMinutes = Math.round((new Date(now).getTime() - new Date(loadStartTime).getTime()) / 1000 / 60);

    await this.pool.query(`
      UPDATE dock_checkins
      SET actual_pallets = $1, load_end_time = $2, total_minutes = $3, updated_at = $4
      WHERE id = $5
    `, [sanitizedActualPallets, now, totalMinutes, now, checkinId]);
  }

  async getCheckinById(checkinId: number): Promise<any | null> {
    const result = await this.pool.query('SELECT * FROM dock_checkins WHERE id = $1', [checkinId]);
    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  async saveProductionOrderVerification(payload: any): Promise<any> {
    const submittedAt = payload.submittedAt || getLocalISOString();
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

    const result = await this.pool.query(`
      INSERT INTO production_order_verifications (
        order_id, line, is_order_complete, quantities_correct, tags_verified,
        famous_transactions_verified, documentation_reviewed_signed_uploaded_and_emailed,
        lead_name, qc_name, manager_name, notes, submitted_by, submitted_at,
        is_passed, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (order_id) DO UPDATE SET
        line = EXCLUDED.line,
        is_order_complete = EXCLUDED.is_order_complete,
        quantities_correct = EXCLUDED.quantities_correct,
        tags_verified = EXCLUDED.tags_verified,
        famous_transactions_verified = EXCLUDED.famous_transactions_verified,
        documentation_reviewed_signed_uploaded_and_emailed = EXCLUDED.documentation_reviewed_signed_uploaded_and_emailed,
        lead_name = EXCLUDED.lead_name,
        qc_name = EXCLUDED.qc_name,
        manager_name = EXCLUDED.manager_name,
        notes = EXCLUDED.notes,
        submitted_by = EXCLUDED.submitted_by,
        submitted_at = EXCLUDED.submitted_at,
        is_passed = EXCLUDED.is_passed,
        updated_at = EXCLUDED.updated_at
      RETURNING *
    `, [
      payload.orderId,
      payload.line ?? null,
      Boolean(payload.isOrderComplete),
      Boolean(payload.quantitiesCorrect),
      Boolean(payload.tagsVerified),
      Boolean(payload.famousTransactionsVerified),
      Boolean(payload.documentationReviewedSignedUploadedAndEmailed),
      payload.leadName || null,
      payload.qcName || null,
      payload.managerName || null,
      payload.notes || null,
      payload.submittedBy || 'System',
      submittedAt,
      isPassed,
      getLocalISOString(),
      getLocalISOString(),
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async getProductionOrderVerification(orderId: string): Promise<any | null> {
    const result = await this.pool.query('SELECT * FROM production_order_verifications WHERE order_id = $1', [orderId]);
    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  async saveOutboundCheckinVerification(payload: any): Promise<any> {
    const submittedAt = payload.submittedAt || getLocalISOString();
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

    const result = await this.pool.query(`
      INSERT INTO outbound_checkin_verifications (
        checkin_id, door_id, is_order_complete, quantities_correct, tags_verified,
        famous_transactions_verified, documentation_reviewed_signed_uploaded_and_emailed,
        lead_name, qc_name, manager_name, notes, submitted_by, submitted_at,
        is_passed, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (checkin_id) DO UPDATE SET
        door_id = EXCLUDED.door_id,
        is_order_complete = EXCLUDED.is_order_complete,
        quantities_correct = EXCLUDED.quantities_correct,
        tags_verified = EXCLUDED.tags_verified,
        famous_transactions_verified = EXCLUDED.famous_transactions_verified,
        documentation_reviewed_signed_uploaded_and_emailed = EXCLUDED.documentation_reviewed_signed_uploaded_and_emailed,
        lead_name = EXCLUDED.lead_name,
        qc_name = EXCLUDED.qc_name,
        manager_name = EXCLUDED.manager_name,
        notes = EXCLUDED.notes,
        submitted_by = EXCLUDED.submitted_by,
        submitted_at = EXCLUDED.submitted_at,
        is_passed = EXCLUDED.is_passed,
        updated_at = EXCLUDED.updated_at
      RETURNING *
    `, [
      payload.checkinId,
      payload.doorId ?? null,
      Boolean(payload.isOrderComplete),
      Boolean(payload.quantitiesCorrect),
      Boolean(payload.tagsVerified),
      Boolean(payload.famousTransactionsVerified),
      Boolean(payload.documentationReviewedSignedUploadedAndEmailed),
      payload.leadName || null,
      payload.qcName || null,
      payload.managerName || null,
      payload.notes || null,
      payload.submittedBy || 'System',
      submittedAt,
      isPassed,
      getLocalISOString(),
      getLocalISOString(),
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async getOutboundCheckinVerification(checkinId: number): Promise<any | null> {
    const result = await this.pool.query('SELECT * FROM outbound_checkin_verifications WHERE checkin_id = $1', [checkinId]);
    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  async saveOutboundDockCheckerForm(payload: any): Promise<any> {
    const now = getLocalISOString();
    const submittedAt = payload.submittedAt || now;

    const result = await this.pool.query(`
      INSERT INTO outbound_dock_checker_forms (
        reference_number, company, door_id, checkin_id, pallets_offloaded,
        checker_name, forklift_operator_name,
        sales_order_po_matches_pick_ticket, qty_on_pick_tickets_match, pallet_tags_match_pick_ticket,
        baby_tags_and_labels_removed, loading_sheet_pallet_qty_matches_pick_ticket,
        ship_to_address_verified_with_clerk, pallets_loaded, paperwork_verified_by_clerk_or_manager,
        temp_recorder_required, pallets_on_chep, pictures_taken_each_pallet,
        image_paths_json, notes, submitted_by, submitted_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
      RETURNING *
    `, [
      String(payload.referenceNumber || '').trim(),
      String(payload.company || '').trim() || null,
      Number.isFinite(Number(payload.doorId)) ? Number(payload.doorId) : null,
      Number.isFinite(Number(payload.checkinId)) ? Number(payload.checkinId) : null,
      Math.max(0, Math.round(Number(payload.palletsOffloaded || 0))),
      String(payload.checkerName || '').trim(),
      String(payload.forkliftOperatorName || '').trim(),
      Boolean(payload.salesOrderPoMatchesPickTicket),
      Boolean(payload.qtyOnPickTicketsMatch),
      Boolean(payload.palletTagsMatchPickTicket),
      Boolean(payload.babyTagsAndLabelsRemoved),
      Boolean(payload.loadingSheetPalletQtyMatchesPickTicket),
      Boolean(payload.shipToAddressVerifiedWithClerk),
      Math.max(0, Math.round(Number(payload.palletsLoaded || 0))),
      Boolean(payload.paperworkVerifiedByClerkOrManager),
      Boolean(payload.tempRecorderRequired),
      Boolean(payload.palletsOnChep),
      Boolean(payload.picturesTakenEachPallet),
      JSON.stringify(Array.isArray(payload.imagePaths) ? payload.imagePaths : []),
      String(payload.notes || '').trim() || null,
      String(payload.submittedBy || 'System').trim(),
      submittedAt,
      now,
      now,
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async saveInboundDockCheckerForm(payload: any): Promise<any> {
    const now = getLocalISOString();
    const submittedAt = payload.submittedAt || now;

    const result = await this.pool.query(`
      INSERT INTO inbound_dock_checker_forms (
        reference_number, company, door_id, checkin_id, pallets_offloaded,
        applied_all_famous_labels, manifest_matched_pallets, qc_issues, qc_issue_notes,
        damages, damage_notes, temp_recorder_removed, trailer_temperature_checked,
        paperwork_submitted_to_shipping_receiving, image_paths_json, notes,
        submitted_by, submitted_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
      RETURNING *
    `, [
      String(payload.referenceNumber || '').trim(),
      String(payload.company || '').trim() || null,
      Number.isFinite(Number(payload.doorId)) ? Number(payload.doorId) : null,
      Number.isFinite(Number(payload.checkinId)) ? Number(payload.checkinId) : null,
      Math.max(0, Math.round(Number(payload.palletsOffloaded || 0))),
      Boolean(payload.appliedAllFamousLabels),
      Boolean(payload.manifestMatchedPallets),
      Boolean(payload.qcIssues),
      String(payload.qcIssueNotes || '').trim() || null,
      Boolean(payload.damages),
      String(payload.damageNotes || '').trim() || null,
      Boolean(payload.tempRecorderRemoved),
      Boolean(payload.trailerTemperatureChecked),
      Boolean(payload.paperworkSubmittedToShippingReceiving),
      JSON.stringify(Array.isArray(payload.imagePaths) ? payload.imagePaths : []),
      String(payload.notes || '').trim() || null,
      String(payload.submittedBy || 'System').trim(),
      submittedAt,
      now,
      now,
    ]);

    return this.toCamelCase(result.rows[0]);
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
    const searchText = String(filters?.search || '').trim();
    const searchLike = `%${searchText}%`;
    const historyRows: any[] = [];

    if (includeOutbound) {
      let query = 'SELECT * FROM outbound_dock_checker_forms WHERE 1=1';
      const params: any[] = [];

      if (filters?.startDate) {
        params.push(filters.startDate);
        query += ` AND submitted_at >= $${params.length}`;
      }
      if (filters?.endDate) {
        params.push(filters.endDate);
        query += ` AND submitted_at <= $${params.length}`;
      }
      if (searchText) {
        params.push(searchLike);
        query += ` AND (
          reference_number ILIKE $${params.length}
          OR COALESCE(company, '') ILIKE $${params.length}
          OR COALESCE(checker_name, '') ILIKE $${params.length}
          OR COALESCE(forklift_operator_name, '') ILIKE $${params.length}
          OR COALESCE(notes, '') ILIKE $${params.length}
          OR COALESCE(submitted_by, '') ILIKE $${params.length}
        )`;
      }

      const result = await this.pool.query(`${query} ORDER BY submitted_at DESC`, params);
      const rows = this.toCamelCase(result.rows).map((row: any) => ({ ...row, formType: 'outbound' }));
      historyRows.push(...rows);
    }

    if (includeInbound) {
      let query = 'SELECT * FROM inbound_dock_checker_forms WHERE 1=1';
      const params: any[] = [];

      if (filters?.startDate) {
        params.push(filters.startDate);
        query += ` AND submitted_at >= $${params.length}`;
      }
      if (filters?.endDate) {
        params.push(filters.endDate);
        query += ` AND submitted_at <= $${params.length}`;
      }
      if (searchText) {
        params.push(searchLike);
        query += ` AND (
          reference_number ILIKE $${params.length}
          OR COALESCE(company, '') ILIKE $${params.length}
          OR COALESCE(qc_issue_notes, '') ILIKE $${params.length}
          OR COALESCE(damage_notes, '') ILIKE $${params.length}
          OR COALESCE(notes, '') ILIKE $${params.length}
          OR COALESCE(submitted_by, '') ILIKE $${params.length}
        )`;
      }

      const result = await this.pool.query(`${query} ORDER BY submitted_at DESC`, params);
      const rows = this.toCamelCase(result.rows).map((row: any) => ({ ...row, formType: 'inbound' }));
      historyRows.push(...rows);
    }

    return historyRows.sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')));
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

    if (!normalizedRows.length) throw new Error('No valid report rows were provided.');

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = getLocalISOString();
      const reportResult = await client.query(`
        INSERT INTO inventory_audit_reports (
          site, report_name, report_date, uploaded_by, row_count, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING *
      `, [site, reportName, reportDate, uploadedBy, normalizedRows.length, now, now]);

      const report = reportResult.rows[0];
      const reportId = Number(report.id || 0);

      for (const row of normalizedRows) {
        await client.query(`
          INSERT INTO inventory_audit_report_rows (
            report_id, location_code, pallet_tag, sku, lot, quantity, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [reportId, row.locationCode, row.palletTag, row.sku, row.lot, row.quantity, now]);
      }

      await client.query('COMMIT');
      return this.toCamelCase(report);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getFoodSafetyTinCatCycles(): Promise<any[]> {
    const result = await this.pool.query(`
      SELECT c.*, COUNT(s.id)::INTEGER AS scanned_count
      FROM food_safety_tin_cat_cycles c
      LEFT JOIN food_safety_tin_cat_scans s ON s.cycle_id = c.id
      GROUP BY c.id
      ORDER BY c.started_at DESC, c.id DESC
    `);
    return this.toCamelCase(result.rows);
  }

  async getFoodSafetyTinCatCycle(cycleId: number): Promise<any | null> {
    const cycleResult = await this.pool.query(`
      SELECT c.*, COUNT(s.id)::INTEGER AS scanned_count
      FROM food_safety_tin_cat_cycles c
      LEFT JOIN food_safety_tin_cat_scans s ON s.cycle_id = c.id
      WHERE c.id = $1
      GROUP BY c.id
    `, [cycleId]);
    if (!cycleResult.rows.length) return null;
    return { ...this.toCamelCase(cycleResult.rows[0]), scans: await this.getFoodSafetyTinCatScans({ cycleId }) };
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
    if (filters.startDate) { params.push(filters.startDate); conditions.push(`s.scanned_at >= $${params.length}::date`); }
    if (filters.endDate) { params.push(filters.endDate); conditions.push(`s.scanned_at < ($${params.length}::date + INTERVAL '1 day')`); }
    if (filters.cycleId !== undefined) { params.push(filters.cycleId); conditions.push(`s.cycle_id = $${params.length}`); }
    if (filters.scanId !== undefined) { params.push(filters.scanId); conditions.push(`s.id = $${params.length}`); }
    const search = String(filters.search || '').trim().toLowerCase();
    if (search) {
      params.push(search);
      conditions.push(`(strpos(lower(s.asset_code || ' ' || s.scanned_by || ' ' || c.started_by || ' ' || c.status || ' ' || c.id), $${params.length}) > 0
        OR EXISTS (SELECT 1 FROM food_safety_tin_cat_scan_edits e WHERE e.scan_id = s.id
          AND strpos(lower(e.original_asset_code || ' ' || e.new_asset_code || ' ' || e.reason || ' ' || e.edited_by), $${params.length}) > 0))`);
    }
    const result = await this.pool.query(`
      SELECT s.*, c.status AS cycle_status, c.target_count AS cycle_target_count,
        c.started_by AS cycle_started_by, c.started_at AS cycle_started_at, c.due_at AS cycle_due_at, c.completed_at AS cycle_completed_at,
        COALESCE((SELECT json_agg(e ORDER BY e.id) FROM food_safety_tin_cat_scan_edits e WHERE e.scan_id = s.id), '[]'::json) AS edits
      FROM food_safety_tin_cat_scans s JOIN food_safety_tin_cat_cycles c ON c.id = s.cycle_id
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY s.scanned_at DESC, s.id DESC
    `, params);
    return this.toCamelCase(result.rows);
  }

  async updateFoodSafetyTinCatScan(scanId: number, assetCodeValue: string, reasonValue: string, editedBy: string): Promise<any> {
    const assetCode = normalizeTinCatCode(assetCodeValue);
    const reason = String(reasonValue || '').trim();
    const userName = String(editedBy || '').trim();
    if (!Number.isInteger(scanId) || scanId <= 0) throw new Error('Valid scan ID is required.');
    if (!assetCode || assetCode.length > 120) throw new Error('A valid tin-cat barcode is required.');
    if (!reason) throw new Error('A correction reason is required.');
    if (!userName) throw new Error('Signed-in user is required to correct a scan.');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query('SELECT cycle_id FROM food_safety_tin_cat_scans WHERE id = $1', [scanId]);
      if (!owner.rows.length) throw new Error('Tin-cat scan not found.');
      await client.query('SELECT id FROM food_safety_tin_cat_cycles WHERE id = $1 FOR UPDATE', [owner.rows[0].cycle_id]);
      const result = await client.query('SELECT * FROM food_safety_tin_cat_scans WHERE id = $1 FOR UPDATE', [scanId]);
      if (!result.rows.length) throw new Error('Tin-cat scan not found.');
      await client.query('UPDATE food_safety_tin_cat_scans SET asset_code = $1 WHERE id = $2', [assetCode, scanId]);
      await client.query(`INSERT INTO food_safety_tin_cat_scan_edits (scan_id, original_asset_code, new_asset_code, reason, edited_by, edited_at)
        VALUES ($1, $2, $3, $4, $5, $6)`, [scanId, result.rows[0].asset_code, assetCode, reason, userName, getLocalISOString(new Date())]);
      await client.query('COMMIT');
    } catch (error: any) {
      await client.query('ROLLBACK');
      if (error?.code === '23505') throw new Error('This barcode is already scanned in this cycle.');
      throw error;
    } finally {
      client.release();
    }
    return (await this.getFoodSafetyTinCatScans({ scanId }))[0];
  }

  async deleteFoodSafetyTinCatScan(scanId: number): Promise<{ scanId: number; cycleId: number; scannedCount: number }> {
    if (!Number.isInteger(scanId) || scanId <= 0) throw new Error('Valid scan ID is required.');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query('SELECT cycle_id FROM food_safety_tin_cat_scans WHERE id = $1', [scanId]);
      if (!owner.rows.length) throw new Error('Tin-cat scan not found.');
      const cycleId = Number(owner.rows[0].cycle_id);
      await client.query('SELECT id FROM food_safety_tin_cat_cycles WHERE id = $1 FOR UPDATE', [cycleId]);
      const deleted = await client.query('DELETE FROM food_safety_tin_cat_scans WHERE id = $1 RETURNING id', [scanId]);
      if (!deleted.rows.length) throw new Error('Tin-cat scan not found.');
      const count = await client.query('SELECT COUNT(*)::INTEGER AS scanned_count FROM food_safety_tin_cat_scans WHERE cycle_id = $1', [cycleId]);
      await client.query('COMMIT');
      return { scanId, cycleId, scannedCount: Number(count.rows[0].scanned_count) };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async createFoodSafetyTinCatCycle(startedBy: string): Promise<any> {
    const userName = String(startedBy || '').trim();
    if (!userName) throw new Error('Signed-in user is required to start a cycle.');
    const nowDate = new Date();
    const now = getLocalISOString(nowDate);
    const existingResult = await this.pool.query(`
      SELECT c.*, COUNT(s.id)::INTEGER AS scanned_count
      FROM food_safety_tin_cat_cycles c
      LEFT JOIN food_safety_tin_cat_scans s ON s.cycle_id = c.id
      WHERE c.status = 'open'
      GROUP BY c.id
      ORDER BY c.id DESC LIMIT 1
    `);
    const existing = existingResult.rows.length ? this.toCamelCase(existingResult.rows[0]) : null;
    if (existing && new Date(existing.dueAt).getTime() > nowDate.getTime() && Number(existing.scannedCount) < Number(existing.targetCount)) {
      throw new Error('The current Food Safety cycle is still open. Complete it or wait until it is due before starting another.');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (existing) {
        await client.query(`UPDATE food_safety_tin_cat_cycles SET status = 'overdue', updated_at = $1 WHERE id = $2 AND status = 'open'`, [now, existing.id]);
      }
      const dueAt = getLocalISOString(new Date(nowDate.getTime() + FOOD_SAFETY_CYCLE_DAYS * 24 * 60 * 60 * 1000));
      const result = await client.query(`
        INSERT INTO food_safety_tin_cat_cycles (status, target_count, started_by, started_at, due_at, created_at, updated_at)
        VALUES ('open', $1, $2, $3, $4, $3, $3) RETURNING id
      `, [FOOD_SAFETY_TIN_CAT_TARGET, userName, now, dueAt]);
      await client.query('COMMIT');
      return this.getFoodSafetyTinCatCycle(Number(result.rows[0].id));
    } catch (error) {
      await client.query('ROLLBACK');
      if ((error as any)?.code === '23505') {
        throw new Error('Another user started the next Food Safety cycle. Refresh the page.');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async addFoodSafetyTinCatScan(cycleId: number, assetCodeValue: string, scannedBy: string): Promise<any> {
    const normalizedCycleId = Number(cycleId);
    const assetCode = normalizeTinCatCode(assetCodeValue);
    const userName = String(scannedBy || '').trim();
    if (!Number.isInteger(normalizedCycleId) || normalizedCycleId <= 0) throw new Error('Valid cycle is required.');
    if (!assetCode || assetCode.length > 120) throw new Error('A valid tin-cat barcode is required.');
    if (!userName) throw new Error('Signed-in user is required to record a scan.');

    const nowDate = new Date();
    const now = getLocalISOString(nowDate);
    const client = await this.pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      const cycleResult = await client.query('SELECT * FROM food_safety_tin_cat_cycles WHERE id = $1 FOR UPDATE', [normalizedCycleId]);
      if (!cycleResult.rows.length) throw new Error('Food Safety cycle not found.');
      const cycle = this.toCamelCase(cycleResult.rows[0]);
      const existing = await client.query(`SELECT * FROM food_safety_tin_cat_scans WHERE cycle_id = $1 AND asset_code = $2`, [normalizedCycleId, assetCode]);
      if (existing.rows.length) {
        await client.query('COMMIT');
        committed = true;
        return { duplicate: true, scan: this.toCamelCase(existing.rows[0]), cycle: await this.getFoodSafetyTinCatCycle(normalizedCycleId) };
      }
      if (cycle.status !== 'open') throw new Error('This Food Safety cycle is not open.');
      if (new Date(cycle.dueAt).getTime() <= nowDate.getTime()) {
        await client.query(`UPDATE food_safety_tin_cat_cycles SET status = 'overdue', updated_at = $1 WHERE id = $2`, [now, normalizedCycleId]);
        await client.query('COMMIT');
        committed = true;
        throw new Error('This Food Safety cycle is overdue. Start a new cycle to continue scanning.');
      }

      const countResult = await client.query('SELECT COUNT(*)::INTEGER AS scanned_count FROM food_safety_tin_cat_scans WHERE cycle_id = $1', [normalizedCycleId]);
      if (Number(countResult.rows[0]?.scanned_count || 0) >= Number(cycle.targetCount)) {
        await client.query(`UPDATE food_safety_tin_cat_cycles SET status = 'completed', completed_at = $1, updated_at = $1 WHERE id = $2`, [now, normalizedCycleId]);
        await client.query('COMMIT');
        committed = true;
        throw new Error('This Food Safety cycle is already complete.');
      }

      const scanResult = await client.query(`
        INSERT INTO food_safety_tin_cat_scans (cycle_id, asset_code, scanned_by, scanned_at)
        VALUES ($1, $2, $3, $4) RETURNING *
      `, [normalizedCycleId, assetCode, userName, now]);
      const updatedCountResult = await client.query('SELECT COUNT(*)::INTEGER AS scanned_count FROM food_safety_tin_cat_scans WHERE cycle_id = $1', [normalizedCycleId]);
      if (Number(updatedCountResult.rows[0]?.scanned_count || 0) >= Number(cycle.targetCount)) {
        await client.query(`UPDATE food_safety_tin_cat_cycles SET status = 'completed', completed_at = $1, updated_at = $1 WHERE id = $2`, [now, normalizedCycleId]);
      }
      await client.query('COMMIT');
      committed = true;
      return { duplicate: false, scan: this.toCamelCase(scanResult.rows[0]), cycle: await this.getFoodSafetyTinCatCycle(normalizedCycleId) };
    } catch (error: any) {
      if (!committed) await client.query('ROLLBACK');
      if (error?.code === '23505') {
        const duplicate = await this.pool.query('SELECT * FROM food_safety_tin_cat_scans WHERE cycle_id = $1 AND asset_code = $2', [normalizedCycleId, assetCode]);
        if (duplicate.rows.length) return { duplicate: true, scan: this.toCamelCase(duplicate.rows[0]), cycle: await this.getFoodSafetyTinCatCycle(normalizedCycleId) };
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async getInventoryAuditReports(filters?: { site?: string }): Promise<any[]> {
    let query = 'SELECT * FROM inventory_audit_reports WHERE 1=1';
    const params: any[] = [];

    if (filters?.site) {
      params.push(String(filters.site).trim());
      query += ` AND site = $${params.length}`;
    }

    query += ' ORDER BY report_date DESC, id DESC';
    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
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

    const reportResult = await this.pool.query('SELECT id FROM inventory_audit_reports WHERE id = $1 LIMIT 1', [reportId]);
    if (!reportResult.rows.length) throw new Error('Baseline report not found.');

    const now = getLocalISOString();
    const result = await this.pool.query(`
      INSERT INTO inventory_audit_sessions (
        site, report_id, session_name, status, started_by, started_at, completed_at, created_at, updated_at
      ) VALUES ($1, $2, $3, 'open', $4, $5, NULL, $6, $7)
      RETURNING *
    `, [site, reportId, sessionName, startedBy, now, now, now]);

    return this.toCamelCase(result.rows[0]);
  }

  async getInventoryAuditSessions(filters?: { site?: string }): Promise<any[]> {
    let query = `
      SELECT s.*, r.report_name, r.report_date, r.row_count
      FROM inventory_audit_sessions s
      JOIN inventory_audit_reports r ON r.id = s.report_id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (filters?.site) {
      params.push(String(filters.site).trim());
      query += ` AND s.site = $${params.length}`;
    }

    query += ' ORDER BY s.started_at DESC, s.id DESC';
    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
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

    const sessionResult = await this.pool.query('SELECT id FROM inventory_audit_sessions WHERE id = $1 LIMIT 1', [normalizedSessionId]);
    if (!sessionResult.rows.length) throw new Error('Audit session not found.');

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
    const result = await this.pool.query(`
      INSERT INTO inventory_audit_scans (
        session_id, location_code, pallet_tag, sku, lot, quantity, scanned_by, source, scanned_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
    `, [normalizedSessionId, locationCode, palletTag, sku, lot, quantity, scannedBy, source, now, now]);

    return this.toCamelCase(result.rows[0]);
  }

  async getInventoryAuditSession(sessionId: number): Promise<any | null> {
    const normalizedSessionId = Number(sessionId || 0);
    if (!Number.isFinite(normalizedSessionId) || normalizedSessionId <= 0) {
      throw new Error('Valid session ID is required.');
    }

    const sessionResult = await this.pool.query(`
      SELECT s.*, r.report_name, r.report_date, r.row_count, r.uploaded_by
      FROM inventory_audit_sessions s
      JOIN inventory_audit_reports r ON r.id = s.report_id
      WHERE s.id = $1
    `, [normalizedSessionId]);

    if (!sessionResult.rows.length) return null;

    const scansResult = await this.pool.query(`
      SELECT * FROM inventory_audit_scans
      WHERE session_id = $1
      ORDER BY scanned_at DESC, id DESC
    `, [normalizedSessionId]);

    const reportLocationsResult = await this.pool.query(`
      SELECT DISTINCT location_code
      FROM inventory_audit_report_rows
      WHERE report_id = $1
      ORDER BY location_code ASC
    `, [Number((this.toCamelCase(sessionResult.rows[0]) as any).reportId || 0)]);

    return {
      ...this.toCamelCase(sessionResult.rows[0]),
      scans: this.toCamelCase(scansResult.rows),
      reportLocations: reportLocationsResult.rows.map((row: any) => String(row.location_code || '').trim()).filter(Boolean),
    };
  }

  async getInventoryAuditReconciliation(sessionId: number): Promise<any> {
    const normalizedSessionId = Number(sessionId || 0);
    if (!Number.isFinite(normalizedSessionId) || normalizedSessionId <= 0) {
      throw new Error('Valid session ID is required.');
    }

    const sessionResult = await this.pool.query('SELECT * FROM inventory_audit_sessions WHERE id = $1 LIMIT 1', [normalizedSessionId]);
    if (!sessionResult.rows.length) throw new Error('Audit session not found.');

    const session = this.toCamelCase(sessionResult.rows[0]);
    const reportRows = this.toCamelCase((await this.pool.query(
      'SELECT * FROM inventory_audit_report_rows WHERE report_id = $1 ORDER BY id ASC',
      [session.reportId]
    )).rows);
    const scanRows = this.toCamelCase((await this.pool.query(
      'SELECT * FROM inventory_audit_scans WHERE session_id = $1 ORDER BY id ASC',
      [normalizedSessionId]
    )).rows);

    const expectedMap = new Map<string, any>();
    const actualMap = new Map<string, any>();

    reportRows.forEach((row: any) => {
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

    scanRows.forEach((row: any) => {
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

    const totalExpectedQty = reportRows.reduce((sum: number, row: any) => sum + Number(row.quantity || 0), 0);
    const totalActualQty = scanRows.reduce((sum: number, row: any) => sum + Number(row.quantity || 0), 0);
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

  async markLoadStart(checkinId: number): Promise<void> {
    const now = getLocalISOString();
    await this.pool.query(`
      UPDATE dock_checkins
      SET load_start_time = $1, updated_at = $2
      WHERE id = $3 AND load_start_time IS NULL
    `, [now, now, checkinId]);
  }

  async getExecutiveMetrics(startDate?: string, endDate?: string, allTime?: boolean): Promise<any> {
    const today = getLocalISOString().split('T')[0];
    // When allTime=true, use a very wide date window so all date-filtered queries return all data.
    // activeNow query has no date filter and is always live regardless of mode.
    const start = allTime ? '1970-01-01T00:00:00' : (startDate ? `${startDate}T00:00:00` : `${today}T00:00:00`);
    const end = allTime ? '2099-12-31T23:59:59' : (endDate ? `${endDate}T23:59:59` : `${today}T23:59:59`);

    console.log('📊 getExecutiveMetrics query:', { start, end });

    // Get completed checkins for the selected date range (all closed records, regardless of total_minutes)
    const completedResult = await this.pool.query(`
      SELECT * FROM dock_checkins
      WHERE closed_at IS NOT NULL
        AND closed_at >= $1 AND closed_at <= $2
    `, [start, end]);
    
    const completedCheckins = this.toCamelCase(completedResult.rows);
    console.log('📊 Found completed checkins:', completedCheckins.length);
    if (completedCheckins.length > 0) {
      console.log('📊 Sample checkin:', completedCheckins[0]);
      console.log('📊 First 3 forklift drivers:', completedCheckins.slice(0, 3).map((c: any) => c.forkliftDriver));
    }

    // Calculate metrics
    const inbound = completedCheckins.filter((c: any) => c.inboundOutbound === 'Inbound');
    const outbound = completedCheckins.filter((c: any) => c.inboundOutbound === 'Outbound');

    const totalPalletsLoaded = outbound.reduce((sum: number, c: any) => sum + this.getSafePalletCount(c.actualPallets, c.pallets), 0);
    const totalPalletsOffloaded = inbound.reduce((sum: number, c: any) => sum + this.getSafePalletCount(c.actualPallets, c.pallets), 0);

    // Ignore unrealistic legacy/outlier durations in dashboard averages.
    const isValidDockDuration = (minutes: any) => Number.isFinite(minutes) && minutes > 0 && minutes <= 240;
    const outboundTimed = outbound.filter((c: any) => isValidDockDuration(c.totalMinutes));
    const inboundTimed = inbound.filter((c: any) => isValidDockDuration(c.totalMinutes));
    const avgLoadTime = outboundTimed.length > 0
      ? outboundTimed.reduce((sum: number, c: any) => sum + c.totalMinutes, 0) / outboundTimed.length
      : 0;

    const avgOffloadTime = inboundTimed.length > 0
      ? inboundTimed.reduce((sum: number, c: any) => sum + c.totalMinutes, 0) / inboundTimed.length
      : 0;

    const avgPallets = completedCheckins.length > 0
      ? (totalPalletsLoaded + totalPalletsOffloaded) / completedCheckins.length
      : 0;

    // Top operators - derived from the same date-range (or all-time) completedCheckins
    console.log('📊 Calculating top operators from checkins:', completedCheckins.length);
    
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
    
    completedCheckins.forEach((c: any) => {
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

    // Current active count
    const activeResult = await this.pool.query(
      'SELECT COUNT(*) as count FROM dock_checkins WHERE closed_at IS NULL'
    );
    const activeNow = parseInt(activeResult.rows[0].count);

    const totalDockHours = completedCheckins
      .filter((c: any) => isValidDockDuration(c.totalMinutes))
      .reduce((sum: number, c: any) => sum + c.totalMinutes, 0) / 60;

    const dockDoorStatusResult = await this.pool.query(`
      SELECT status, COUNT(*) as count
      FROM dock_doors
      GROUP BY status
    `);
    const dockDoorStatuses = dockDoorStatusResult.rows.reduce((acc: Record<string, number>, row: any) => {
      acc[String(row.status || 'Open')] = parseInt(row.count, 10) || 0;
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
    const latestLabor = await this.getLatestLaborSnapshot();

    // Shared date windows for labor and production aggregates.
    const currentYear = new Date().getFullYear();
    const ytdStart = `${currentYear}-01-01T00:00:00`;
    const ytdEnd = `${today}T23:59:59`;

    // Sum the full selected-period labor total, then add the live active shift when it belongs to the range.
    const completedShiftTotalResult = await this.pool.query(`
      SELECT COALESCE(SUM(total_labor_cost), 0) as total
      FROM shift_sessions
      WHERE status = 'completed'
        AND end_time IS NOT NULL
        AND end_time >= $1 AND end_time <= $2
    `, [start, end]);
    let totalShiftLaborCost = parseFloat(completedShiftTotalResult.rows[0].total) || 0;

    // Get current shift session to calculate live running labor cost.
    const currentShift = await this.getCurrentShiftSession();
    if (currentShift && currentShift.status === 'active') {
      const runningCost = currentShift.runningLaborCost || 0;
      const shiftStart = currentShift.startTime;
      if (shiftStart >= start && shiftStart <= end) {
        totalShiftLaborCost += runningCost;
      }
    }

    const laborCostYTDResult = await this.pool.query(`
      SELECT COALESCE(SUM(total_labor_cost), 0) as total
      FROM shift_sessions
      WHERE status = 'completed'
        AND end_time IS NOT NULL
        AND end_time >= $1 AND end_time <= $2
    `, [ytdStart, ytdEnd]);
    let laborCostYTD = parseFloat(laborCostYTDResult.rows[0].total) || 0;
    if (currentShift && currentShift.status === 'active') {
      laborCostYTD += currentShift.runningLaborCost || 0;
    }

    const yesterday = getLocalISOString(new Date(Date.now() - 24 * 60 * 60 * 1000)).split('T')[0];
    const previousDayStart = `${yesterday}T00:00:00`;
    const previousDayEnd = `${yesterday}T23:59:59`;
    const laborCostPreviousDayResult = await this.pool.query(`
      SELECT COALESCE(SUM(total_labor_cost), 0) as total
      FROM shift_sessions
      WHERE status = 'completed'
        AND end_time IS NOT NULL
        AND end_time >= $1 AND end_time <= $2
    `, [previousDayStart, previousDayEnd]);
    const laborCostPreviousDay = parseFloat(laborCostPreviousDayResult.rows[0].total) || 0;

    // Production metrics - cases completed in date range
    const totalCasesResult = await this.pool.query(`
      SELECT COALESCE(SUM(completed_cases), 0) as total
      FROM work_orders
      WHERE completed_cases > 0
        AND status = 'Completed'
        AND updated_at >= $1 AND updated_at <= $2
    `, [start, end]);

    // Production metrics - bags completed in date range (cases × bags per case)
    const bagsResult = await this.pool.query(`
      SELECT bag_size, completed_cases
      FROM work_orders
      WHERE completed_cases > 0
        AND status = 'Completed'
        AND updated_at >= $1 AND updated_at <= $2
    `, [start, end]);
    const totalBags = bagsResult.rows.reduce((sum, row) => {
      const bagsPerCase = this.parseBagsPerCase(row.bag_size);
      return sum + (parseInt(row.completed_cases) * bagsPerCase);
    }, 0);

    // Production metrics - cases completed YTD (Jan 1 to today)
    const casesYTDResult = await this.pool.query(`
      SELECT COALESCE(SUM(completed_cases), 0) as total
      FROM work_orders
      WHERE completed_cases > 0
        AND status = 'Completed'
        AND updated_at >= $1 AND updated_at <= $2
    `, [ytdStart, ytdEnd]);

    // Bags YTD
    const bagsYTDResult = await this.pool.query(`
      SELECT bag_size, completed_cases
      FROM work_orders
      WHERE completed_cases > 0
        AND status = 'Completed'
        AND updated_at >= $1 AND updated_at <= $2
    `, [ytdStart, ytdEnd]);
    const totalBagsYTD = bagsYTDResult.rows.reduce((sum, row) => {
      const bagsPerCase = this.parseBagsPerCase(row.bag_size);
      return sum + (parseInt(row.completed_cases) * bagsPerCase);
    }, 0);

    // Best performing line YTD
    const bestLineResult = await this.pool.query(`
      SELECT line, COALESCE(SUM(completed_cases), 0) as total_cases
      FROM work_orders
      WHERE completed_cases > 0
        AND status = 'Completed'
        AND updated_at >= $1 AND updated_at <= $2
      GROUP BY line
      ORDER BY total_cases DESC
      LIMIT 1
    `, [ytdStart, ytdEnd]);

    // Line lead performance for the selected date range
    const normalizeLeadName = (name: string): string | null => {
      if (!name || typeof name !== 'string') return null;
      const trimmed = name.trim();
      if (!trimmed) return null;
      const upper = trimmed.toUpperCase();
      if (upper === 'TBD' || upper === 'UNKNOWN' || upper === 'N/A' || upper === 'NA') return null;
      return trimmed.toLowerCase().split(/\s+/).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
    };

    const leadWOResult = await this.pool.query(`
      SELECT lead, bag_size, completed_cases
      FROM work_orders
      WHERE completed_cases > 0
        AND status = 'Completed'
        AND lead IS NOT NULL
        AND updated_at >= $1 AND updated_at <= $2
    `, [start, end]);

    const lineLeadStats: Record<string, { totalCases: number; totalBags: number; completedWorkOrders: number }> = {};
    leadWOResult.rows.forEach((row: any) => {
      const leadName = normalizeLeadName(row.lead);
      if (!leadName) return;
      if (!lineLeadStats[leadName]) lineLeadStats[leadName] = { totalCases: 0, totalBags: 0, completedWorkOrders: 0 };
      const cases = parseInt(row.completed_cases) || 0;
      lineLeadStats[leadName].totalCases += cases;
      lineLeadStats[leadName].totalBags += cases * this.parseBagsPerCase(row.bag_size);
      lineLeadStats[leadName].completedWorkOrders += 1;
    });

    const topLineLeads = Object.entries(lineLeadStats)
      .map(([leadName, stats]) => ({ leadName, ...stats }))
      .sort((a, b) => b.totalCases !== a.totalCases ? b.totalCases - a.totalCases : b.completedWorkOrders - a.completedWorkOrders)
      .slice(0, 15);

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
      activeNow,
      shippingReceivingLaborCostPerHour: currentShift && currentShift.status === 'active'
        ? ((await this.getDepartmentLaborLive(today)).departments.find((row: any) => row.department === 'warehouse')?.currentHourlyLaborCost || 0)
        : (latestLabor ? latestLabor.shippingReceivingLaborCost : 0),
      productionLaborCostPerHour: currentShift && currentShift.status === 'active'
        ? ((await this.getDepartmentLaborLive(today)).departments.find((row: any) => row.department === 'production')?.currentHourlyLaborCost || 0)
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
      totalCasesCompleted: parseInt(totalCasesResult.rows[0].total) || 0,
      totalBagsCompleted: totalBags,
      casesCompletedYTD: parseInt(casesYTDResult.rows[0].total) || 0,
      bagsCompletedYTD: totalBagsYTD,
      bestPerformingLine: bestLineResult.rows.length > 0 ? {
        lineNumber: bestLineResult.rows[0].line,
        totalCases: parseInt(bestLineResult.rows[0].total_cases) || 0
      } : null,
    };
  }

  // ========== PRODUCTION TOOLS METHODS ==========

  // Production Costing Analytics
  async getProductionCostingAnalytics(startDate?: string, endDate?: string): Promise<any> {
    const today = getLocalISOString().split('T')[0];
    const SHARED_SUPPORT_HEADCOUNT = 6; // 2 taggers + 2 strappers + 1 floor lead + 1 lumper
    const managerHourlyOverhead = (
      DatabaseService.PACK_MANAGER_ANNUAL_SALARY + DatabaseService.ASSISTANT_PACK_MANAGER_ANNUAL_SALARY
    ) / DatabaseService.ANNUAL_WORK_HOURS;
    const start = startDate || today;
    const end = endDate ? `${endDate}T23:59:59` : `${today}T23:59:59`;

    const wageResult = await this.pool.query(
      `SELECT
         COALESCE(SUM(production_labor_cost), 0) AS total_production_labor_cost,
         COALESCE(SUM(production_headcount), 0) AS total_production_headcount
       FROM labor_snapshots
       WHERE timestamp >= $1
         AND timestamp <= $2
         AND production_headcount > 0`,
      [start, end]
    );

    const wageRow = wageResult.rows[0];
    const totalProductionLaborCost = parseFloat(wageRow.total_production_labor_cost) || 0;
    const totalProductionHeadcount = parseFloat(wageRow.total_production_headcount) || 0;
    const productionHourlyWage = totalProductionHeadcount > 0
      ? totalProductionLaborCost / totalProductionHeadcount
      : this.DEFAULT_PROD_HOURLY_WAGE;

    // Get all work orders with completed cases in date range
    const result = await this.pool.query(`
      SELECT * FROM work_orders
      WHERE completed_cases > 0
        AND status = 'Completed'
        AND updated_at >= $1 AND updated_at <= $2
    `, [start, end]);
    
    const workOrders = this.toCamelCase(result.rows);

    const activeLines = new Set<number>();
    workOrders.forEach((wo: any) => {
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

    workOrders.forEach((wo: any) => {
      // labor = number of workers; skip corrupted timers so they don't skew totals
      const timeHours = DatabaseService.getWorkOrderCompletedHours(wo);
      if (timeHours > DatabaseService.MAX_REASONABLE_WORK_ORDER_HOURS) return;
      const directLaborCost = (wo.labor || 0) * timeHours * productionHourlyWage;
      const supportLaborCost =
        supportWorkersPerLine * timeHours * productionHourlyWage +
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
    const totalCases = workOrders.reduce((sum: number, wo: any) => sum + wo.completedCases, 0);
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

  async deleteKioskEmployee(id: number): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM kiosk_employees WHERE id = $1', [id]);
    return (result.rowCount || 0) > 0;
  }

  async getProductionSchedulerKPI(startDate?: string, endDate?: string, line?: number): Promise<any> {
    const today = getLocalISOString().split('T')[0];
    const start = startDate || today;
    const end = endDate || today;
    const rangeEnd = `${end}T23:59:59`;

    const wageResult = await this.pool.query(
      `SELECT
         COALESCE(SUM(production_labor_cost), 0) AS total_production_labor_cost,
         COALESCE(SUM(production_headcount), 0) AS total_production_headcount
       FROM labor_snapshots
       WHERE timestamp >= $1
         AND timestamp <= $2
         AND production_headcount > 0`,
      [start, rangeEnd]
    );

    const wageRow = wageResult.rows[0];
    const totalProductionLaborCost = parseFloat(wageRow.total_production_labor_cost) || 0;
    const totalProductionHeadcount = parseFloat(wageRow.total_production_headcount) || 0;
    const averageProductionWage = totalProductionHeadcount > 0
      ? totalProductionLaborCost / totalProductionHeadcount
      : this.DEFAULT_PROD_HOURLY_WAGE;

    const params: any[] = [start, end];
    let lineFilter = '';
    if (line) {
      lineFilter = ' AND line = $3';
      params.push(line);
    }

    const workOrderResult = await this.pool.query(
      `SELECT * FROM work_orders
       WHERE status = 'Completed'
         AND completed_cases > 0
         AND date >= $1
         AND date <= $2
         ${lineFilter}
       ORDER BY date ASC, line ASC`,
      params
    );

    const workOrders = this.toCamelCase(workOrderResult.rows);

    let totalCases = 0;
    let totalBags = 0;
    let totalMinutes = 0;
    let totalLaborHours = 0;
    let workersSum = 0;
    let workersCount = 0;

    const byLine: Record<number, {
      lineNumber: number;
      totalCases: number;
      totalBags: number;
      totalMinutes: number;
      totalLaborHours: number;
      workersSum: number;
      workersCount: number;
      laborCost: number;
      casesPerHour: number;
      casesPerMinute: number;
      casesPerPerson: number;
      bagsPerHour: number;
      bagsPerMinute: number;
      bagsPerPerson: number;
    }> = {};

    const byDate: Record<string, {
      date: string;
      totalCases: number;
      totalBags: number;
      totalMinutes: number;
      totalLaborHours: number;
      workersSum: number;
      workersCount: number;
      laborCost: number;
      casesPerHour: number;
      casesPerMinute: number;
      casesPerPerson: number;
      bagsPerHour: number;
      bagsPerMinute: number;
      bagsPerPerson: number;
    }> = {};

    workOrders.forEach((wo: any) => {
      const hours = DatabaseService.getWorkOrderCompletedHours(wo);
      if (hours > DatabaseService.MAX_REASONABLE_WORK_ORDER_HOURS) return;
      const cases = wo.completedCases || 0;
      const bagsPerCase = this.parseBagsPerCase(wo.bagSize);
      const bags = cases * bagsPerCase;
      const minutes = hours * 60;
      const workers = wo.labor || 0;
      const laborHours = workers * hours;
      const laborCost = laborHours * averageProductionWage;

      totalCases += cases;
      totalBags += bags;
      totalMinutes += minutes;
      totalLaborHours += laborHours;

      if (workers > 0) {
        workersSum += workers;
        workersCount += 1;
      }

      if (!byLine[wo.line]) {
        byLine[wo.line] = {
          lineNumber: wo.line,
          totalCases: 0,
          totalBags: 0,
          totalMinutes: 0,
          totalLaborHours: 0,
          workersSum: 0,
          workersCount: 0,
          laborCost: 0,
          casesPerHour: 0,
          casesPerMinute: 0,
          casesPerPerson: 0,
          bagsPerHour: 0,
          bagsPerMinute: 0,
          bagsPerPerson: 0,
        };
      }

      const lineBucket = byLine[wo.line];
      lineBucket.totalCases += cases;
      lineBucket.totalBags += bags;
      lineBucket.totalMinutes += minutes;
      lineBucket.totalLaborHours += laborHours;
      lineBucket.laborCost += laborCost;
      if (workers > 0) {
        lineBucket.workersSum += workers;
        lineBucket.workersCount += 1;
      }

      const dateKey = wo.date;
      if (!byDate[dateKey]) {
        byDate[dateKey] = {
          date: dateKey,
          totalCases: 0,
          totalBags: 0,
          totalMinutes: 0,
          totalLaborHours: 0,
          workersSum: 0,
          workersCount: 0,
          laborCost: 0,
          casesPerHour: 0,
          casesPerMinute: 0,
          casesPerPerson: 0,
          bagsPerHour: 0,
          bagsPerMinute: 0,
          bagsPerPerson: 0,
        };
      }

      const dateBucket = byDate[dateKey];
      dateBucket.totalCases += cases;
      dateBucket.totalBags += bags;
      dateBucket.totalMinutes += minutes;
      dateBucket.totalLaborHours += laborHours;
      dateBucket.laborCost += laborCost;
      if (workers > 0) {
        dateBucket.workersSum += workers;
        dateBucket.workersCount += 1;
      }
    });

    const safeRate = (numerator: number, denominator: number) => denominator > 0 ? numerator / denominator : 0;

    const lines = Object.values(byLine)
      .map((lineMetrics) => {
        const avgWorkers = safeRate(lineMetrics.workersSum, lineMetrics.workersCount);
        const totalHours = lineMetrics.totalMinutes / 60;
        return {
          lineNumber: lineMetrics.lineNumber,
          totalCases: lineMetrics.totalCases,
          totalBags: lineMetrics.totalBags,
          totalMinutes: Math.round(lineMetrics.totalMinutes),
          totalLaborHours: Math.round(lineMetrics.totalLaborHours * 100) / 100,
          laborCost: Math.round(lineMetrics.laborCost * 100) / 100,
          casesPerHour: Math.round(safeRate(lineMetrics.totalCases, totalHours) * 100) / 100,
          casesPerMinute: Math.round(safeRate(lineMetrics.totalCases, lineMetrics.totalMinutes) * 100) / 100,
          casesPerPerson: Math.round(safeRate(lineMetrics.totalCases, avgWorkers) * 100) / 100,
          bagsPerHour: Math.round(safeRate(lineMetrics.totalBags, totalHours) * 100) / 100,
          bagsPerMinute: Math.round(safeRate(lineMetrics.totalBags, lineMetrics.totalMinutes) * 100) / 100,
          bagsPerPerson: Math.round(safeRate(lineMetrics.totalBags, avgWorkers) * 100) / 100,
        };
      })
      .sort((a, b) => a.lineNumber - b.lineNumber);

    const history = Object.values(byDate)
      .map((dayMetrics) => {
        const avgWorkers = safeRate(dayMetrics.workersSum, dayMetrics.workersCount);
        const totalHours = dayMetrics.totalMinutes / 60;
        return {
          date: dayMetrics.date,
          totalCases: dayMetrics.totalCases,
          totalBags: dayMetrics.totalBags,
          totalMinutes: Math.round(dayMetrics.totalMinutes),
          totalLaborHours: Math.round(dayMetrics.totalLaborHours * 100) / 100,
          laborCost: Math.round(dayMetrics.laborCost * 100) / 100,
          casesPerHour: Math.round(safeRate(dayMetrics.totalCases, totalHours) * 100) / 100,
          casesPerMinute: Math.round(safeRate(dayMetrics.totalCases, dayMetrics.totalMinutes) * 100) / 100,
          casesPerPerson: Math.round(safeRate(dayMetrics.totalCases, avgWorkers) * 100) / 100,
          bagsPerHour: Math.round(safeRate(dayMetrics.totalBags, totalHours) * 100) / 100,
          bagsPerMinute: Math.round(safeRate(dayMetrics.totalBags, dayMetrics.totalMinutes) * 100) / 100,
          bagsPerPerson: Math.round(safeRate(dayMetrics.totalBags, avgWorkers) * 100) / 100,
        };
      })
      .sort((a, b) => a.date.localeCompare(b.date));

    const avgWorkers = safeRate(workersSum, workersCount);
    const totalHours = totalMinutes / 60;

    return {
      dateRange: { start, end },
      source: 'production-scheduler-work-orders',
      averageProductionWage: Math.round(averageProductionWage * 100) / 100,
      totals: {
        totalWorkOrders: workOrders.length,
        totalCases,
        totalBags,
        totalMinutes: Math.round(totalMinutes),
        totalLaborHours: Math.round(totalLaborHours * 100) / 100,
        totalLaborCost: Math.round((totalLaborHours * averageProductionWage) * 100) / 100,
        casesPerHour: Math.round(safeRate(totalCases, totalHours) * 100) / 100,
        casesPerMinute: Math.round(safeRate(totalCases, totalMinutes) * 100) / 100,
        casesPerPerson: Math.round(safeRate(totalCases, avgWorkers) * 100) / 100,
        bagsPerHour: Math.round(safeRate(totalBags, totalHours) * 100) / 100,
        bagsPerMinute: Math.round(safeRate(totalBags, totalMinutes) * 100) / 100,
        bagsPerPerson: Math.round(safeRate(totalBags, avgWorkers) * 100) / 100,
      },
      byLine: lines,
      history,
    };
  }

  async getProductionLaborPlanner(startDate?: string, endDate?: string, scheduleType: '5-8' | '4-10' = '5-8', line?: number): Promise<any> {
    const today = getLocalISOString().split('T')[0];
    const start = startDate || today;
    const end = endDate || today;

    const workOrders = await this.getWorkOrders(undefined, start, end);
    const filteredWorkOrders = workOrders
      .filter((wo: any) => !!wo.date)
      .filter((wo: any) => (line ? wo.line === line : true));

    const plannerConfig = {
      scheduleType,
      shiftHours: scheduleType === '4-10' ? 10 : 8,
      breaksPerShiftMinutes: 20,
      lunchMinutes: 30,
      lineCrewCount: 9,
      forkliftPerLine: 1,
      leadCountPerLine: 1,
      leadAssistantCountPerLine: 1,
      leadEarlyStartHours: 0.5,
      slotHours: 2,
      defaultBagsPerMinute: 45,
      shiftStartTime: '07:00 AM',
      shiftEndTime: scheduleType === '4-10' ? '05:30 PM' : '03:30 PM',
      leadStartTime: '06:30 AM',
    };

    const safeRate = (numerator: number, denominator: number) => denominator > 0 ? numerator / denominator : 0;
    const getTeamAssignment = (dayOfWeek: number, shiftsRunning: number) => {
      if (shiftsRunning <= 0) return 'Off';

      if (scheduleType === '4-10') {
        if (dayOfWeek === 3 && shiftsRunning > 1) return 'A + B';
        if (dayOfWeek >= 1 && dayOfWeek <= 2) return 'A Team';
        if (dayOfWeek >= 4 && dayOfWeek <= 6) return 'B Team';
      }

      return 'A Team';
    };

    const dateCursor = new Date(`${start}T00:00:00`);
    const endDateObj = new Date(`${end}T00:00:00`);
    const byDate: any[] = [];

    let totalRequiredHours = 0;
    let totalAvailableHours = 0;
    let totalOvertimeHours = 0;
    let saturdayRequired = false;
    let totalWorkOrders = 0;
    let peakHeadcountPerShift = 0;
    let peakTotalHeadcountNeeded = 0;

    while (dateCursor <= endDateObj) {
      const dateKey = dateCursor.toISOString().split('T')[0];
      const dayOfWeek = dateCursor.getDay();
      const dayOrders = filteredWorkOrders.filter((wo: any) => wo.date === dateKey);
      const activeLines = [...new Set(dayOrders.map((wo: any) => wo.line))];

      const is5x8Workday = dayOfWeek >= 1 && dayOfWeek <= 5;
      const teamMultiplier = scheduleType === '4-10'
        ? (dayOfWeek === 3 ? 2 : 1)
        : (is5x8Workday ? 1 : 0);

      const netProductiveShiftHours = Math.max(
        0,
        plannerConfig.shiftHours - ((plannerConfig.breaksPerShiftMinutes + plannerConfig.lunchMinutes) / 60)
      );

      const lineCapacityHours =
        (plannerConfig.lineCrewCount * netProductiveShiftHours) +
        ((plannerConfig.leadCountPerLine + plannerConfig.leadAssistantCountPerLine) * plannerConfig.leadEarlyStartHours) +
        (plannerConfig.forkliftPerLine * netProductiveShiftHours);

      const availableHours = activeLines.length * lineCapacityHours * teamMultiplier;
      const lineCrewPerLinePerShift = plannerConfig.lineCrewCount;
      const forkliftPerLinePerShift = plannerConfig.forkliftPerLine;
      const headcountPerLinePerShift = lineCrewPerLinePerShift + forkliftPerLinePerShift;
      const totalDepartmentHeadcountPerShift = activeLines.length * headcountPerLinePerShift;
      const totalDepartmentHeadcountNeeded = totalDepartmentHeadcountPerShift * teamMultiplier;

      let requiredHours = 0;
      let requiredCases = 0;
      let requiredBags = 0;

      const byLine: Record<number, any> = {};

      dayOrders.forEach((wo: any) => {
        const bagsPerCase = this.parseBagsPerCase(wo.bagSize);
        const targetCases = wo.targetCases || wo.completedCases || 0;
        const totalBags = targetCases * bagsPerCase;
        const runRate = Number(wo.plannedRunRate) > 0 ? Number(wo.plannedRunRate) : plannerConfig.defaultBagsPerMinute;
        const productivityMinutes = safeRate(totalBags, runRate);
        const productivityHours = productivityMinutes / 60;
        const runtimeHours = Math.max(plannerConfig.slotHours, productivityHours);

        const lineLaborHours = runtimeHours * plannerConfig.lineCrewCount;
        const forkliftHours = runtimeHours * plannerConfig.forkliftPerLine;
        const totalOrderHours = lineLaborHours + forkliftHours;

        requiredHours += totalOrderHours;
        requiredCases += targetCases;
        requiredBags += totalBags;

        if (!byLine[wo.line]) {
          byLine[wo.line] = {
            lineNumber: wo.line,
            workOrders: 0,
            requiredHours: 0,
            requiredCases: 0,
            requiredBags: 0,
          };
        }

        byLine[wo.line].workOrders += 1;
        byLine[wo.line].requiredHours += totalOrderHours;
        byLine[wo.line].requiredCases += targetCases;
        byLine[wo.line].requiredBags += totalBags;
      });

      const overtimeHours = Math.max(0, requiredHours - availableHours);
      const requiresSaturday = scheduleType === '5-8' && dayOfWeek === 6 && requiredHours > 0;

      if (requiresSaturday) {
        saturdayRequired = true;
      }

      totalRequiredHours += requiredHours;
      totalAvailableHours += availableHours;
      totalOvertimeHours += overtimeHours;
      totalWorkOrders += dayOrders.length;
      peakHeadcountPerShift = Math.max(peakHeadcountPerShift, totalDepartmentHeadcountPerShift);
      peakTotalHeadcountNeeded = Math.max(peakTotalHeadcountNeeded, totalDepartmentHeadcountNeeded);

      byDate.push({
        date: dateKey,
        dayOfWeek,
        shiftsRunning: teamMultiplier,
        teamAssignment: getTeamAssignment(dayOfWeek, teamMultiplier),
        shiftStartTime: plannerConfig.shiftStartTime,
        shiftEndTime: plannerConfig.shiftEndTime,
        workOrders: dayOrders.length,
        activeLines: activeLines.length,
        lineCrewPerLinePerShift,
        forkliftPerLinePerShift,
        headcountPerLinePerShift,
        totalDepartmentHeadcountPerShift,
        totalDepartmentHeadcountNeeded,
        requiredHours: Math.round(requiredHours * 100) / 100,
        availableHours: Math.round(availableHours * 100) / 100,
        overtimeHours: Math.round(overtimeHours * 100) / 100,
        requiresOvertime: overtimeHours > 0,
        requiresSaturday,
        requiredCases,
        requiredBags,
        byLine: Object.values(byLine).map((lineData: any) => ({
          ...lineData,
          requiredHours: Math.round(lineData.requiredHours * 100) / 100,
          lineCrewHeadcountPerShift: plannerConfig.lineCrewCount,
          forkliftHeadcountPerShift: plannerConfig.forkliftPerLine,
          totalHeadcountPerLinePerShift: plannerConfig.lineCrewCount + plannerConfig.forkliftPerLine,
          shiftStartTime: plannerConfig.shiftStartTime,
          shiftEndTime: plannerConfig.shiftEndTime,
        })),
      });

      dateCursor.setDate(dateCursor.getDate() + 1);
    }

    const summary = {
      totalWorkOrders,
      totalRequiredHours: Math.round(totalRequiredHours * 100) / 100,
      totalAvailableHours: Math.round(totalAvailableHours * 100) / 100,
      totalOvertimeHours: Math.round(totalOvertimeHours * 100) / 100,
      utilizationPct: Math.round(safeRate(totalRequiredHours, totalAvailableHours) * 10000) / 100,
      saturdayRequired,
      scheduleType,
      shiftStartTime: plannerConfig.shiftStartTime,
      shiftEndTime: plannerConfig.shiftEndTime,
      lineCrewPerLinePerShift: plannerConfig.lineCrewCount,
      forkliftPerLinePerShift: plannerConfig.forkliftPerLine,
      headcountPerLinePerShift: plannerConfig.lineCrewCount + plannerConfig.forkliftPerLine,
      peakHeadcountPerShift,
      peakTotalHeadcountNeeded,
    };

    return {
      dateRange: { start, end },
      plannerConfig,
      summary,
      byDate,
    };
  }

  async saveProductionLaborPlanHistory(data: {
    scheduleType: '5-8' | '4-10';
    startDate: string;
    endDate: string;
    lineFilter?: number;
    planPayload: any;
    createdBy?: string;
  }): Promise<any> {
    const result = await this.pool.query(
      `INSERT INTO production_labor_plan_history (
        schedule_type, start_date, end_date, line_filter, plan_payload, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *`,
      [
        data.scheduleType,
        data.startDate,
        data.endDate,
        data.lineFilter || null,
        JSON.stringify(data.planPayload),
        data.createdBy || null,
      ]
    );

    return this.toCamelCase(result.rows[0]);
  }

  async getProductionLaborPlanHistory(options?: { limit?: number; scheduleType?: '5-8' | '4-10' }): Promise<any[]> {
    let query = 'SELECT * FROM production_labor_plan_history WHERE 1=1';
    const params: any[] = [];
    let paramCount = 1;

    if (options?.scheduleType) {
      query += ` AND schedule_type = $${paramCount}`;
      params.push(options.scheduleType);
      paramCount++;
    }

    query += ' ORDER BY created_at DESC';

    if (options?.limit) {
      query += ` LIMIT $${paramCount}`;
      params.push(options.limit);
    }

    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
  }

  // Work Orders
  async getWorkOrders(date?: string, startDate?: string, endDate?: string): Promise<any[]> {
    let query = 'SELECT * FROM work_orders ORDER BY line, slot';
    let params: any[] = [];
    
    if (date) {
      query = 'SELECT * FROM work_orders WHERE date = $1 ORDER BY line, slot';
      params = [date];
    } else if (startDate && endDate) {
      query = 'SELECT * FROM work_orders WHERE date >= $1 AND date <= $2 ORDER BY date, line, slot';
      params = [startDate, endDate];
    }
    
    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
  }

  async getWorkOrderById(id: string): Promise<any | null> {
    const result = await this.pool.query(
      'SELECT * FROM work_orders WHERE id = $1',
      [id]
    );
    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  async createWorkOrder(workOrder: any): Promise<any> {
    const now = getLocalISOString();
    const id = String(workOrder.id || '').trim();

    if (!id) {
      throw new Error('Sales Order Number is required');
    }

    try {
      const result = await this.pool.query(`
        INSERT INTO work_orders (
          id, line, slot, date, product, bag_size, planned_run_rate, customer, lead, country_of_origin, num_pallets, 
          labor, priority, lot1, lot2, lot3, lot4, notes, status, 
          target_cases, completed_cases, start_timestamp, elapsed_ms, 
          is_paused, created_at, updated_at, estimated_completion_time
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27)
        RETURNING *
      `, [
        id,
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
        workOrder.isPaused || false,
        now,
        now,
        normalizeEstimatedCompletionTime(workOrder.estimatedCompletionTime)
      ]);

      return this.toCamelCase(result.rows[0]);
    } catch (insertError: any) {
      const isDuplicate = insertError?.code === '23505'
        && typeof insertError?.constraint === 'string'
        && insertError.constraint.includes('work_orders_pkey');
      if (isDuplicate) {
        throw new Error(`Work order ${id} already exists`);
      }
      throw insertError;
    }
  }

  async updateWorkOrder(id: string, updates: any): Promise<any> {
    if (Object.prototype.hasOwnProperty.call(updates, 'estimatedCompletionTime')) {
      updates = { ...updates, estimatedCompletionTime: normalizeEstimatedCompletionTime(updates.estimatedCompletionTime) };
    }
    const now = getLocalISOString();
    const fields = [];
    const values = [];
    let paramCount = 1;

    Object.keys(updates).forEach(key => {
      // Skip updatedAt since we'll add it manually
      if (key === 'updatedAt' || key === 'updated_at') return;
      
      const snakeKey = key.replace(/([A-Z])/g, '_$1').toLowerCase();
      fields.push(`${snakeKey} = $${paramCount}`);
      values.push(updates[key]);
      paramCount++;
    });

    fields.push(`updated_at = $${paramCount}`);
    values.push(now);
    values.push(id);

    const query = `
      UPDATE work_orders 
      SET ${fields.join(', ')}
      WHERE id = $${paramCount + 1}
      RETURNING *
    `;

    const result = await this.pool.query(query, values);
    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  async incrementWorkOrderCase(id: string): Promise<any> {
    const result = await this.pool.query(`
      UPDATE work_orders
      SET completed_cases = COALESCE(completed_cases, 0) + 1, updated_at = $1
      WHERE id = $2 AND status = 'Active'
      RETURNING *
    `, [getLocalISOString(), id]);

    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  async deleteWorkOrder(id: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM work_orders WHERE id = $1', [id]);
    return result.rowCount ? result.rowCount > 0 : false;
  }

  async getPalletTrackerOrders(): Promise<any[]> {
    const result = await this.pool.query(`
      SELECT id, line, date, product, customer, status
      FROM work_orders
      WHERE status IN ('Scheduled', 'Active')
      ORDER BY date DESC, line ASC, slot ASC
      LIMIT 200
    `);
    return this.toCamelCase(result.rows);
  }

  async getPalletLocationInventory(): Promise<PalletLocationInventory> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const migrationKey = 'legacy-pallet-scans-to-location-inventory-v1';
      const applied = await client.query('SELECT migration_key FROM pallet_tracker_migrations WHERE migration_key = $1 FOR UPDATE', [migrationKey]);
      if (!applied.rows.length) {
        await client.query(`
          INSERT INTO pallet_tracker_inventory (pallet_tag, location_type, received_at, updated_at)
          SELECT event.pallet_tag, 'RECEIVING', event.scanned_at, NOW()
          FROM pallet_tracker_events event
          INNER JOIN (
            SELECT pallet_tag, MAX(id) AS latest_id
            FROM pallet_tracker_events
            WHERE order_type = 'INV' AND order_id = 'GENERAL'
            GROUP BY pallet_tag
          ) latest ON latest.latest_id = event.id
          WHERE event.direction IN ('IN', 'COUNT')
          ON CONFLICT (pallet_tag) DO NOTHING
        `);
        await client.query(`
          INSERT INTO pallet_tracker_location_events (action, pallet_tag, to_location, scanned_by, scanned_at)
          SELECT CASE direction WHEN 'IN' THEN 'RECEIVED' WHEN 'COUNT' THEN 'COUNTED' ELSE 'SHIPPED' END,
            pallet_tag, CASE WHEN direction IN ('IN', 'COUNT') THEN 'RECEIVING' ELSE NULL END,
            scanned_by, scanned_at
          FROM pallet_tracker_events WHERE order_type = 'INV' AND order_id = 'GENERAL'
        `);
        await client.query('INSERT INTO pallet_tracker_migrations (migration_key, applied_at) VALUES ($1, NOW())', [migrationKey]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const [locations, pallets, events] = await Promise.all([
      this.pool.query(`
        SELECT * FROM pallet_tracker_locations WHERE is_active = true
        ORDER BY CASE location_type WHEN 'COOLER' THEN 0 ELSE 1 END, cooler_placard, placard_code
      `),
      this.pool.query(`
        SELECT * FROM pallet_tracker_inventory
        ORDER BY location_type, cooler_placard, lane_placard, position, pallet_tag
      `),
      this.pool.query('SELECT * FROM pallet_tracker_location_events ORDER BY id DESC LIMIT 50'),
    ]);
    return {
      locations: this.toCamelCase(locations.rows),
      pallets: this.toCamelCase(pallets.rows),
      recentEvents: this.toCamelCase(events.rows),
    };
  }

  async getPalletLocationHistory(searchValue?: string, customerValue?: string): Promise<PalletInventoryHistory> {
    const inventory = await this.getPalletLocationInventory();
    const search = String(searchValue || '').trim();
    const customer = String(customerValue || '').trim();
    const pattern = `%${search}%`;
    const events = await this.pool.query(`
      SELECT * FROM pallet_tracker_location_events
      WHERE ($3 = '' OR COALESCE(NULLIF(TRIM(customer), ''), 'Unassigned') = $3)
        AND ($1 = '' OR pallet_tag ILIKE $2 OR customer ILIKE $2 OR action ILIKE $2 OR from_location ILIKE $2
        OR to_location ILIKE $2 OR reference_number ILIKE $2 OR scanned_by ILIKE $2)
      ORDER BY id DESC
    `, [search, pattern, customer]);
    const historicalCustomers = await this.pool.query<{ customer: string | null }>(
      'SELECT DISTINCT customer FROM pallet_tracker_location_events WHERE pallet_tag IS NOT NULL');
    const customers = Array.from(new Set([...inventory.pallets, ...historicalCustomers.rows].map(row => inventoryCustomer(row.customer))))
      .sort((first, second) => first.localeCompare(second));
    return {
      ...inventory, events: this.toCamelCase(events.rows), customers,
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
    const client = await this.pool.connect();
    const now = getLocalISOString();
    try {
      await client.query('BEGIN');
      const cooler = await client.query(`
        SELECT placard_code FROM pallet_tracker_locations
        WHERE placard_code = $1 AND location_type = 'COOLER' AND is_active = true FOR SHARE
      `, [coolerPlacard]);
      if (!cooler.rows.length) throw new Error(`Cooler ${coolerPlacard} is not configured`);
      const result = await client.query(`
        INSERT INTO pallet_tracker_inventory (pallet_tag, customer, cases, location_type, cooler_placard, received_at, updated_at)
        VALUES ($1, $2, $3, 'COOLER', $4, $5, $5) ON CONFLICT (pallet_tag) DO NOTHING RETURNING *
      `, [palletTag, customer, cases, coolerPlacard, now]);
      if (!result.rows.length) throw new Error(`Pallet ${palletTag} is already in inventory`);
      await client.query(`
        INSERT INTO pallet_tracker_location_events (action, pallet_tag, customer, cases, remaining_cases, to_location, scanned_by, scanned_at)
        VALUES ('RECEIVED', $1, $2, $3, $3, $4, $5, $6)
      `, [palletTag, customer, cases, coolerPlacard, scannedBy, now]);
      await client.query('COMMIT');
      return this.toCamelCase(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async movePalletToLane(payload: {
    palletTag: string; coolerPlacard: string; lanePlacard: string; scannedBy: string;
  }): Promise<any> {
    const palletTag = String(payload.palletTag || '').trim();
    const coolerPlacard = String(payload.coolerPlacard || '').trim();
    const lanePlacard = String(payload.lanePlacard || '').trim();
    const scannedBy = String(payload.scannedBy || '').trim() || 'Unknown';
    if (!palletTag || !coolerPlacard || !lanePlacard) throw new Error('Pallet, cooler, and lane scans are required');
    const client = await this.pool.connect();
    const now = getLocalISOString();
    try {
      await client.query('BEGIN');
      const palletResult = await client.query('SELECT * FROM pallet_tracker_inventory WHERE pallet_tag = $1 FOR UPDATE', [palletTag]);
      const pallet = palletResult.rows[0];
      if (!pallet) throw new Error(`Pallet ${palletTag} is not in inventory. Receive it first.`);
      const cooler = await client.query(`
        SELECT placard_code FROM pallet_tracker_locations
        WHERE placard_code = $1 AND location_type = 'COOLER' AND is_active = true
        FOR SHARE
      `, [coolerPlacard]);
      if (!cooler.rows.length) throw new Error(`Cooler placard ${coolerPlacard} is not configured`);
      const lane = await client.query(`
        SELECT placard_code FROM pallet_tracker_locations
        WHERE placard_code = $1 AND location_type = 'LANE' AND cooler_placard = $2 AND is_active = true
        FOR SHARE
      `, [lanePlacard, coolerPlacard]);
      if (!lane.rows.length) throw new Error(`Lane placard ${lanePlacard} is not configured under cooler ${coolerPlacard}`);
      const usedResult = await client.query(`
        SELECT position FROM pallet_tracker_inventory WHERE lane_placard = $1 FOR UPDATE
      `, [lanePlacard]);
      const occupied = new Set(usedResult.rows.map((slot) => Number(slot.position)));
      let position = 1;
      while (position <= 10 && occupied.has(position)) position += 1;
      if (position > 10) throw new Error(`Lane ${lanePlacard} is full (10 of 10 pallet positions)`);
      const fromLocation = pallet.location_type === 'RECEIVING'
        ? 'RECEIVING'
        : `${pallet.cooler_placard}/${pallet.lane_placard}/${pallet.position}`;
      const result = await client.query(`
        UPDATE pallet_tracker_inventory
        SET location_type = 'COOLER', cooler_placard = $1, lane_placard = $2, position = $3, updated_at = $4
        WHERE pallet_tag = $5 RETURNING *
      `, [coolerPlacard, lanePlacard, position, now, palletTag]);
      await client.query(`
        INSERT INTO pallet_tracker_location_events (action, pallet_tag, customer, from_location, to_location, scanned_by, scanned_at)
        VALUES ('MOVED', $1, $2, $3, $4, $5, $6)
      `, [palletTag, pallet.customer, fromLocation, `${coolerPlacard}/${lanePlacard}/${position}`, scannedBy, now]);
      await client.query('COMMIT');
      return this.toCamelCase(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async shipPalletFromInventory(payload: ShipPalletInput): Promise<PalletShipment> {
    const palletTag = String(payload.palletTag || '').trim();
    const referenceNumber = String(payload.referenceNumber || '').trim();
    const scannedBy = String(payload.scannedBy || '').trim() || 'Unknown';
    const cases = requirePalletCases(payload.cases, 'Cases to ship');
    const startingCases = payload.startingCases === undefined ? undefined : requirePalletCases(payload.startingCases, 'Current pallet cases');
    if (!palletTag || !referenceNumber) throw new Error('Pallet tag and sales order or pick ticket are required');
    const client = await this.pool.connect();
    const now = getLocalISOString();
    try {
      await client.query('BEGIN');
      const palletResult = await client.query<{
        pallet_tag: string; customer: string | null; cases: number | null; location_type: InventoryPallet['locationType'];
        cooler_placard: string | null; lane_placard: string | null; position: number | null; received_at: string; updated_at: string;
      }>('SELECT * FROM pallet_tracker_inventory WHERE pallet_tag = $1 FOR UPDATE', [palletTag]);
      const pallet = palletResult.rows[0];
      if (!pallet) throw new Error(`Pallet ${palletTag} is not in inventory`);
      if (pallet.cases != null && startingCases !== undefined) throw new Error('This pallet already has a case count. Refresh and scan it again.');
      if (pallet.cases == null && startingCases === undefined) throw new Error('Current pallet case count is not recorded. Enter it before shipping.');
      const availableCases = requirePalletCases(pallet.cases ?? startingCases, 'Current pallet cases');
      if (cases > availableCases) throw new Error(`Only ${availableCases} cases are available on pallet ${palletTag}`);
      const remainingCases = availableCases - cases;
      const fromLocation = palletStorageLocation(this.toCamelCase(pallet));
      if (pallet.cases == null) {
        await client.query(`
          INSERT INTO pallet_tracker_location_events (action, pallet_tag, customer, cases, remaining_cases, to_location, scanned_by, scanned_at)
          VALUES ('COUNTED', $1, $2, $3, $3, $4, $5, $6)
        `, [palletTag, pallet.customer, availableCases, fromLocation, scannedBy, now]);
      }
      if (remainingCases === 0) {
        await client.query('DELETE FROM pallet_tracker_inventory WHERE pallet_tag = $1', [palletTag]);
      } else {
        await client.query('UPDATE pallet_tracker_inventory SET cases = $1, updated_at = $2 WHERE pallet_tag = $3',
          [remainingCases, now, palletTag]);
      }
      await client.query(`
        INSERT INTO pallet_tracker_location_events (action, pallet_tag, customer, cases, remaining_cases, from_location, reference_number, scanned_by, scanned_at)
        VALUES ('SHIPPED', $1, $2, $3, $4, $5, $6, $7, $8)
      `, [palletTag, pallet.customer, cases, remainingCases, fromLocation, referenceNumber, scannedBy, now]);
      await client.query('COMMIT');
      return { palletTag, customer: pallet.customer, cases, remainingCases, fromLocation, referenceNumber, scannedBy, scannedAt: now };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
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
    const client = await this.pool.connect();
    const now = getLocalISOString();
    try {
      await client.query('BEGIN');
      if (locationType === 'LANE') {
        const cooler = await client.query(`
          SELECT placard_code FROM pallet_tracker_locations
          WHERE placard_code = $1 AND location_type = 'COOLER' AND is_active = true FOR SHARE
        `, [coolerPlacard]);
        if (!cooler.rows.length) throw new Error(`Cooler placard ${coolerPlacard} is not configured`);
      }
      const existingResult = await client.query('SELECT * FROM pallet_tracker_locations WHERE placard_code = $1 FOR UPDATE', [placardCode]);
      const existing = existingResult.rows[0];
      if (existing?.is_active) throw new Error(`Placard ${placardCode} is already configured`);
      if (existing && existing.location_type !== locationType) throw new Error(`Placard ${placardCode} is already registered as a ${existing.location_type.toLowerCase()}`);
      let result;
      if (existing) {
        result = await client.query(`
          UPDATE pallet_tracker_locations SET cooler_placard = $1, is_active = true, updated_at = $2
          WHERE placard_code = $3 RETURNING *
        `, [locationType === 'LANE' ? coolerPlacard : null, now, placardCode]);
      } else {
        result = await client.query(`
          INSERT INTO pallet_tracker_locations (placard_code, location_type, cooler_placard, is_active, created_at, updated_at)
          VALUES ($1, $2, $3, true, $4, $4) RETURNING *
        `, [placardCode, locationType, locationType === 'LANE' ? coolerPlacard : null, now]);
      }
      await client.query(`
        INSERT INTO pallet_tracker_location_events (action, to_location, scanned_by, scanned_at)
        VALUES ('LOCATION_ADDED', $1, $2, $3)
      `, [`${locationType}/${placardCode}${locationType === 'LANE' ? `/${coolerPlacard}` : ''}`, scannedBy, now]);
      await client.query('COMMIT');
      return this.toCamelCase(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async removePalletLocation(placardCodeValue: string, scannedByValue: string): Promise<any> {
    const placardCode = String(placardCodeValue || '').trim();
    const scannedBy = String(scannedByValue || '').trim() || 'Unknown';
    const client = await this.pool.connect();
    const now = getLocalISOString();
    try {
      await client.query('BEGIN');
      const locationResult = await client.query(`
        SELECT * FROM pallet_tracker_locations WHERE placard_code = $1 AND is_active = true FOR UPDATE
      `, [placardCode]);
      const location = locationResult.rows[0];
      if (!location) throw new Error(`Active location ${placardCode} was not found`);
      const stockResult = location.location_type === 'COOLER'
        ? await client.query('SELECT pallet_tag FROM pallet_tracker_inventory WHERE cooler_placard = $1 LIMIT 1', [placardCode])
        : await client.query('SELECT pallet_tag FROM pallet_tracker_inventory WHERE lane_placard = $1 LIMIT 1', [placardCode]);
      if (stockResult.rows.length) throw new Error(`Location ${placardCode} still contains pallets; move or ship them first`);
      if (location.location_type === 'COOLER') {
        const child = await client.query(`
          SELECT placard_code FROM pallet_tracker_locations
          WHERE cooler_placard = $1 AND location_type = 'LANE' AND is_active = true LIMIT 1
        `, [placardCode]);
        if (child.rows.length) throw new Error(`Remove the cooler's active lanes before removing cooler ${placardCode}`);
      }
      await client.query('UPDATE pallet_tracker_locations SET is_active = false, updated_at = $1 WHERE placard_code = $2', [now, placardCode]);
      await client.query(`
        INSERT INTO pallet_tracker_location_events (action, from_location, scanned_by, scanned_at)
        VALUES ('LOCATION_REMOVED', $1, $2, $3)
      `, [`${location.location_type}/${placardCode}`, scannedBy, now]);
      await client.query('COMMIT');
      return { placardCode, locationType: location.location_type, removed: true };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async recordPalletTrackerScan(payload: {
    action?: 'RECEIVED' | 'COUNT' | 'OUTBOUND' | 'IN' | 'OUT';
    palletTag: string;
    scannedBy: string;
    scannerSource?: string;
    notes?: string;
  }): Promise<any> {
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

    const latestForTag = await this.pool.query(
      `SELECT direction, scanned_at
       FROM pallet_tracker_events
       WHERE order_type = $1 AND order_id = $2 AND pallet_tag = $3
       ORDER BY id DESC
       LIMIT 1`,
      [orderType, orderId, palletTag]
    );

    const latestDirection = latestForTag.rows[0]?.direction;

    if (direction === 'IN' && latestDirection && latestDirection !== 'OUT') {
      throw new Error(`Pallet ${palletTag} is already in inventory`);
    }

    if (direction === 'COUNT' && !latestDirection) {
      throw new Error(`Pallet tag ${palletTag} not found in inventory history`);
    }

    if (direction === 'COUNT' && latestDirection === 'OUT') {
      throw new Error(`Pallet ${palletTag} has already been shipped outbound`);
    }

    if (direction === 'OUT' && !latestDirection) {
      throw new Error(`Pallet tag ${palletTag} not found in inventory. Receive it first.`);
    }

    if (direction === 'OUT' && latestDirection === 'OUT') {
      throw new Error(`Duplicate OUTBOUND scan for pallet ${palletTag}`);
    }

    const result = await this.pool.query(
      `INSERT INTO pallet_tracker_events (
        order_type, order_id, line, pallet_tag, direction, scanned_by, scanner_source, notes
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *`,
      [
        orderType,
        orderId,
        null,
        palletTag,
        direction,
        scannedBy,
        scannerSource,
        payload.notes || null,
      ]
    );

    return this.toCamelCase(result.rows[0]);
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

    const whereClauses = ['order_type = $1', 'order_id = $2'];
    const params: any[] = [normalizedType, normalizedOrderId];
    let paramIndex = params.length + 1;

    if (normalizedSearch) {
      whereClauses.push(`(pallet_tag ILIKE $${paramIndex} OR scanned_by ILIKE $${paramIndex + 1})`);
      params.push(`%${normalizedSearch}%`, `%${normalizedSearch}%`);
      paramIndex += 2;
    }

    if (normalizedStartDate) {
      whereClauses.push(`scanned_at >= $${paramIndex}`);
      params.push(`${normalizedStartDate}T00:00:00`);
      paramIndex += 1;
    }

    if (normalizedEndDate) {
      const nextDay = new Date(`${normalizedEndDate}T00:00:00`);
      nextDay.setDate(nextDay.getDate() + 1);
      whereClauses.push(`scanned_at < $${paramIndex}`);
      params.push(nextDay.toISOString());
      paramIndex += 1;
    }

    const whereSql = whereClauses.join(' AND ');

    const counts = await this.pool.query(
      `SELECT
        COALESCE(SUM(CASE WHEN direction = 'IN' THEN 1 ELSE 0 END), 0) AS in_count,
        COALESCE(SUM(CASE WHEN direction = 'OUT' THEN 1 ELSE 0 END), 0) AS out_count,
        COALESCE(SUM(CASE WHEN direction = 'COUNT' THEN 1 ELSE 0 END), 0) AS count_scan_count,
        MAX(scanned_at) AS last_scanned_at
      FROM pallet_tracker_events
      WHERE ${whereSql}`,
      params
    );

    const totalResult = await this.pool.query(
      `SELECT COUNT(*)::int AS total_count
      FROM pallet_tracker_events
      WHERE ${whereSql}`,
      params
    );

    const recentResult = await this.pool.query(
      `SELECT *
      FROM pallet_tracker_events
      WHERE ${whereSql}
      ORDER BY scanned_at DESC
      LIMIT $${paramIndex}
      OFFSET $${paramIndex + 1}`,
      [...params, limit, offset]
    );

    const inCount = Number(counts.rows[0]?.in_count || 0);
    const outCount = Number(counts.rows[0]?.out_count || 0);
    const countScanCount = Number(counts.rows[0]?.count_scan_count || 0);
    const totalCount = Number(totalResult.rows[0]?.total_count || 0);

    const onHandResult = await this.pool.query(
      `WITH latest AS (
        SELECT e.pallet_tag, e.direction
        FROM pallet_tracker_events e
        INNER JOIN (
          SELECT pallet_tag, MAX(id) AS latest_id
          FROM pallet_tracker_events
          WHERE order_type = $1 AND order_id = $2
          GROUP BY pallet_tag
        ) grouped ON grouped.latest_id = e.id
      )
      SELECT COUNT(*)::int AS on_hand_count
      FROM latest
      WHERE direction IN ('IN', 'COUNT')`,
      [normalizedType, normalizedOrderId]
    );

    return {
      orderType: normalizedType,
      orderId: normalizedOrderId,
      receivedCount: inCount,
      countScanCount,
      outboundCount: outCount,
      onHandCount: Number(onHandResult.rows[0]?.on_hand_count || 0),
      inCount,
      outCount,
      netWip: inCount - outCount,
      lastScannedAt: counts.rows[0]?.last_scanned_at || null,
      recentCount: totalCount,
      recentPage: Math.floor(offset / limit) + 1,
      recentPageSize: limit,
      appliedFilters: {
        search: normalizedSearch,
        startDate: normalizedStartDate || null,
        endDate: normalizedEndDate || null,
      },
      recent: this.toCamelCase(recentResult.rows),
    };
  }

  // Production Downtime
  async createDowntime(downtime: any): Promise<any> {
    const now = getLocalISOString();
    const parsedStart = downtime.startTime ? new Date(downtime.startTime) : new Date();
    const startTime = Number.isNaN(parsedStart.getTime()) ? now : getLocalISOString(parsedStart);
    const result = await this.pool.query(`
      INSERT INTO production_downtime (
        line, reason, start_time, notes, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `, [
      downtime.line,
      downtime.reason,
      startTime,
      downtime.notes || null,
      now,
      now
    ]);

    return this.toCamelCase(result.rows[0]);
  }

  async getDowntimes(filters?: { line?: number; startDate?: string; endDate?: string }): Promise<any[]> {
    let query = 'SELECT * FROM production_downtime WHERE 1=1';
    const params: any[] = [];
    let paramCount = 1;

    if (filters?.line) {
      query += ` AND line = $${paramCount}`;
      params.push(filters.line);
      paramCount++;
    }
    if (filters?.startDate && filters?.endDate) {
      query += ` AND (
        (start_time >= $${paramCount} AND start_time <= $${paramCount + 1})
        OR (end_time IS NOT NULL AND end_time >= $${paramCount} AND end_time <= $${paramCount + 1})
        OR (start_time <= $${paramCount} AND (end_time IS NULL OR end_time >= $${paramCount}))
      )`;
      params.push(filters.startDate, filters.endDate);
      paramCount += 2;
    } else if (filters?.startDate) {
      query += ` AND (start_time >= $${paramCount} OR (end_time IS NOT NULL AND end_time >= $${paramCount}) OR end_time IS NULL)`;
      params.push(filters.startDate);
      paramCount++;
    } else if (filters?.endDate) {
      query += ` AND start_time <= $${paramCount}`;
      params.push(filters.endDate);
      paramCount++;
    }

    query += ' ORDER BY start_time DESC';
    console.log('getDowntimes query:', query, 'params:', params);

    const result = await this.pool.query(query, params);
    console.log('getDowntimes returned', result.rows.length, 'records');
    return this.toCamelCase(result.rows);
  }

  async endDowntime(id: number): Promise<any> {
    console.log('endDowntime called for ID:', id);
    const downtimeResult = await this.pool.query('SELECT * FROM production_downtime WHERE id = $1', [id]);
    if (downtimeResult.rows.length === 0) {
      console.error('Downtime record not found:', id);
      throw new Error('Downtime record not found');
    }

    const downtime = downtimeResult.rows[0];
    console.log('Found downtime record:', downtime);
    const now = new Date();
    const startTime = new Date(downtime.start_time);
    if (Number.isNaN(startTime.getTime())) {
      throw new Error('Downtime start time is invalid');
    }

    const durationMinutes = Math.max(0, Math.round((now.getTime() - startTime.getTime()) / 60000));
    console.log('Calculated duration:', durationMinutes, 'minutes');

    const result = await this.pool.query(`
      UPDATE production_downtime 
      SET end_time = $1, duration_minutes = $2, updated_at = $3
      WHERE id = $4
      RETURNING *
    `, [getLocalISOString(now), durationMinutes, getLocalISOString(now), id]);

    console.log('Updated downtime:', result.rows[0]);
    return this.toCamelCase(result.rows[0]);
  }

  // Production Dock Statuses
  async getProductionDockStatuses(): Promise<any[]> {
    const result = await this.pool.query('SELECT * FROM production_dock_statuses ORDER BY dock_number');
    return this.toCamelCase(result.rows);
  }

  async updateProductionDockStatus(dockNumber: number, updates: any): Promise<any> {
    const now = getLocalISOString();
    const fields = [];
    const values = [];
    let paramCount = 1;

    Object.keys(updates).forEach(key => {
      const snakeKey = key.replace(/([A-Z])/g, '_$1').toLowerCase();
      fields.push(`${snakeKey} = $${paramCount}`);
      values.push(updates[key]);
      paramCount++;
    });

    fields.push(`updated_at = $${paramCount}`);
    values.push(now);
    values.push(dockNumber);

    const query = `
      UPDATE production_dock_statuses 
      SET ${fields.join(', ')}
      WHERE dock_number = $${paramCount + 1}
      RETURNING *
    `;

    const result = await this.pool.query(query, values);
    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  // Production Dock Appointments
  async getProductionDockAppointments(date?: string): Promise<any[]> {
    let query = 'SELECT * FROM production_dock_appointments ORDER BY appointment_date, appointment_time';
    let params: any[] = [];
    
    if (date) {
      query = 'SELECT * FROM production_dock_appointments WHERE appointment_date = $1 ORDER BY appointment_time';
      params = [date];
    }
    
    const result = await this.pool.query(query, params);
    return this.toCamelCase(result.rows);
  }

  async createProductionDockAppointment(appointment: any): Promise<any> {
    const now = getLocalISOString();
    const result = await this.pool.query(`
      INSERT INTO production_dock_appointments (
        id, company, dock_number, type, commodity, pickup_number, 
        pallet_count, notes, appointment_date, appointment_time, 
        created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *
    `, [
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
    ]);
    return this.toCamelCase(result.rows[0]);
  }

  async updateProductionDockAppointment(id: string, updates: any): Promise<any> {
    const now = getLocalISOString();
    const fields = [];
    const values = [];
    let paramCount = 1;

    Object.keys(updates).forEach(key => {
      const snakeKey = key.replace(/([A-Z])/g, '_$1').toLowerCase();
      fields.push(`${snakeKey} = $${paramCount}`);
      values.push(updates[key]);
      paramCount++;
    });

    fields.push(`updated_at = $${paramCount}`);
    values.push(now);
    values.push(id);

    const query = `
      UPDATE production_dock_appointments 
      SET ${fields.join(', ')}
      WHERE id = $${paramCount + 1}
      RETURNING *
    `;

    const result = await this.pool.query(query, values);
    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  async deleteProductionDockAppointment(id: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM production_dock_appointments WHERE id = $1', [id]);
    return result.rowCount ? result.rowCount > 0 : false;
  }

  // Executive Authentication
  async verifyExecutivePin(pin: string): Promise<{ id: number; name: string; role: string } | null> {
    const result = await this.pool.query(
      'SELECT id, name, role FROM executives WHERE pin = $1 AND is_active = true',
      [pin]
    );
    return result.rows.length > 0 ? this.toCamelCase(result.rows[0]) : null;
  }

  async getExecutives(): Promise<any[]> {
    const result = await this.pool.query('SELECT id, name, is_active, created_at FROM executives ORDER BY name');
    return result.rows.map(row => this.toCamelCase(row));
  }

  // Session Management
  async createSession(userId: number): Promise<string> {
    const sessionToken = require('crypto').randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    await this.pool.query(`
      INSERT INTO sessions (user_id, session_token, expires_at)
      VALUES ($1, $2, $3)
    `, [userId, sessionToken, expiresAt]);

    return sessionToken;
  }

  async validateSession(sessionToken: string): Promise<{ id: number; name: string; role: string } | null> {
    const result = await this.pool.query(`
      SELECT e.id, e.name, e.role, s.expires_at
      FROM sessions s
      JOIN executives e ON e.id = s.user_id
      WHERE s.session_token = $1 AND e.is_active = true
    `, [sessionToken]);

    if (result.rows.length === 0) return null;

    const session = result.rows[0];

    // Check if expired
    if (new Date(session.expires_at) < new Date()) {
      await this.pool.query('DELETE FROM sessions WHERE session_token = $1', [sessionToken]);
      return null;
    }

    // Update last activity
    await this.pool.query('UPDATE sessions SET last_activity = NOW() WHERE session_token = $1', [sessionToken]);

    return this.toCamelCase(session);
  }

  async updateSessionActivity(sessionToken: string): Promise<void> {
    await this.pool.query('UPDATE sessions SET last_activity = NOW() WHERE session_token = $1', [sessionToken]);
  }

  async deleteSession(sessionToken: string): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE session_token = $1', [sessionToken]);
  }

  async cleanupExpiredSessions(): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE expires_at < NOW()');
  }

  async getActiveSessionUsers(): Promise<Array<{ id: number; name: string; role: string; lastActivity: string }>> {
    const result = await this.pool.query(`
      SELECT e.id, e.name, e.role, s.last_activity AS "lastActivity"
      FROM sessions s
      JOIN executives e ON e.id = s.user_id
      WHERE e.is_active = true AND s.expires_at > NOW()
      ORDER BY s.last_activity DESC
    `);

    return result.rows.map((row: any) => ({
      id: Number(row.id),
      name: String(row.name),
      role: String(row.role),
      lastActivity: String(row.lastActivity),
    }));
  }

  async seedExecutives(): Promise<any[]> {
    // Delete existing executives
    await this.pool.query('DELETE FROM executives');
    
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

    for (const exec of executives) {
      await this.pool.query(`
        INSERT INTO executives (name, pin, role, is_active)
        VALUES ($1, $2, $3, true)
      `, [exec.name, exec.pin, exec.role]);
    }
    
    console.log('✓ Force-seeded 13 users (10 executives + 3 managers)');
    return await this.getExecutives();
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
      const checkinResult = await this.pool.query(`
        INSERT INTO dock_checkins (
          inbound_outbound, company, driver_name, pickup_number, pallets, actual_pallets,
          commodity, forklift_driver, checker, plate_number, phone_number,
          door_id, status, status_start_time, load_start_time, load_end_time,
          total_minutes, created_at, updated_at, closed_at, client_request_id, has_appointment
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
        RETURNING id
      `, [
        type, company, `Driver ${i}`, `PU${10000 + i}`, pallets, pallets,
        commodity, operator, checker, `ABC${10000 + i}`, '555-0100',
        doorId, 'Open', checkinTime.toISOString(), checkinTime.toISOString(), closeTime.toISOString(),
        loadDuration, checkinTime.toISOString(), closeTime.toISOString(), closeTime.toISOString(),
        `seed-${i}-${Date.now()}`, false
      ]);
      
      const checkinId = checkinResult.rows[0].id;
      
      // Create corresponding dock events for this load (check-in and completion)
      // Event 1: Door assigned and loading started
      await this.pool.query(`
        INSERT INTO dock_events (door_id, checkin_id, old_status, new_status, event_time, elapsed_seconds, updated_by, note)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [doorId, checkinId, 'Open', 'Loading', checkinTime.toISOString(), 0, 'System', `${type} load started - ${company}`]);
      
      // Event 2: Load completed
      await this.pool.query(`
        INSERT INTO dock_events (door_id, checkin_id, old_status, new_status, event_time, elapsed_seconds, updated_by, note)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [doorId, checkinId, 'Loading', 'Open', closeTime.toISOString(), loadDuration * 60, 'System', `${type} load completed - ${pallets} pallets`]);
      
      if ((i + 1) % 50 === 0) {
        console.log(`   📦 Created ${i + 1}/${seedCount} loads with events...`);
      }
    }
    
    console.log(`✓ Seeded ${seedCount} completed loads with ${seedCount * 2} dock events`);
    console.log(`📅 Date range: ${startDate.toISOString()} to ${endDate.toISOString()}`);
    return { success: true, count: seedCount, events: seedCount * 2 };
  }

  // Executive Analytics - Chart Data
  async getExecutiveAnalytics(startDate?: string, endDate?: string): Promise<any> {
    const { start, end } = normalizeAnalyticsDateRange(startDate, endDate);

    // 1. Line Output - Cases per production line
    const lineOutputResult = await this.pool.query(`
      SELECT line, bag_size, completed_cases
      FROM work_orders
      WHERE completed_cases > 0
        AND status = 'Completed'
        AND updated_at >= $1 AND updated_at <= $2
    `, [start, end]);
    
    // Aggregate by line with bags calculation
    const lineAggregation: Record<number, { totalCases: number; totalBags: number }> = {};
    lineOutputResult.rows.forEach(row => {
      const line = row.line;
      if (!lineAggregation[line]) {
        lineAggregation[line] = { totalCases: 0, totalBags: 0 };
      }
      const cases = parseInt(row.completed_cases) || 0;
      const bagsPerCase = this.parseBagsPerCase(row.bag_size);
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
    const deliveriesResult = await this.pool.query(`
      SELECT 
        DATE(closed_at) as date,
        inbound_outbound as type,
        COUNT(*) as count,
        SUM(COALESCE(actual_pallets, pallets, 0)) as total_pallets
      FROM dock_checkins
      WHERE closed_at IS NOT NULL
        AND closed_at >= $1 AND closed_at <= $2
      GROUP BY DATE(closed_at), inbound_outbound
      ORDER BY date
    `, [start, end]);
    const deliveries = deliveriesResult.rows.map(row => ({
      date: row.date,
      inboundOutbound: row.type,
      count: parseInt(row.count),
      totalPallets: parseInt(row.total_pallets)
    }));

    // 3. Forklift Driver Performance
    let completedCheckinsResult = await this.pool.query(`
      SELECT
        COALESCE(
          NULLIF(BTRIM(c.forklift_driver), ''),
          (
            SELECT NULLIF(BTRIM(a.new_value), '')
            FROM checkin_audit_log a
            WHERE a.checkin_id = c.id
              AND a.field_name = 'forkliftDriver'
            ORDER BY a.changed_at DESC, a.id DESC
            LIMIT 1
          ),
          ''
        ) as forklift_driver,
        c.actual_pallets,
        c.pallets,
        c.total_minutes
      FROM dock_checkins c
      WHERE c.closed_at IS NOT NULL
        AND c.closed_at >= $1 AND c.closed_at <= $2
    `, [start, end]);

    if (completedCheckinsResult.rows.length === 0) {
      completedCheckinsResult = await this.pool.query(`
        SELECT
          COALESCE(
            NULLIF(BTRIM(c.forklift_driver), ''),
            (
              SELECT NULLIF(BTRIM(a.new_value), '')
              FROM checkin_audit_log a
              WHERE a.checkin_id = c.id
                AND a.field_name = 'forkliftDriver'
              ORDER BY a.changed_at DESC, a.id DESC
              LIMIT 1
            ),
            ''
          ) as forklift_driver,
          c.actual_pallets,
          c.pallets,
          COALESCE(c.total_minutes, 0) as total_minutes
        FROM dock_events e
        LEFT JOIN dock_checkins c ON c.id = e.checkin_id
        WHERE e.checkin_id IS NOT NULL
          AND e.new_status = 'Open'
          AND e.old_status IN ('Loading', 'Offload', 'Checked In')
          AND e.event_time >= $1 AND e.event_time <= $2
        GROUP BY e.checkin_id, c.id, c.forklift_driver, c.actual_pallets, c.pallets, c.total_minutes
      `, [start, end]);
    }
    
    const completedCheckins = this.toCamelCase(completedCheckinsResult.rows);
    const driverStats: Record<string, { loads: number; pallets: number; totalMinutes: number }> = {};
    
    completedCheckins.forEach((c: any) => {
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
    const laborCostsResult = await this.pool.query(`
      SELECT 
        DATE(timestamp) as date,
        AVG(shipping_receiving_labor_cost) as warehouse_cost,
        AVG(production_labor_cost) as production_cost,
        AVG(total_labor_cost) as total_cost
      FROM labor_snapshots
      WHERE timestamp >= $1 AND timestamp <= $2
      GROUP BY DATE(timestamp)
      ORDER BY date
    `, [start, end]);
    const laborCosts = laborCostsResult.rows.map(row => ({
      date: row.date,
      warehouseCost: parseFloat(row.warehouse_cost) || 0,
      productionCost: parseFloat(row.production_cost) || 0,
      totalCost: parseFloat(row.total_cost) || 0
    }));

    // 5. Pallets Flow (Received vs Shipped)
    const palletsFlowResult = await this.pool.query(`
      SELECT 
        DATE(closed_at) as date,
        SUM(CASE WHEN inbound_outbound = 'Inbound' AND COALESCE(actual_pallets, pallets, 0) BETWEEN 0 AND 200 THEN COALESCE(actual_pallets, pallets, 0) ELSE 0 END) as received,
        SUM(CASE WHEN inbound_outbound = 'Outbound' AND COALESCE(actual_pallets, pallets, 0) BETWEEN 0 AND 200 THEN COALESCE(actual_pallets, pallets, 0) ELSE 0 END) as shipped
      FROM dock_checkins
      WHERE closed_at IS NOT NULL
        AND closed_at >= $1 AND closed_at <= $2
      GROUP BY DATE(closed_at)
      ORDER BY date
    `, [start, end]);
    console.log('📦 Pallets Flow Raw Results:', palletsFlowResult.rows);
    const palletsFlow = palletsFlowResult.rows.map(row => ({
      date: row.date,
      received: parseInt(row.received) || 0,
      shipped: parseInt(row.shipped) || 0
    }));
    console.log('📦 Pallets Flow Mapped:', palletsFlow);

    // 6. Appointments vs Walk-ins
    const appointmentStatsResult = await this.pool.query(`
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN has_appointment = true THEN 1 ELSE 0 END) as with_appointment,
        SUM(CASE WHEN has_appointment = false OR has_appointment IS NULL THEN 1 ELSE 0 END) as walk_in
      FROM dock_checkins
      WHERE closed_at IS NOT NULL
        AND closed_at >= $1 AND closed_at <= $2
    `, [start, end]);
    
    const appointmentStats = appointmentStatsResult.rows[0];

    return {
      lineOutput,
      deliveries,
      driverPerformance,
      laborCosts,
      palletsFlow,
      appointmentStats: {
        total: parseInt(appointmentStats.total) || 0,
        withAppointment: parseInt(appointmentStats.with_appointment) || 0,
        walkIn: parseInt(appointmentStats.walk_in) || 0,
      }
    };
  }

  // ==================== MESSAGES ====================
  
  async createMessage(channel: string, senderName: string, messageText: string, priority: string): Promise<any> {
    const result = await this.pool.query(`
      INSERT INTO messages (channel, sender_name, message_text, priority, created_at, dismissed)
      VALUES ($1, $2, $3, $4, NOW(), false)
      RETURNING *
    `, [channel, senderName, messageText, priority]);
    return this.toCamelCase(result.rows[0]);
  }

  async getMessages(channel: string, limit: number = 50): Promise<any[]> {
    const result = await this.pool.query(`
      SELECT * FROM messages 
      WHERE channel = $1 AND dismissed = false AND session_id IS NULL
      ORDER BY created_at DESC 
      LIMIT $2
    `, [channel, limit]);
    return this.toCamelCase(result.rows).reverse(); // Reverse to show oldest first
  }

  async dismissMessage(id: number): Promise<void> {
    await this.pool.query(`
      UPDATE messages SET dismissed = true WHERE id = $1
    `, [id]);
  }

  async getLatestMessageId(channel: string): Promise<number> {
    const result = await this.pool.query(`
      SELECT MAX(id) as latest_id FROM messages WHERE channel = $1 AND dismissed = false AND session_id IS NULL
    `, [channel]);
    return parseInt(result.rows[0].latest_id) || 0;
  }

  async completeChat(channel: string, completedBy: string): Promise<any> {
    const client = await this.pool.connect();
    
    try {
      await client.query('BEGIN');
      
      // Get all active messages for this channel
      const activeMessages = await client.query(`
        SELECT * FROM messages WHERE channel = $1 AND session_id IS NULL
        ORDER BY created_at ASC
      `, [channel]);
      
      if (activeMessages.rows.length === 0) {
        await client.query('ROLLBACK');
        return { success: false, message: 'No active messages to complete' };
      }
      
      // Find the earliest message timestamp
      const startedAt = activeMessages.rows[0]?.created_at || new Date();
      
      // Create chat session
      const sessionResult = await client.query(`
        INSERT INTO chat_sessions (channel, started_at, completed_at, completed_by, message_count)
        VALUES ($1, $2, NOW(), $3, $4)
        RETURNING id
      `, [channel, startedAt, completedBy, activeMessages.rows.length]);
      
      const sessionId = sessionResult.rows[0].id;
      
      // Move all active messages to this session
      await client.query(`
        UPDATE messages SET session_id = $1 WHERE channel = $2 AND session_id IS NULL
      `, [sessionId, channel]);
      
      await client.query('COMMIT');
      
      return { 
        success: true, 
        sessionId, 
        messageCount: activeMessages.rows.length,
        startedAt,
        completedAt: new Date()
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getChatHistory(channel: string, limit: number = 10): Promise<any[]> {
    const result = await this.pool.query(`
      SELECT * FROM chat_sessions 
      WHERE channel = $1 
      ORDER BY completed_at DESC 
      LIMIT $2
    `, [channel, limit]);
    return this.toCamelCase(result.rows);
  }

  async getChatSessionMessages(sessionId: number): Promise<any[]> {
    const result = await this.pool.query(`
      SELECT * FROM messages 
      WHERE session_id = $1 
      ORDER BY created_at ASC
    `, [sessionId]);
    return this.toCamelCase(result.rows);
  }

  async getStorageBilling(): Promise<any> {
    const client = await this.pool.connect();
    try {
      await client.query('SET LOCAL statement_timeout = 8000');
      const result = await client.query(`
        WITH monthly_movements AS (
          SELECT
            DATE_TRUNC('month', closed_at) AS month,
            SUM(CASE WHEN inbound_outbound = 'Inbound' THEN COALESCE(actual_pallets, pallets, 0) ELSE 0 END) AS pallets_in,
            SUM(CASE WHEN inbound_outbound = 'Outbound' THEN COALESCE(actual_pallets, pallets, 0) ELSE 0 END) AS pallets_out
          FROM dock_checkins
          WHERE closed_at IS NOT NULL
            AND closed_at >= '2025-11-01'
            AND COALESCE(actual_pallets, pallets, 0) BETWEEN 1 AND 200
          GROUP BY DATE_TRUNC('month', closed_at)
        ),
        running_balance AS (
          SELECT
            month,
            pallets_in,
            pallets_out,
            SUM(pallets_in - pallets_out) OVER (ORDER BY month) AS balance
          FROM monthly_movements
        )
        SELECT
          TO_CHAR(month, 'YYYY-MM') AS month,
          TO_CHAR(month, 'Mon YYYY') AS month_label,
          pallets_in::INTEGER,
          pallets_out::INTEGER,
          GREATEST(balance::INTEGER, 0) AS balance,
          GREATEST(balance::INTEGER, 0) * 50 AS monthly_charge
        FROM running_balance
        ORDER BY month
      `);

      const rows = result.rows.map((r: any) => ({
        month: r.month,
        monthLabel: r.month_label,
        palletsIn: parseInt(r.pallets_in) || 0,
        palletsOut: parseInt(r.pallets_out) || 0,
        balance: parseInt(r.balance) || 0,
        monthlyCharge: parseInt(r.monthly_charge) || 0,
      }));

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
    } finally {
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}
