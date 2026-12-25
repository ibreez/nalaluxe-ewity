import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EwityClient,
  inspectEwityCatalogueResponseShape,
} from '../ewityClient.js';
import { validateCataloguePageResponse } from '../ewityCatalogueSyncService.js';

test('inspectEwityCatalogueResponseShape summarizes platform-v1 full catalogue without pagination or data leakage', () => {
  const payload = {
    success: true,
    data: {
      categories: [
        {
          id: 'cat_1',
          name: 'Secret Category Name',
          products: [
            {
              id: 'p_1',
              name: 'Private Product Name',
              price: 999,
              customer_email: 'buyer@secret.test',
            },
          ],
        },
      ],
      products: [{ id: 'p_2', name: 'Another Private Product' }],
    },
  };
  const headers = new Headers({
    'content-type': 'application/json',
    authorization: 'Bearer ultra_secret_platform_token',
    'set-cookie': 'session=secret_cookie_value',
  });

  const shape = inspectEwityCatalogueResponseShape(payload, headers, 2);
  const serialized = JSON.stringify(shape);

  assert.deepEqual(shape.topLevelKeys, ['data', 'success']);
  assert.equal(shape.dataType, 'object');
  assert.deepEqual(shape.dataKeys, ['categories', 'products']);
  assert.equal(shape.dataArrayLength, null);
  assert.equal(shape.categoryCount, 1);
  assert.equal(shape.productCount, 1);
  assert.equal(shape.flattenedItemCount, 2);
  assert.deepEqual(shape.paginationCandidates, []);
  assert.deepEqual(shape.topLevelScalarPagination, {});
  assert.deepEqual(shape.paginationHeaders, {});

  assert.ok(!serialized.includes('ultra_secret_platform_token'));
  assert.ok(!serialized.includes('secret_cookie_value'));
  assert.ok(!serialized.includes('Secret Category Name'));
  assert.ok(!serialized.includes('Private Product Name'));
  assert.ok(!serialized.includes('buyer@secret.test'));
});

test('inspectEwityCatalogueResponseShape detects alternate pagination fields and allowlisted headers safely', () => {
  const payload = {
    data: {
      products: [{ id: 'p_1' }],
      meta: {
        current_page: 1,
        last_page: 3,
        total: 250,
        per_page: 100,
        has_more: true,
        next_page_url: 'https://api.ewitypos.com/secret?token=abc123',
        unexpected_secret: 'do_not_log_me',
      },
    },
    total: 250,
    last_page: 3,
  };
  const headers = new Headers({
    'x-total-count': '250',
    'x-total-pages': '3',
    link: '<https://api.ewitypos.com/catalogue?page=2&token=xyz>; rel="next"',
    'x-pagination': '{"total":250,"token":"secret"}',
  });

  const shape = inspectEwityCatalogueResponseShape(payload, headers, 1);
  const serialized = JSON.stringify(shape);

  assert.equal(shape.paginationCandidates.length, 1);
  assert.equal(shape.paginationCandidates[0].path, 'data.meta');
  assert.equal(shape.paginationCandidates[0].type, 'object');
  assert.deepEqual(shape.paginationCandidates[0].fields, {
    current_page: 1,
    has_more: true,
    last_page: 3,
    next_page_url: 'present',
    per_page: 100,
    total: 250,
  });
  assert.deepEqual(shape.topLevelScalarPagination, {
    last_page: 3,
    total: 250,
  });
  assert.deepEqual(shape.paginationHeaders, {
    link: { present: true, hasRelNext: true, hasRelLast: false },
    'x-pagination': 'present',
    'x-total-count': 250,
    'x-total-pages': 3,
  });

  assert.ok(!serialized.includes('abc123'));
  assert.ok(!serialized.includes('xyz'));
  assert.ok(!serialized.includes('do_not_log_me'));
  assert.ok(!serialized.includes('secret'));
});

test('getLocationCataloguePage logs sanitized diagnostics while preserving strict missing-pagination safety guard', async () => {
  const prevFetch = globalThis.fetch;
  const prevToken = process.env.EWITY_PLATFORM_TOKEN;
  const prevLoc = process.env.EWITY_ONLINE_LOCATION_ID;
  const prevMode = process.env.EWITY_SYNC_MODE;
  const prevInfo = console.info;
  const infoLogs: string[] = [];

  try {
    process.env.EWITY_PLATFORM_TOKEN = 'mock_diag_token_999';
    process.env.EWITY_ONLINE_LOCATION_ID = '2046';
    process.env.EWITY_SYNC_MODE = 'owner';

    console.info = (...args: unknown[]) => {
      infoLogs.push(args.map(String).join(' '));
    };

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            categories: [
              {
                id: 'c1',
                name: 'Cat One',
                products: [{ id: 'p1', name: 'Sensitive Item' }],
              },
            ],
            meta: { total: 11, last_page: 1 },
          },
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-total-count': '11',
          },
        }
      )) as typeof fetch;

    const client = new EwityClient();
    const page = await client.getLocationCataloguePage('2046', 1, 100);

    // Phase A must NOT change pagination parsing or weaken deactivation guard
    assert.equal(page.pagination, undefined);
    const validation = validateCataloguePageResponse(page, 1, 100, 0);
    assert.equal(validation.paginationComplete, false);
    assert.ok(/Missing pagination metadata/i.test(validation.reason || ''));

    // Single sanitized diagnostic line logged
    const diagLine = infoLogs.find((l) => l.includes('[EwityClient] Catalogue response shape'));
    assert.ok(diagLine, 'Expected diagnostic info log');
    assert.ok(diagLine.includes('"locationId":"2046"'));
    assert.ok(diagLine.includes('"path":"data.meta"'));
    assert.ok(diagLine.includes('"x-total-count":11'));
    assert.ok(!diagLine.includes('mock_diag_token_999'));
    assert.ok(!diagLine.includes('Sensitive Item'));
    assert.ok(!diagLine.includes('Cat One'));
  } finally {
    globalThis.fetch = prevFetch;
    console.info = prevInfo;
    if (prevToken === undefined) delete process.env.EWITY_PLATFORM_TOKEN;
    else process.env.EWITY_PLATFORM_TOKEN = prevToken;
    if (prevLoc === undefined) delete process.env.EWITY_ONLINE_LOCATION_ID;
    else process.env.EWITY_ONLINE_LOCATION_ID = prevLoc;
    if (prevMode === undefined) delete process.env.EWITY_SYNC_MODE;
    else process.env.EWITY_SYNC_MODE = prevMode;
  }
});
