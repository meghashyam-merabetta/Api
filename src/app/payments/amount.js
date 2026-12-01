import { HttpError } from '../../shared/errors.js';

export function paise(value) {
  const text = String(value);
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw new HttpError(422, 'Invalid amount');
  const [a, b = ''] = text.split('.');
  const n = Number(a) * 100 + Number(b.padEnd(2, '0'));
  if (!Number.isSafeInteger(n)) throw new HttpError(422, 'Invalid amount');
  return n;
}
