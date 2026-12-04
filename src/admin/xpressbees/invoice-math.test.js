import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateDiscount, inclusiveTax } from './invoice-math.js';
test('discount allocation reconciles exactly without favoring rounding loss', () => {
  assert.deepEqual(allocateDiscount([100,100,100], 2), [1,1,0]);
  assert.deepEqual(allocateDiscount([199,301], 100), [40,60]);
  assert.throws(() => allocateDiscount([100], 101));
});
test('inclusive tax splits and reconciles for intra and interstate transactions', () => {
  assert.deepEqual(inclusiveTax(40500, 500, false), { taxablePaise: 38571, taxPaise: 1929, cgstPaise: 964, sgstPaise: 965, igstPaise: 0 });
  assert.deepEqual(inclusiveTax(10500, 500, true), { taxablePaise: 10000, taxPaise: 500, cgstPaise: 0, sgstPaise: 0, igstPaise: 500 });
  assert.throws(() => inclusiveTax(-1, 500, false));
});
