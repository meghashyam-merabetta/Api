// Monetary values passed to this module are integer paise.
function integer(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`);
  return value;
}

// Allocate an order discount proportionally with largest remainders so it reconciles exactly.
export function allocateDiscount(lines, discountPaise) {
  integer(discountPaise, 'discount');
  const gross = lines.map((line) => integer(line, 'line amount'));
  const total = gross.reduce((sum, value) => sum + BigInt(value), 0n);
  if (BigInt(discountPaise) > total) throw new Error('Discount exceeds item total');
  if (!total) return gross.map(() => 0);
  const discount = BigInt(discountPaise);
  const allocations = gross.map((value, index) => {
    const weighted = BigInt(value) * discount;
    return { index, amount: weighted / total, remainder: weighted % total };
  });
  let remaining = discount - allocations.reduce((sum, item) => sum + item.amount, 0n);
  const sorted = [...allocations].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (const item of sorted) { if (!remaining) break; item.amount++; remaining--; }
  return allocations.map((item) => Number(item.amount));
}

// Rate is expressed in basis points (5% = 500), prices include tax.
export function inclusiveTax(grossPaise, rateBasisPoints, interstate) {
  integer(grossPaise, 'gross'); integer(rateBasisPoints, 'tax rate');
  if (rateBasisPoints > 10000 || typeof interstate !== 'boolean') throw new Error('Invalid tax parameters');
  const base = BigInt(grossPaise) * 10000n;
  const divisor = 10000n + BigInt(rateBasisPoints);
  const taxablePaise = Number((base + divisor / 2n) / divisor);
  const taxPaise = grossPaise - taxablePaise;
  const cgstPaise = interstate ? 0 : Math.floor(taxPaise / 2);
  return { taxablePaise, taxPaise, cgstPaise, sgstPaise: interstate ? 0 : taxPaise - cgstPaise, igstPaise: interstate ? taxPaise : 0 };
}
