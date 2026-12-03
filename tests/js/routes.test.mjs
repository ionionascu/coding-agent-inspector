// Routes (assets/index.html): #/ is the list of sessions, #/graph/<session id> the visual view.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './harness.mjs';

const plain = v => JSON.parse(JSON.stringify(v));

test('the list is the default route', () => {
  const app = load();
  for (const hash of ['', '#', '#/', '#/graph/', '#/other']) assert.deepEqual(plain(app.parseRoute(hash)), { graph: false }, hash);
});

test('a graph route names its session, decoded', () => {
  const app = load();
  assert.deepEqual(plain(app.parseRoute('#/graph/abc-123')), { graph: true, sid: 'abc-123' });
  assert.deepEqual(plain(app.parseRoute('#/graph/a%20b%2Fc')), { graph: true, sid: 'a b/c' });
});

test('a session id that is not valid percent-encoding is kept as typed', () => {
  const app = load();
  assert.deepEqual(plain(app.parseRoute('#/graph/%E0')), { graph: true, sid: '%E0' });
  assert.deepEqual(plain(app.parseRoute('#/graph/50%')), { graph: true, sid: '50%' });
});

test('the page still starts when opened at a malformed graph address', () => {
  assert.doesNotThrow(() => load({ hash: '#/graph/%E0' }));
});
