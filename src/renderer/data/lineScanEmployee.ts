import type { DepartmentEmployee } from './departmentEmployees';

export function findLineScanEmployees(employees: DepartmentEmployee[], rawCode: string): DepartmentEmployee[] {
  const scannedCode = rawCode.trim().toUpperCase();
  if (!scannedCode) return [];

  const directMatches = employees.filter((employee) =>
    String(employee.badgeCode || '').trim().toUpperCase() === scannedCode
    || employee.employeeId.trim().toUpperCase() === scannedCode,
  );
  if (directMatches.length) return directMatches;

  const withoutPrefix = scannedCode.replace(/\s+/g, ' ').replace(/^badge\s+/i, '').trim();
  const separatorIndex = withoutPrefix.lastIndexOf('-');
  if (separatorIndex <= 0 || separatorIndex === withoutPrefix.length - 1) return [];

  const name = withoutPrefix.slice(0, separatorIndex).trim();
  const employeeId = withoutPrefix.slice(separatorIndex + 1).trim();
  const matches = employees.filter((employee) => employee.employeeId.trim().toUpperCase() === employeeId);
  const namedMatches = matches.filter((employee) => employee.employeeName.trim().toUpperCase() === name);
  return namedMatches.length ? namedMatches : matches;
}