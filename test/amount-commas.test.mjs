import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDollarsToCents, parsePercentToBps } from '../src/engine/quote-math.mjs';
test('comma used as a decimal mark is refused, never guessed', () => {
  for (const v of ['9,99', '12,5', '1.200,50', '1,20', '12,34,56', '-1,200.50x']) {
    assert.throws(() => parseDollarsToCents(v, { allowNegative: true }), RangeError, v);
  }
});
test('ordinary amounts are unchanged', () => {
  assert.equal(parseDollarsToCents('9.99'), 999);
  assert.equal(parseDollarsToCents('1,200.50'), 120050);
  assert.equal(parseDollarsToCents('$1,234,567'), 123456700);
  assert.equal(parseDollarsToCents('-1,200.50', { allowNegative: true }), -120050);
  assert.equal(parseDollarsToCents(' 120 '), 12000);
  assert.equal(parseDollarsToCents(12.5), 1250);
  assert.equal(parsePercentToBps('8%'), 800);
});
