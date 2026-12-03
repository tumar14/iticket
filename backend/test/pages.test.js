import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

let server, base;
before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('pages are served with a strict CSP and no inline script or style', async () => {
  for (const path of ['/s/any-token', '/conductor', '/owner']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const html = await res.text();
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${path} has an inline script`);
    assert.ok(!/\sstyle=|<style/i.test(html), `${path} has inline style`);
  }
});

test('the conductor app shares the server fare engine and ships an offline worker', async () => {
  const fare = await fetch(`${base}/shared/fare.js`);
  assert.equal(fare.status, 200);
  assert.match(fare.headers.get('content-type'), /javascript/);
  assert.match(await fare.text(), /export function quoteFare/);
  for (const path of ['/sw.js', '/manifest.webmanifest', '/conductor.js', '/passenger.js', '/owner.js', '/setup.js', '/app.css']) {
    assert.equal((await fetch(base + path)).status, 200, path);
  }
});

test('source files and unknown paths are not served', async () => {
  assert.equal((await fetch(`${base}/src/auth.js`)).status, 404);
  assert.equal((await fetch(`${base}/package.json`)).status, 404);
  assert.equal((await fetch(`${base}/..%2fsrc%2fauth.js`)).status, 404);
});
