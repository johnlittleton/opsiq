# OpsIQ - Quick Start Guide

## Prerequisites

### Required Software
1. **Node.js 18+** - [Download here](https://nodejs.org/)
2. **Git** - [Download here](https://git-scm.com/)

### Optional (for building from source)
If you encounter issues with `better-sqlite3` installation, you may need:
- **Visual Studio Build Tools 2022** with "Desktop development with C++" workload
- Alternatively, install Windows Build Tools:
  ```powershell
  npm install --global windows-build-tools
  ```

## Installation Steps

### 1. Install Dependencies
```powershell
cd "C:\path\to\OPSIQKPI"
npm install
```

**Note**: If npm install fails on `better-sqlite3`, the package will attempt to download prebuilt binaries. Ensure you have an internet connection.

### 2. Start Development Environment
```powershell
npm run dev
```

This command will:
- Start the backend server on http://localhost:3000
- Start the React dev server on http://localhost:5173
- Launch the Electron application
- All three processes run concurrently with hot-reload enabled

### 3. First-Time Setup
On first launch, the application will automatically:
- Create the SQLite database (`opsiq.db`)
- Seed all 39 dock doors
- Initialize the real-time server

## Usage

### Basic Operations

#### Schedule a Dispatch Dock-Door Request
1. In Dispatch Heads-Up, select **Request Dock Door**, select **Inbound** or **Outbound**, choose the door and delivery time, and enter the container and message.
2. Shipping & Receiving opens the floating request cloud on that door in Dock Dashboard. Both teams can reply in the conversation.
3. Select **Approve request**, enter the company and contact details, then **Approve & create appointment**.
4. Approval creates one appointment of the selected type in the existing scheduler and shows its confirmation number in the conversation. Older requests created before the type selector default to Inbound.
5. When the driver arrives, shipping clerks use the existing **Driver Check-In** screen. Approval does not check the driver in or change the door status.

To decline a pending request, Shipping & Receiving selects **Deny request**. After the denial saves, the conversation closes and that request is removed from the door's message cloud and active request count. The denied request, employee, time, and conversation remain available in **Dock Requests** for review; no appointment is created. **Cancel approval** only cancels entering appointment details and leaves the request pending.

Dispatch and Shipping & Receiving can edit pending or approved requests in the conversation. Approved edits update the linked appointment; separately changed appointments must be reviewed before editing. A door change does not move an already checked-in driver or update the live dock assignment. Request edits are recorded in the conversation.

Other appointment creation and check-in workflows are unchanged.

Dock Dashboard does not display the Dock Alerts overlay. Offline/blocked entries hide live elapsed timers and overdue tile badges; timers for active entries and historical records are unchanged.

#### Tin Cat Scans
Scanned Tin Cats automatically display in numerical barcode order (1, 2, 3, 10, 20), regardless of scanning order. History and printed reports use the same order. Original barcode numbers, scan times, and correction history are retained.

#### Line Scan
Select the production date and line, choose **Scan in / assign**, and scan an active labor kiosk employee's badge from any department. If a badge matches multiple employees, select the correct person. Moving someone to another line requires confirmation.

At the end of the run, select the same production date and line, choose **Scan out / end time**, and scan each employee's badge. For runs past midnight, keep the original production date selected. Scan History records start, move, and end events with their actual dates and times. **Print / Save PDF** includes the selected line's current employees and scan events for that production date.

#### Pallet Scanning and Inventory Tracking
Inventory Control has two tools: **Pallet Scanning** and **Inventory Tracking**.

Open **Pallet Scanning** to choose **Receiving**, **Shipping**, or **Inventory Tracking** using the navigation buttons. Each opens its own page. Each page has a **Pallet Scanning** button to return to the launch page, plus shortcuts to the other inventory pages. Receiving and Shipping are no longer modes on the same page; each starts with its own blank scan form.

- **Receive:** select a customer and cooler, enter the cases on this pallet and press Enter, then scan its barcode. Receiving saves automatically without clicking **Receive pallet**. You can also scan the barcode first, then enter its cases and press Enter. The pallet is received directly into the cooler; no lane or position scans are required. Customer and cooler stay selected for the next pallet, but cases must be entered for each pallet. Missing Coolers **1 through 8** are preconfigured automatically without replacing existing locations. Use **Add a cooler** on this screen to register additional cooler barcodes or numbers.
- **Ship:** scan the pallet barcode to display its customer, cooler, and available cases. Enter the cases to ship and the required sales order or pick ticket, then select **Confirm shipment**. Shipping only part of a pallet leaves its barcode in inventory with the remaining cases. Shipping the last cases removes it from on-hand stock, not from history. Barcode auto-submit selects the pallet but never confirms a shipment automatically.
- **Older pallets:** existing locations, timestamps, and history are retained. Missing case counts display **Cases not recorded**. Before shipping one of these pallets, count and enter its current cases. That count and shipment are recorded together; older history is not rewritten.
- **Inventory Tracking:** select a customer from the dropdown to see only that customer's current on-hand pallets, cases, and coolers. This page and its exports show current stock only, not receiving/shipping history. Customers remain selectable after all their pallets ship. Search, Excel export, and printing use the selected customer and search. Totals explicitly identify pallets with unknown case counts.
- **Receiving History** and **Shipping History** each have their own pages. Open them using their buttons on **Pallet Scanning**, or use the matching history button on the Receiving/Shipping scan page. Scan pages do not display history tables. Each history page includes its matching scans, customer/search filters, and Excel export/printing. Older scans are retained, including those beyond the latest 50-event feed.
- Duplicate receiving scans, invalid case quantities, and shipping more cases than remain are rejected. A failed save does not change inventory or history.

The former Inventory Dashboard and Inventory Auditor links are removed from the regular Inventory Control menu. Their stored data and existing routes are retained; FAC and production tracking are unchanged.

#### Container Forecast and Daily Dispatch Worksheet
- **Qty** counts actual unique container numbers, not pallets or cases. Add multiple numbers under one vessel using commas, semicolons, spaces, or new lines; Qty updates automatically and each container is saved separately.
- Choose **Slingshot** or **Outside** as the carrier type. The carrier name is retained separately. Existing records show **Unclassified** until edited rather than guessing their carrier type.
- In **Dispatch Heads-Up**, select **Daily Worksheet** in the top navigation to open the separate **Daily Dispatch Worksheet** page. Choose a schedule date and drop-off location there. The daily delivery total counts that day's deliveries, including completed records.
- **Loads due** uses Full Load Pickup LFD; **Empties due** uses Empty Return LFD, falling back to Empty Return Date. **Overdue** means before the selected date. Records marked **Done** are excluded from due and overdue lists.
- Click a due/overdue count or select a **Worksheet view** to see those containers. Choose **Sort by** and **Sort direction**; **Print Schedule** preserves that view and row order and includes the due/overdue totals.
- Use **Dispatched** when sent and **Done** when complete; completed records remain accessible through **History**. Delivery Order and TIR uploads remain attached to their individual container records.

#### Check In a Driver
1. Click "Driver Check-In" in the sidebar
2. Fill in all required fields:
   - Inbound/Outbound
   - Company name
   - Driver name
   - Pickup number
   - Pallets
   - Commodity
   - Forklift driver
   - Checker
   - Plate number
   - Phone number
   - Door number (1-39)
   - Initial status
3. Click "Check In Driver"
4. The selected door will immediately update on the Live Dock Board

#### Change Door Status
1. Go to "Live Dock Board"
2. Click on any door tile
3. Click one of the status buttons (Open, Offload, Loading, Blocked, Waiting, Parked)
4. The door updates immediately across all running instances

#### Clear a Door
1. Go to "Live Dock Board"
2. Click on an occupied door
3. Click "Clear Door"
4. Confirm the action
5. The door resets to "Open" status

#### View Dock History
1. Click "Dock History" in the sidebar
2. Use filters to narrow down results:
   - Start/End date
   - Specific door number
   - Status type
3. View detailed event log with elapsed times

#### Enter Production Data
1. Click "Production KPI" in the sidebar
2. Click "+ Add Entry"
3. Fill in the form:
   - Date
   - Shift (A or B)
   - Line number (1-6)
   - Labor hours
   - Labor rate
   - Pallets
   - Cases
   - Scrap cases
4. Click "Save Entry"
5. View updated KPI cards and charts

## Control Room Mode (Multi-Monitor Setup)

### Enable Multi-Instance Mode
Choose one of these methods:

**Method 1: Command Line Flag**
```powershell
.\OpsIQ.exe --multi --screen=dockboard
```

**Method 2: Environment Variable**
```powershell
$env:OPSIQ_MULTI_INSTANCE="true"
.\OpsIQ.exe
```

**Method 3: Settings File**
Create or edit `%APPDATA%/OpsIQ/settings.json`:
```json
{
  "allowMultiInstance": true
}
```

### Multi-Monitor Example
For a 3-monitor control room setup:

**Monitor 1 (Main Dock Board)**:
```powershell
.\OpsIQ.exe --multi --screen=dockboard --display=0 --x=0 --y=0 --w=1920 --h=1080
```

**Monitor 2 (Check-In Station)**:
```powershell
.\OpsIQ.exe --multi --screen=checkin --display=1 --x=1920 --y=0 --w=1920 --h=1080
```

**Monitor 3 (KPI Dashboard)**:
```powershell
.\OpsIQ.exe --multi --screen=shipping --display=2 --x=3840 --y=0 --w=1920 --h=1080
```

All instances will stay synchronized in real-time!

## Building for Production

### Build All Components
```powershell
npm run build
```

This compiles:
- React frontend → `dist/renderer/`
- Electron main process → `dist/electron/`
- Server code → `dist/server/`

### Create Windows Installer
```powershell
npm run dist:win
```

Output: `release/OpsIQ Setup {version}.exe`

The installer includes:
- Application files
- OpsIQ icon
- Desktop shortcut
- Start menu entry
- Uninstaller

## Troubleshooting

### Server Won't Start
**Error**: `Port 3000 already in use`

**Solution**: Kill the existing process or change the port:
```powershell
$env:PORT="3001"
npm run dev
```

### Database Locked
**Error**: `database is locked`

**Solution**: Close all OpsIQ instances and delete `opsiq.db`, then restart. The database will be recreated.

### Electron Won't Launch
**Error**: `Cannot find module 'electron'`

**Solution**: Reinstall dependencies:
```powershell
Remove-Item -Recurse -Force node_modules
npm install
```

### Missing Dependencies
**Error**: Various module not found errors

**Solution**: Ensure all dependencies installed:
```powershell
npm install
```

### Real-Time Updates Not Working
**Issue**: Changes in one instance don't appear in others

**Solution**:
1. Check server console for errors
2. Verify port 3000 is not blocked by firewall
3. Restart all instances

### Build Tools Required
**Error**: `gyp ERR! find VS`

**Solutions**:
1. **Option A**: The newer version of better-sqlite3 (v11+) should download prebuilt binaries automatically
2. **Option B**: Install Visual Studio Build Tools:
   - Download Visual Studio Installer
   - Select "Desktop development with C++"
   - Install
3. **Option C**: Use windows-build-tools:
   ```powershell
   npm install --global --production windows-build-tools
   ```

## Configuration

### Global Filters
Use the top header filters to:
- **Date**: Select any date to filter KPI data
- **Shift**: Choose Shift A, Shift B, or All Shifts

### Settings Page
Configure application behavior:
- Flash threshold (default: 15 minutes)
- Multi-instance mode
- Production line targets
- KPI thresholds
- Labor budget

## Keyboard Shortcuts

- `F12`: Open Developer Tools
- `Ctrl+R`: Reload window (development only)
- `Alt+F4`: Close window

## Data Location

### Development
- Database: `./opsiq.db` (project root)
- Logs: Console output

### Production
- Database: `%APPDATA%/OpsIQ/opsiq.db`
- Settings: `%APPDATA%/OpsIQ/settings.json`
- Logs: `%APPDATA%/OpsIQ/logs/`

## Support

For issues or questions:
1. Check the troubleshooting section above
2. Review the main README.md
3. Check the DEVELOPMENT_SUMMARY.md for technical details
4. Contact the development team

## Quick Reference

### Status Colors
- 🟢 **Green** = Open (available)
- 🔵 **Blue** = Offload (unloading)
- 🟡 **Yellow** = Loading (loading truck)
- ⚫ **Black** = Blocked (obstruction)
- 🟣 **Purple** = Waiting (driver waiting)
- 🔴 **Red** = Parked (long wait / problem)

### Timer Behavior
- Timers start when status changes
- Display format: HH:MM:SS
- Persist across restarts
- Flash when Waiting/Parked > threshold

### Real-Time Sync
- Updates broadcast to all instances immediately
- No manual refresh needed
- Auto-reconnect on network issues
- Full state sync on connection

---

**Ready to Go!** Run `npm run dev` and start managing your dock operations with OpsIQ! 🚀
