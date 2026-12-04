import { HttpError } from '../../shared/errors.js';

const origin = 'https://shipment.xpressbees.com';
const { randomUUID } = await import('node:crypto');

// This client deliberately never retries mutations: a timeout may still have created a shipment.
export function createXpressbeesClient({ token = '', email = '', password = '', fetchImpl = fetch, logCall = async () => {} }) {
  if ((!email || !password) && (!token || /[\r\n]/.test(token)))
    throw new HttpError(503, 'Courier authorization is not configured.');
  let cachedToken = email && password ? '' : token;
  let loginInFlight;

  async function monitoredFetch(url, options) {
    const started = Date.now();
    const path = new URL(url).pathname.replace(/^\/api\/shipments2\/track\/[^/]+$/, '/api/shipments2/track/:awb');
    const event = { provider: 'xpressbees', providerRequestId: randomUUID(), endpoint: path, method: options.method };
    try {
      const response = await fetchImpl(url, options);
      let status;
      if (typeof response.clone === 'function') {
        try { const result = await response.clone().json(); status = result?.status === true ? 'success' : 'failed'; } catch { status = 'failed'; }
      }
      await logCall({ ...event, httpStatus: response.status, durationMs: Date.now() - started, providerStatus: status,
        ...(!response.ok || status === 'failed' ? { failure: 'provider_rejected' } : {}) });
      return response;
    } catch (error) {
      await logCall({ ...event, durationMs: Date.now() - started, failure: 'request_unconfirmed' });
      throw error;
    }
  }

  async function getToken() {
    if (cachedToken) return cachedToken;
    if (!email || !password) throw new HttpError(503, 'Courier login is not configured.');
    if (!loginInFlight) loginInFlight = (async () => {
      try {
        const response = await monitoredFetch(origin + '/api/users/login', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(15000), redirect: 'error',
        });
        const result = await response.json();
        const value = typeof result?.data === 'string' ? result.data : result?.data?.token ?? result?.token;
        if (!response.ok || result?.status !== true || typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value))
          throw Error('Invalid authentication response');
        cachedToken = value.trim();
        return cachedToken;
      } catch {
        throw new HttpError(502, 'Courier login failed or returned an unrecognized response.');
      }
    })().finally(() => { loginInFlight = undefined; });
    return loginInFlight;
  }

  async function request(path, body) {
    let response;
    const currentToken = await getToken();
    try {
      response = await monitoredFetch(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${currentToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15000),
        redirect: 'error',
      });
    } catch {
      throw new HttpError(502, 'Courier request could not be confirmed. Check the provider before retrying.');
    }
    if (response.status === 401 && email && password) {
      if (cachedToken === currentToken) cachedToken = '';
      // Retry reads once after refreshing; never replay a shipment mutation automatically.
      if (body === undefined) {
        const refreshed = await getToken();
        try {
          response = await monitoredFetch(origin + path, {
            method: 'GET', headers: { Authorization: `Bearer ${refreshed}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            signal: AbortSignal.timeout(15000), redirect: 'error',
          });
        } catch { throw new HttpError(502, 'Courier request could not be confirmed.'); }
      }
    }
    let result;
    try { result = await response.json(); } catch { throw new HttpError(502, 'Xpressbees returned an unreadable response (HTTP ' + response.status + ').'); }
    if (!response.ok || result?.status !== true) {
      const message = typeof result?.message === 'string' ? result.message : '';
      const topic = /warehouse|pickup location/i.test(message) ? ' Check the registered pickup warehouse.' :
        /pincode|pin code|serviceab/i.test(message) ? ' Check pickup and delivery pincode serviceability.' :
        /balance|wallet/i.test(message) ? ' Check the courier account balance.' : '';
      const bookingMessage = path === '/api/shipments2' && !/token|password|authorization|bearer/i.test(message)
        ? message.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 240) : '';
      throw new HttpError(502, 'Xpressbees rejected the request (HTTP ' + response.status + ').' +
        (bookingMessage ? ' ' + bookingMessage : '') + topic);
    }
    return result.data ?? null;
  }
  const awb = value => {
    if (typeof value !== 'string' || !/^[a-z0-9-]{1,60}$/i.test(value)) throw new HttpError(422, 'Invalid courier AWB.');
    return value;
  };
  return {
    prepare: getToken,
    createShipment: body => request('/api/shipments2', body),
    createReverseShipment: body => request('/api/ReverseShipments', body),
    track: value => request('/api/shipments2/track/' + encodeURIComponent(awb(value))),
    cancel: value => request('/api/shipments2/cancel', { awb: awb(value) }),
    manifest: values => {
      if (!Array.isArray(values) || !values.length || values.length > 100) throw new HttpError(422, 'Invalid AWB list.');
      return request('/api/shipments2/manifest', { awbs: values.map(awb) });
    },
    couriers: () => request('/api/courier'),
    serviceability: body => request('/api/courier/serviceability', body),
  };
}
