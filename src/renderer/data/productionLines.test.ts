import { strict as assert } from 'node:assert';
import { PRODUCTION_LINES, isProductionLineId, productionLineName } from '../../shared/productionLines';

assert.equal(PRODUCTION_LINES.find((line) => line.id === 10)?.name, 'Support Team');
assert.equal(productionLineName(10), 'Support Team');
assert.equal(productionLineName(1), 'Giro Line 1');
assert.equal(productionLineName(11), 'Cherry Line');
assert.equal(productionLineName(12), 'Kiwi Line');
assert.equal(isProductionLineId(11), true);
assert.equal(isProductionLineId(12), true);
assert.equal(isProductionLineId(13), false);
assert.equal(isProductionLineId(1.5), false);
assert.equal(productionLineName(null), 'Unassigned');
assert.equal(productionLineName(13), 'Unassigned');
console.log('PASS: Cherry and Kiwi lines are selectable and resolve in scan history');