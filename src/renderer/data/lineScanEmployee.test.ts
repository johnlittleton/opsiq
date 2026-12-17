import { strict as assert } from 'node:assert';
import type { DepartmentEmployee } from './departmentEmployees';
import { findLineScanEmployees } from './lineScanEmployee';

const employees: DepartmentEmployee[] = [
  { department: 'warehouse', employeeId: 'NJ196', employeeName: 'Erasmo Sanchez', badgeCode: 'WAREHOUSE196' },
  { department: 'production', employeeId: 'NJ172', employeeName: 'John Littleton', badgeCode: 'PROD172' },
  { department: 'qc', employeeId: 'QC1', employeeName: 'Quality Employee', badgeCode: '' },
  { department: 'production', employeeId: 'NJ196', employeeName: 'Another Employee', badgeCode: 'PROD196' },
];

for (const scannedCode of ['NJ196', ' warehouse196 ', 'Badge Erasmo Sanchez-NJ196', 'Erasmo Sanchez - nj196']) {
  const result = findLineScanEmployees(employees, scannedCode);
  assert.equal(result.some(employee => employee.employeeName === 'Erasmo Sanchez'), true);
}

for (const scannedCode of ['NJ172', ' prod172 ', 'Badge John Littleton-NJ172', 'John Littleton - nj172']) {
  assert.equal(findLineScanEmployees(employees, scannedCode)[0]?.employeeId, 'NJ172');
}
assert.equal(findLineScanEmployees(employees, 'NJ196').length, 2);
assert.equal(findLineScanEmployees(employees, 'Badge Erasmo Sanchez-NJ196').length, 1);
assert.equal(findLineScanEmployees(employees, 'Badge Quality Employee-QC1')[0]?.department, 'qc');
assert.equal(findLineScanEmployees(employees, 'UNKNOWN').length, 0);
assert.equal(findLineScanEmployees(employees, '').length, 0);
assert.equal(findLineScanEmployees(employees, 'Badge Invalid-').length, 0);

console.log('PASS: badges from all departments and ambiguous IDs handled');