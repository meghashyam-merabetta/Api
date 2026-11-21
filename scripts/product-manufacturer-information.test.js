import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Op, QueryTypes } from 'sequelize';
import { HttpError } from '../src/shared/errors.js';
import {
  createProductSchema,
  updateProductSchema,
} from '../src/admin/products/products.schema.js';
import {
  createVariableProductSchema,
  updateVariableProductSchema,
} from '../src/admin/variable-products/variable-products.schema.js';
import { createVariableProductHandlers } from '../src/admin/variable-products/variable-products.service.js';

const limits = {
  manufacturer_licence_no: 100,
  marketed_by_licence_no: 100,
  packer_name: 255,
  packer_gst_no: 100,
};
const newDetails = {
  manufacturer_licence_no: 'MFG-001',
  marketed_by_licence_no: 'MKT-002',
  packer_name: 'Care Products Pvt Ltd',
  packer_gst_no: '27ABCDE1234F1Z5',
};
const historical = {
  manufacturer_name: 'Maker',
  manufacturer_part_number: 'MPN-88412',
  marketed_by: 'Marketer',
  country_of_origin: 'India',
  imported_by: 'Importer',
};
const nullDetails = Object.fromEntries(Object.keys(limits).map((key) => [key, null]));
const variant = {
  sku: 'CUSTOM-X',
  attributes: { Size: 'X', 'Pack Type': 'Family Pack' },
  regular_price: 100,
  sale_price: 80,
  stock_quantity: 2,
};
const input = (type, details) => ({
  product_code: 'INFO',
  product_name: 'Product info',
  slug: 'product-info',
  product_type: type,
  details,
  ...(type === 'variable' ? { variants: [variant] } : {}),
});

// Execute the actual controller body with explicit in-memory dependencies. Strip
// imports only: never load app/config, credentials, database pools or storage clients.
const controllerSource = readFileSync(
  new URL('../src/admin/products/products.controller.js', import.meta.url),
  'utf8',
)
  .replace(/^import\s[\s\S]*?from\s+'[^']+';\r?\n/gm, '')
  .replace(/^export /gm, '');
assert.doesNotMatch(controllerSource, /^\s*import\b/m);
function fixture(type) {
  let state = { product: null, details: null, variants: [] };
  let active;
  let failDetails = false;
  const statements = [];
  const clone = (value) => structuredClone(value);
  const check = (transaction) =>
    assert.equal(transaction, active, 'same transaction used throughout');
  const sequelize = {
    async transaction(options, work) {
      if (typeof options === 'function') {
        work = options;
        options = {};
      }
      assert.equal(active, undefined);
      const before = clone(state);
      active = { ...options, LOCK: { UPDATE: 'UPDATE' } };
      try {
        return await work(active);
      } catch (error) {
        state = before;
        throw error;
      } finally {
        active = undefined;
      }
    },
    async query(raw, { replacements = {}, transaction } = {}) {
      check(transaction);
      const sql = raw.replace(/\s+/g, ' ').trim();
      statements.push({ sql, replacements: clone(replacements) });
      if (/^SET TRANSACTION READ ONLY|^LOCK TABLE public.product_variants/.test(sql))
        return [];
      if (/^INSERT INTO public.product_details/.test(sql)) {
        assert.ok(active && !active.readOnly);
        if (failDetails)
          throw Object.assign(new Error('details failure'), {
            parent: { code: '23514' },
          });
        state.details ??= { ...nullDetails };
        const supplied = Object.entries(replacements).filter(([key]) =>
          key.startsWith('d_'),
        );
        for (const [parameter, value] of supplied) {
          const key = parameter.slice(2);
          assert.ok(sql.includes(`${key} = EXCLUDED.${key}`));
          state.details[key] = value;
        }
        for (const key of Object.keys(limits)) {
          if (!Object.hasOwn(replacements, `d_${key}`))
            assert.ok(
              !sql.includes(`${key} = EXCLUDED.${key}`),
              'omitted fields are not updated',
            );
        }
        return [{ id: '1' }];
      }
      if (/^INSERT INTO public.products/.test(sql)) {
        assert.ok(active && !active.readOnly);
        state.product = { ...replacements, id: '42' };
        return [{ id: '42' }];
      }
      if (/^UPDATE public.products/.test(sql)) {
        assert.ok(active && !active.readOnly);
        Object.assign(state.product, replacements);
        return [{ id: '42' }];
      }
      if (/^SELECT \* FROM public.products/.test(sql)) return [clone(state.product)];
      if (sql.includes("(to_jsonb(d) - 'product_id') AS details"))
        return [{ ...clone(state.product), details: clone(state.details) }];
      if (sql.includes('FROM public.product_inventory')) return [];
      assert.fail(`Unexpected SQL: ${sql}`);
    },
  };
  const deps = {
    sequelize,
    Op,
    QueryTypes,
    HttpError,
    models: {
      productImage: {
        async findAll({ transaction }) {
          check(transaction);
          return [];
        },
      },
    },
    async validateReferences(_values, transaction) {
      check(transaction);
    },
    async audit(_req, _entity, _id, _before, _after, transaction) {
      check(transaction);
    },
    async catalogMutation(_req, _data, status, work) {
      return { status, body: { data: await sequelize.transaction(work) } };
    },
    sendMutation(res, result) {
      res.status(result.status).json(result.body);
    },
  };
  const controller = new Function(
    ...Object.keys(deps),
    `${controllerSource}\nreturn { createProduct, getProduct, updateProduct, productValues, saveDetails, getFullProduct };`,
  )(...Object.values(deps));
  const wrap = (value) => ({
    ...value,
    toJSON: () => clone(value),
    async update(changes, { transaction }) {
      check(transaction);
      Object.assign(value, changes);
    },
  });
  const variableHandlers = createVariableProductHandlers({
    ...deps,
    ...controller,
    Product: {
      async create(values, { transaction }) {
        check(transaction);
        state.product = { ...values, id: '42' };
        return wrap(state.product);
      },
      async findOne({ transaction }) {
        check(transaction);
        return state.product && wrap(state.product);
      },
    },
    ProductVariant: {
      async create(values, { transaction }) {
        check(transaction);
        const value = { ...values, id: '101' };
        state.variants.push(value);
        return wrap(value);
      },
      async findAll({ where, transaction }) {
        check(transaction);
        return state.variants
          .filter((row) => !where.sku || where.sku[Op.in].includes(row.sku))
          .map(wrap);
      },
    },
  });
  return {
    statements,
    failDetails() {
      failDetails = true;
    },
    async call(method, body) {
      const createSchema =
        type === 'simple' ? createProductSchema : createVariableProductSchema;
      const updateSchema =
        type === 'simple' ? updateProductSchema : updateVariableProductSchema;
      const req = {
        validated:
          method === 'get'
            ? undefined
            : (method === 'create' ? createSchema : updateSchema).parse(body),
        validatedParams: { productId: '42', id: '42' },
      };
      const res = {
        statusCode: 200,
        status(code) {
          this.statusCode = code;
          return this;
        },
        location() {
          return this;
        },
        json(body) {
          this.body = body;
          return this;
        },
      };
      const handler =
        type === 'simple' ? controller[`${method}Product`] : variableHandlers[method];
      await handler(req, res);
      return res;
    },
  };
}

for (const type of ['simple', 'variable']) {
  test(`${type}: POST and GET return all manufacturer fields separately from historical part numbers`, async () => {
    const f = fixture(type);
    const details = { ...historical, ...newDetails };
    const created = await f.call('create', input(type, details));
    assert.equal(created.statusCode, 201);
    assert.deepEqual(created.body.data.details, details);
    assert.deepEqual((await f.call('get')).body.data.details, details);
    if (type === 'variable')
      assert.deepEqual(created.body.data.variants[0].attributes, variant.attributes);
  });

  test(`${type}: PATCH changes only supplied details, supports null, and preserves omitted values`, async () => {
    const f = fixture(type);
    await f.call('create', input(type, { ...historical, ...newDetails }));
    let result = await f.call('update', {
      details: { packer_name: 'New Packer', manufacturer_licence_no: null },
    });
    const expected = {
      ...historical,
      ...newDetails,
      packer_name: 'New Packer',
      manufacturer_licence_no: null,
    };
    assert.deepEqual(result.body.data.details, expected);
    const variants = result.body.data.variants;
    result = await f.call('update', { product_name: 'Renamed' });
    assert.deepEqual(result.body.data.details, expected);
    assert.deepEqual(result.body.data.variants, variants);
    result = await f.call('update', { details: nullDetails });
    assert.deepEqual(result.body.data.details, { ...historical, ...nullDetails });
    assert.deepEqual((await f.call('get')).body.data.details, result.body.data.details);
  });

  test(`${type}: omitted fields stay null on create and are never copied from part numbers`, async () => {
    const f = fixture(type);
    const created = await f.call('create', input(type, historical));
    assert.deepEqual(created.body.data.details, { ...historical, ...nullDetails });
    const insert = f.statements.find((item) =>
      item.sql.startsWith('INSERT INTO public.product_details'),
    );
    for (const key of Object.keys(limits))
      assert.equal(Object.hasOwn(insert.replacements, `d_${key}`), false);
    const other = fixture(type);
    assert.deepEqual(
      (await other.call('create', input(type, nullDetails))).body.data.details,
      nullDetails,
    );
  });

  test(`${type}: detail write failures retain transaction rollback and error mapping`, async () => {
    const f = fixture(type);
    await f.call('create', input(type, { ...historical, ...newDetails }));
    f.failDetails();
    await assert.rejects(
      f.call('update', {
        product_name: 'Must roll back',
        details: { packer_name: 'Rejected' },
      }),
      (error) => error.status === 422,
    );
    const read = (await f.call('get')).body.data;
    assert.equal(read.product_name, 'Product info');
    assert.deepEqual(read.details, { ...historical, ...newDetails });
  });
}

test('both POST/PATCH schemas enforce nullable string limits, retain case and trim like existing details', () => {
  for (const [type, create, update] of [
    ['simple', createProductSchema, updateProductSchema],
    ['variable', createVariableProductSchema, updateVariableProductSchema],
  ]) {
    for (const [key, max] of Object.entries(limits)) {
      for (const schema of [create, update]) {
        const parse = (details) =>
          schema.safeParse(schema === create ? input(type, details) : { details });
        assert.equal(parse({ [key]: 'X'.repeat(max) }).success, true);
        for (const invalid of ['X'.repeat(max + 1), 123, true, [], {}])
          assert.equal(parse({ [key]: invalid }).success, false);
        assert.equal(parse({ [key]: null }).success, true);
        assert.equal(parse({ [key]: ' MiXeD Value ' }).data.details[key], 'MiXeD Value');
        assert.equal(parse({ [key]: '' }).data.details[key], '');
        assert.equal(Object.hasOwn(parse({}).data.details, key), false);
      }
    }
  }
});

test('prepared migration adds exactly four nullable VARCHAR columns with matching validation limits', () => {
  const sql = readFileSync(
    new URL('../sql/039-product-manufacturer-information.sql', import.meta.url),
    'utf8',
  ).replace(/^--.*$/gm, '');
  assert.match(sql, /ALTER TABLE public\.product_details/);
  assert.equal((sql.match(/ADD COLUMN IF NOT EXISTS/g) || []).length, 4);
  for (const [key, max] of Object.entries(limits))
    assert.ok(sql.includes(`${key} VARCHAR(${max})`));
  assert.doesNotMatch(
    sql,
    /\b(?:UPDATE|INSERT|DELETE|DROP|RENAME|DEFAULT)\b|NOT NULL|manufacturer_part_number/i,
  );
});
