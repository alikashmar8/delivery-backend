import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, it } from 'vitest';

const load = createRequire(__filename);
const { start } = load('../../e2e-harness/p01-fixture.cjs');

type Seen = { method: string; url: string; key?: string; body: string };

// ADR-46: Google lookups through the compiled API against a local stand-in for Google.
describe('Maps proxy and delivery routes through the compiled API', () => {
  let f: Awaited<ReturnType<typeof start>>;
  let google: Server;
  const seen: Seen[] = [];
  let failNext = false;
  const session = randomUUID();

  beforeAll(async () => {
    google = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({
          method: req.method!,
          url: req.url!,
          key: req.headers['x-goog-api-key'] as string,
          body,
        });
        res.setHeader('Content-Type', 'application/json');
        if (failNext) {
          failNext = false;
          res.statusCode = 403;
          return res.end(
            JSON.stringify({ error: { message: 'echo test-server-key' } }),
          );
        }
        if (req.url!.startsWith('/v1/places:autocomplete'))
          return res.end(
            JSON.stringify({
              suggestions: [
                {
                  placePrediction: {
                    placeId: 'place-hamra',
                    structuredFormat: {
                      mainText: { text: 'Hamra Street' },
                      secondaryText: { text: 'Beirut, Lebanon' },
                    },
                  },
                },
              ],
            }),
          );
        if (req.url!.startsWith('/v1/places/'))
          return res.end(
            JSON.stringify({
              location: { latitude: 33.8961, longitude: 35.4823 },
              formattedAddress: 'Hamra Street, Beirut',
              // Google can omit types on a component.
              addressComponents: [
                { longText: 'Lebanon' },
                { longText: 'Beirut', types: ['locality'] },
              ],
            }),
          );
        if (req.url!.startsWith('/maps/api/geocode/json'))
          return res.end(
            JSON.stringify({
              status: 'OK',
              results: [
                {
                  formatted_address: 'Jounieh, Lebanon',
                  address_components: [
                    { long_name: 'Jounieh', types: ['locality'] },
                  ],
                },
              ],
            }),
          );
        if (req.url!.startsWith('/directions/v2:computeRoutes'))
          return res.end(
            JSON.stringify(
              JSON.parse(body).travelMode === 'TWO_WHEELER'
                ? { routes: [] }
                : {
                    routes: [
                      {
                        distanceMeters: 15234,
                        duration: '1260s',
                        polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' },
                      },
                    ],
                  },
            ),
          );
        res.statusCode = 404;
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) =>
      google.listen(0, '127.0.0.1', resolve),
    );
    const { port } = google.address() as { port: number };
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'test-server-key';
    process.env.GOOGLE_MAPS_BASE_URL = `http://127.0.0.1:${port}`;
    f = await start(0);
  });
  afterAll(async () => {
    await f?.close();
    google?.close();
    delete process.env.GOOGLE_MAPS_SERVER_API_KEY;
    delete process.env.GOOGLE_MAPS_BASE_URL;
  });

  const get = (route: string, token?: string) =>
    f.call(route, 'GET', undefined, token);

  it('suggests, resolves and reverse-geocodes addresses for signed-in users only', async () => {
    const query = `input=Hamra&sessionToken=${session}&language=ar&latitude=33.9&longitude=35.5`;
    assert.equal((await get(`/places/autocomplete?${query}`)).status, 401);
    assert.equal(
      (
        await get(
          `/places/autocomplete?input=H&sessionToken=${session}`,
          f.tokens.sender,
        )
      ).status,
      400,
    );
    assert.equal(
      (await get('/places/autocomplete?input=Hamra', f.tokens.sender)).status,
      400,
    );
    const suggestions = await get(
      `/places/autocomplete?${query}`,
      f.tokens.sender,
    );
    assert.equal(suggestions.status, 200);
    assert.deepEqual(suggestions.body.items, [
      {
        placeId: 'place-hamra',
        primaryText: 'Hamra Street',
        secondaryText: 'Beirut, Lebanon',
      },
    ]);
    const sent = JSON.parse(seen.at(-1)!.body);
    assert.equal(seen.at(-1)!.key, 'test-server-key');
    assert.deepEqual(sent.includedRegionCodes, ['lb']);
    assert.equal(sent.sessionToken, session);
    assert.equal(sent.languageCode, 'ar');

    const place = await get(
      `/places/place-hamra?sessionToken=${session}`,
      f.tokens.sender,
    );
    assert.deepEqual(place.body, {
      latitude: 33.8961,
      longitude: 35.4823,
      formattedAddress: 'Hamra Street, Beirut',
      city: 'Beirut',
    });
    const reverse = await get(
      '/places/reverse?latitude=33.98&longitude=35.62',
      f.tokens.sender,
    );
    assert.equal(reverse.body.city, 'Jounieh');
    assert.equal(
      (await get('/places/reverse?latitude=95&longitude=35', f.tokens.sender))
        .status,
      400,
    );
  });

  it('computes one route per delivery for permitted viewers only', async () => {
    const delivery = await f.createDelivery();
    const before = seen.length;
    assert.equal((await get(`/deliveries/${delivery.id}/route`)).status, 401);
    assert.equal(
      (await get(`/deliveries/${delivery.id}/route`, f.tokens.foreign)).status,
      404,
    );
    assert.equal(
      (await get(`/deliveries/${delivery.id}/route`, f.tokens.recipient))
        .status,
      404,
    );
    const first = await get(
      `/deliveries/${delivery.id}/route`,
      f.tokens.sender,
    );
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, {
      encodedPolyline: '_p~iF~ps|U_ulLnnqC',
      distanceMeters: 15234,
      durationSeconds: 1260,
    });
    const again = await get(`/deliveries/${delivery.id}/route`, f.tokens.admin);
    assert.deepEqual(again.body, first.body);
    const calls = seen.slice(before);
    // Two-wheeler, then the driving fallback; the second viewer reads the stored route.
    assert.deepEqual(
      calls.map((c) => JSON.parse(c.body).travelMode),
      ['TWO_WHEELER', 'DRIVE'],
    );
    for (const call of calls) {
      assert.ok(!call.body.includes(delivery.id));
      assert.ok(!call.url.includes(delivery.id));
    }
  });

  it('hides provider errors and bounds lookups per user', async () => {
    failNext = true;
    const failed = await get(
      `/places/autocomplete?input=Hamra&sessionToken=${session}`,
      f.tokens.member,
    );
    assert.equal(failed.status, 502);
    assert.ok(!JSON.stringify(failed.body).includes('test-server-key'));
    let status = 200;
    for (let i = 0; i < 61 && status === 200; i++)
      status = (
        await get(
          `/places/autocomplete?input=Hamra&sessionToken=${session}`,
          f.tokens.member,
        )
      ).status;
    assert.equal(status, 429);
  });
});
