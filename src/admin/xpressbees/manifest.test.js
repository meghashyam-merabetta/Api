import test from 'node:test';
import assert from 'node:assert/strict';
import { manifestReturn, manifestShipment } from './controller.js';
import { courierAdminRoutes } from './routes.js';

function fixture(fail = false) {
  let state = null, calls = 0, response;
  const db = { async query(sql) {
    if (sql.startsWith('SELECT state,awb FROM xpressbees_shipments')) return [{state:'booked',awb:'AWB123'}];
    if (sql.startsWith('SELECT state,response FROM courier_manifests')) return state ? [{state,response:{manifest:'ok'}}] : [];
    if (sql.startsWith('INSERT INTO courier_manifests')) { state='submitting'; return [{order_id:'MB12345678901'}]; }
    if (sql.includes("SET state='completed'")) { state='completed'; return []; }
    if (sql.includes("SET state='unknown'")) { state='unknown'; return []; }
    throw Error('Unexpected query');
  }};
  const provider = () => ({ async prepare() {}, async manifest(awbs) { calls++; assert.deepEqual(awbs,['AWB123']); if (fail) throw Error('Timeout'); return {manifest:'ok'}; } });
  const req={validatedParams:{id:'MB12345678901'}}, res={ json(data) { response=data; } };
  return {db,provider,req,res,getState:()=>state,getCalls:()=>calls,getResponse:()=>response};
}

test('manifest requests the booked AWB and repeated requests reuse recorded success', async () => {
  const f=fixture(); await manifestShipment(f.req,f.res,f); assert.equal(f.getState(),'completed'); assert.equal(f.getResponse().state,'completed');
  await manifestShipment(f.req,f.res,f); assert.equal(f.getCalls(),1);
});
test('uncertain manifest outcome is not submitted again', async () => {
  const f=fixture(true); await assert.rejects(manifestShipment(f.req,f.res,f), /unconfirmed/); assert.equal(f.getState(),'unknown');
  await assert.rejects(manifestShipment(f.req,f.res,f), /unconfirmed/); assert.equal(f.getCalls(),1);
});
test('manifest requires a booked shipment and an authenticated route', async () => {
  const req={validatedParams:{id:'MB12345678901'}};
  await assert.rejects(manifestShipment(req,{},{ db:{query:async()=>[]}, provider:()=>({}) }), /booked shipment/);
  const route=courierAdminRoutes.find(r=>r.path==='/orders/:id/shipment/manifest'); assert.ok(route); assert.notEqual(route.auth,false); assert.equal(route.schema.safeParse({unexpected:true}).success,false);
});

test('return manifest uses the reverse AWB and stores its own claim', async () => {
  const f = fixture();
  const queries = [];
  const db = { async query(sql, options) {
    queries.push(sql);
    if (sql.startsWith('SELECT status,reverse_awb')) return [{status:'pickup_booked', reverse_awb:'AWB123'}];
    assert.ok(sql.includes('courier_return_manifests'));
    return f.db.query(sql.replace('courier_return_manifests','courier_manifests'), options);
  }};
  await manifestReturn(f.req, f.res, {...f, db});
  await manifestReturn(f.req, f.res, {...f, db});
  assert.equal(f.getCalls(), 1);
  assert.equal(f.getResponse().state, 'completed');
});
