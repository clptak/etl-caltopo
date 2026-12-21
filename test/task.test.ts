import test from 'node:test';
import assert from 'node:assert';
import { SchemaType, DataFlowType } from '@tak-ps/etl';
import type { Static } from '@sinclair/typebox';
import type { Feature } from '@tak-ps/node-cot';
import CalTopo, { LOCATION_TTL } from '../lib/caltopo.js';
import { mock, CREDS } from './mock.js';

// task.ts calls Task.init() at module scope which requires an ETL environment. It is
// always a dead address, never one from the shell or .env: a call a test forgets to stub
// must fail rather than write to a real CloudTAK
process.env.ETL_API = 'http://127.0.0.1:9';
process.env.ETL_LAYER = '1';
process.env.ETL_TOKEN = 'etl.test-token';

const { default: Task } = await import('../task.js');

type JSONSchema = {
    properties: Record<string, JSONSchema>;
    anyOf: JSONSchema[];
    required: string[];
    default: unknown;
    enum: unknown[];
    minimum: number;
};

async function instance(): Promise<InstanceType<typeof Task>> {
    const task = await Task.init();
    assert.ok(task instanceof Task);
    return task;
}

async function inputSchema(flow: DataFlowType): Promise<JSONSchema> {
    const task = await instance();
    const schema: unknown = await task.schema(SchemaType.Input, flow);
    return schema as JSONSchema;
}

async function run(base: string, environment: Record<string, unknown>): Promise<Static<typeof Feature.InputFeatureCollection>> {
    const task = await instance();

    const layer = {
        id: 1,
        connection: 1,
        task: 'etl-caltopo-v5.14.1',
        incoming: { environment, ephemeral: {} }
    };

    // @ts-expect-error partial layer for testing
    task.fetchLayer = async () => layer;
    // @ts-expect-error private in base
    task.layer = layer;

    task.client = (verbose: boolean) => new CalTopo({ url: base, verbose });

    const submitted: Static<typeof Feature.InputFeatureCollection>[] = [];
    task.submit = async (fc: Static<typeof Feature.InputFeatureCollection>) => {
        submitted.push(fc);
        return true;
    };

    await task.control();

    assert.equal(submitted.length, 1);
    return submitted[0];
}

test('Input schema - Team Account carries credentials & optional SinceDelta', async () => {
    const schema = await inputSchema(DataFlowType.Incoming);

    const [map, team] = schema.properties.Source.anyOf;
    assert.deepEqual(Object.keys(map.properties), ['Mode', 'MapId']);
    assert.deepEqual(Object.keys(team.properties), ['Mode', 'AccountId', 'CredentialId', 'CredentialSecret', 'SinceDelta']);
    assert.deepEqual(team.required, ['Mode', 'AccountId', 'CredentialId', 'CredentialSecret']);
    assert.equal(team.properties.SinceDelta.minimum, 1);
});

test('fromLocations - current position, stale filter, callsign & course', async () => {
    const task = await instance();
    const now = Date.now();

    const features = task.fromLocations([
        // Track: last coordinate is the current position, 4th coord is time
        { id: 1, properties: { title: 'Unit 1', 'aircraft:heading': 89.6 }, geometry: { type: 'LineString', coordinates: [[-105, 39, 0, now - 60_000], [-104, 38, 10, now - 1000]] } },
        // Point with explicit updated, falls back to device for callsign
        { id: 'dev-2', properties: { device: 'Phone', updated: now - 5000, ttl: 60_000 }, geometry: { type: 'Point', coordinates: [-103, 37, 5, now - 5000] } },
        // Expired by its own ttl
        { id: 3, properties: { title: 'Old', updated: now - 120_000, ttl: 60_000 }, geometry: { type: 'Point', coordinates: [-102, 36] } },
        // Expired by the default ttl
        { id: 4, properties: { title: 'Older' }, geometry: { type: 'Point', coordinates: [-101, 35, 0, now - LOCATION_TTL - 1] } },
        // No usable geometry
        { id: 5, properties: { title: 'Nowhere' } },
    ]);

    assert.deepEqual(features.map((f) => f.id), ['caltopo-loc-1', 'caltopo-loc-dev-2']);

    assert.equal(features[0].properties.callsign, 'Unit 1');
    assert.equal(features[0].properties.type, 'a-f-G-U-C');
    assert.equal(features[0].properties.course, 90);
    assert.deepEqual(features[0].geometry.coordinates, [-104, 38, 10]);
    assert.equal(features[0].properties.time, new Date(now - 1000).toISOString());
    assert.equal(features[0].properties.stale, new Date(now - 1000 + LOCATION_TTL).toISOString());

    assert.equal(features[1].properties.callsign, 'Phone');
    assert.equal(features[1].properties.course, undefined);
    assert.equal(features[1].properties.stale, new Date(now + 55_000).toISOString());
});

function marker(id: string, color: unknown) {
    return { id, type: 'Feature' as const, properties: { title: id, class: 'Marker', creator: 'x', updated: 1, 'marker-color': color }, geometry: { type: 'Point' as const, coordinates: [-105, 39] } };
}

function shape(id: string, ring: number[][]) {
    return { id, type: 'Feature' as const, properties: { title: id, class: 'Shape', creator: 'x', updated: 1 }, geometry: { type: 'Polygon' as const, coordinates: [ring] } };
}

function feature(id: string, geometry: unknown) {
    return { id, type: 'Feature' as const, properties: { callsign: `Title ${id}`, archived: true }, geometry };
}

test('fromMap - marker colours with or without # become one #RRGGBB, others are left out', async () => {
    const task = await instance();

    const features = task.fromMap([marker('plain', 'ff0000'), marker('hashed', '#FFFFFF'), marker('named', 'red'), marker('none', null)] as never);
    assert.deepEqual(features.map((f) => f.properties['marker-color']), ['#FF0000', '#FFFFFF', undefined, undefined]);
    assert.deepEqual(features.map((f) => f.properties['marker-opacity']), [1, 1, undefined, undefined]);
    assert.ok(features.every((f) => f.properties.metadata?.['marker-color'] === undefined));
});

test('fromMap - open polygon rings are closed, polygons of under 3 points dropped', async () => {
    const task = await instance();

    const features = task.fromMap([
        shape('open', [[-105, 39, 0, 1], [-104, 39], [-104, 40], [-105.001, 39.001]]),
        shape('closed', [[-105, 39], [-104, 39], [-104, 40], [-105, 39]]),
        shape('line', [[-105, 39], [-104, 39]]),
    ] as never);

    assert.deepEqual(features.map((f) => f.id), ['open', 'closed']);
    assert.deepEqual((features[0].geometry as { coordinates: number[][][] }).coordinates[0], [[-105, 39, 0], [-104, 39], [-104, 40], [-105.001, 39.001], [-105, 39, 0]]);
    assert.equal((features[1].geometry as { coordinates: number[][][] }).coordinates[0].length, 4);
});

test('sendable - Features CloudTAK would reject are kept back and listed by name & reason', async () => {
    const { features, notSent } = await Task.sendable([
        feature('good', { type: 'Point', coordinates: [-105, 39] }),
        feature('open', { type: 'Polygon', coordinates: [[[-105, 39], [-104, 39], [-104, 40], [-105.00001, 39.00001]]] }),
    ] as never);

    assert.deepEqual(features.map((f) => f.id), ['good']);
    assert.equal(notSent.length, 1);
    assert.equal(notSent[0].id, 'open');
    assert.equal(notSent[0].title, 'Title open');
    assert.match(notSent[0].reason, /First and last coordinates/);
});

test('fromMap - folders become paths, markers styled, geometry-less objects dropped', async () => {
    const task = await instance();

    const features = task.fromMap([
        { id: 'folder-1', type: 'Feature', properties: { title: 'Team A', class: 'Folder', creator: 'x', updated: 1 } },
        { id: 'marker-1', type: 'Feature', properties: { title: 'Base', description: 'ICP', class: 'Marker', creator: 'x', updated: 1, 'marker-color': 'FF0000', folderId: 'folder-1' }, geometry: { type: 'Point', coordinates: [-105, 39, 0, 123] } },
        { id: 'line-1', type: 'Feature', properties: { title: 'Route', class: 'Shape', creator: 'x', updated: 1, stroke: '#00FF00', 'stroke-width': 3 }, geometry: { type: 'LineString', coordinates: [[-105, 39, 0, 1], [-104, 38, 0, 2]] } },
        { id: 'op-1', type: 'Feature', properties: { title: 'OP 1', class: 'OperationalPeriod', creator: 'x', updated: 1 } },
    ]);

    assert.deepEqual(features.map((f) => f.id), ['marker-1', 'line-1']);

    const [point, line] = features;
    assert.equal(point.path, '/Team A');
    assert.equal(point.properties.type, 'u-d-p');
    assert.equal(point.properties.callsign, 'Base');
    assert.equal(point.properties.remarks, 'ICP');
    assert.equal(point.properties['marker-color'], '#FF0000');
    assert.equal(point.properties['marker-opacity'], 1);
    assert.equal(point.properties.archived, true);
    assert.deepEqual(point.geometry.coordinates, [-105, 39, 0]);

    // No marker-symbol - a plain TAK point
    assert.equal(point.properties.icon, undefined);

    assert.equal(line.path, undefined);
    assert.equal(line.properties.stroke, '#00FF00');
    assert.equal(line.properties['stroke-width'], 3);
    assert.equal(line.properties.remarks, '');
    assert.deepEqual(line.geometry.coordinates, [[-105, 39, 0], [-104, 38, 0]]);
});

test('control - Team source without SinceDelta requests all locations', async () => {
    const api = await mock({
        locations: [{ id: 1, properties: { title: 'Unit 1' }, geometry: { type: 'Point', coordinates: [-105, 39, 0, Date.now()] } }]
    });

    try {
        const submitted = await run(api.base, {
            Source: { Mode: 'Team', AccountId: 'ACCT', ...CREDS },
            DEBUG: false
        });

        assert.equal(api.requests.length, 1);
        assert.deepEqual(api.requests[0].json, { bbox: [-180, -90, 180, 90], zoom: 8 });
        assert.deepEqual(submitted.features.map((f) => f.id), ['caltopo-loc-1']);
    } finally {
        await api.close();
    }
});

test('control - SinceDelta is sent as a ms epoch N seconds in the past', async () => {
    const api = await mock();

    try {
        const before = Date.now();
        const submitted = await run(api.base, {
            Source: { Mode: 'Team', AccountId: 'ACCT', ...CREDS, SinceDelta: 90 },
            DEBUG: false
        });
        const after = Date.now();

        assert.equal(api.requests.length, 1);
        const since = api.requests[0].json?.since;
        assert.ok(typeof since === 'number');
        assert.ok(since >= before - 90_000 && since <= after - 90_000, `since ${since} outside expected window`);
        assert.equal(submitted.features.length, 0);
    } finally {
        await api.close();
    }
});

test('control - Map source & legacy ShareId env fetch the public map', async () => {
    const api = await mock({
        map: [{ id: 'm', type: 'Feature', properties: { title: 'Marker', class: 'Marker', creator: 'x', updated: 1 }, geometry: { type: 'Point', coordinates: [1, 2] } }]
    });

    try {
        await run(api.base, { Source: { Mode: 'Map', MapId: 'SHARE1' }, DEBUG: false });
        const legacy = await run(api.base, { ShareId: 'SHARE2', DEBUG: false });

        assert.deepEqual(api.requests.map((r) => r.pathname), [
            '/api/v1/map/SHARE1/since/-500',
            '/api/v1/map/SHARE2/since/-500'
        ]);
        assert.deepEqual(legacy.features.map((f) => f.id), ['m']);
        assert.equal(legacy.features[0].properties.callsign, 'Marker');
    } finally {
        await api.close();
    }
});

type Fetched = { url: string, method: string, body: unknown };

type Current = { links?: unknown[], external_ids?: Record<string, string>, metadata?: Record<string, unknown> };

/**
 * Run the outgoing handler against a mock CalTopo & a stubbed CloudTAK
 * - current: the Event CloudTAK returns on GET, undefined makes the GET fail
 * - patch: false makes the PATCH fail
 */
async function outgoing(base: string, environment: Record<string, unknown>, records: unknown[], opts: { current?: Current, patch?: boolean } = {}) {
    const task = await instance();

    const layer = {
        id: 1,
        connection: 1,
        task: 'etl-caltopo-v5.16.0',
        outgoing: { environment, ephemeral: {}, subscriptions: ['event:create'] }
    };

    // @ts-expect-error partial layer for testing
    task.fetchLayer = async () => layer;
    // @ts-expect-error private in base
    task.layer = layer;

    task.client = (verbose: boolean) => new CalTopo({ url: base, verbose });

    const ephemerals: Record<string, unknown>[] = [];
    task.setEphemeral = async (ephem: Record<string, unknown>) => { ephemerals.push(ephem); };

    const fetched: Fetched[] = [];
    task.fetch = async (url: string, init: { method?: string, body?: string } = {}) => {
        const method = init.method ?? 'GET';
        fetched.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined });

        if (method === 'PATCH') {
            if (opts.patch === false) throw new Error('403 Forbidden');
            return {};
        }

        if (!opts.current) throw new Error('403 Forbidden');
        return { ...EVENT, links: opts.current.links ?? [], external_ids: opts.current.external_ids ?? {}, metadata: opts.current.metadata ?? EVENT.metadata };
    };

    await task.outgoing({ Records: records.map((body) => ({ body: JSON.stringify(body) })) } as never);

    return { fetched, ephemerals };
}

const EVENT = {
    id: 'evt-1',
    name: 'Lost Hiker',
    type: '10031000000000000000',
    remarks: 'Last seen at the trailhead',
    location: 'Bear Lake Trailhead, CO',
    links: [],
    external_ids: {},
    metadata: { caltopo_map: true },
    geometry: { type: 'Point' as const, coordinates: [-105.6, 40.3, 2900] }
};

const CREATE = { type: 'event', action: 'create', channels: [1], data: EVENT };

const OUTGOING = { AccountId: 'SVC1', TeamId: 'TEAM1', ...CREDS, MapMode: 'sar', MapSharing: 'SECRET', MapLayers: [{ layer: 'mbt' }], MarkerColor: 'FF0000', DEBUG: false };

test('Outgoing schema - Team Account, credentials & map defaults', async () => {
    const schema = await inputSchema(DataFlowType.Outgoing);

    assert.deepEqual(Object.keys(schema.properties), ['AccountId', 'TeamId', 'CredentialId', 'CredentialSecret', 'MapEvents', 'MapMode', 'MapSharing', 'MapLayers', 'MarkerColor', 'PLI', 'DEBUG']);
    assert.deepEqual(schema.required, ['MapEvents', 'MapMode', 'MapSharing', 'MapLayers', 'MarkerColor', 'DEBUG']);
    assert.equal(schema.properties.MapEvents.default, 'Flagged');
    assert.deepEqual(schema.properties.MapEvents.enum, ['Flagged', 'All']);
    assert.equal(schema.properties.MapMode.default, 'sar');
    assert.deepEqual(schema.properties.MapMode.enum, ['sar', 'cal']);
    assert.equal(schema.properties.MapSharing.default, 'SECRET');
    assert.deepEqual(schema.properties.MapSharing.enum, ['PRIVATE', 'SECRET', 'URL', 'PUBLIC']);
    assert.deepEqual(schema.properties.MapLayers.default, [{ layer: 'mbt' }]);
});

test('mapFromEvent - callsign titles the map & marker, remarks and location fill the description', async () => {
    const task = await instance();

    const map = task.mapFromEvent(EVENT, { ...OUTGOING, MapMode: 'cal', MapSharing: 'URL', MapLayers: [{ layer: 'mbh' }, { layer: 'imagery' }], MarkerColor: '#00FF00' } as never);

    assert.deepEqual(map.properties, {
        title: 'Lost Hiker',
        mode: 'cal',
        mapConfig: JSON.stringify({ activeLayers: [['mbh', 1], ['imagery', 1]] }),
        sharing: 'URL'
    });
    assert.equal(map.state.features.length, 1);
    assert.deepEqual(map.state.features[0].geometry, { type: 'Point', coordinates: [-105.6, 40.3] });
    assert.deepEqual(map.state.features[0].properties, {
        title: 'Lost Hiker',
        description: 'Last seen at the trailhead\n\nLocation: Bear Lake Trailhead, CO',
        'marker-symbol': 'point',
        'marker-color': '00FF00',
        'marker-size': '1'
    });

    const bare = task.mapFromEvent({ ...EVENT, remarks: '', location: '' }, OUTGOING as never);
    assert.equal(bare.state.features[0].properties.description, '');
});

test('outgoing - event:create creates a Team Map, files its ID under caltopo & links a shared Map', async () => {
    const api = await mock({ mapId: 'MAP1' });

    try {
        const res = await outgoing(api.base, OUTGOING, [CREATE], {
            current: { links: [{ name: 'Existing', url: 'https://example.com' }] }
        });

        assert.equal(api.requests.length, 1);
        assert.equal(api.requests[0].method, 'POST');
        assert.equal(api.requests[0].pathname, '/api/v1/acct/TEAM1/CollaborativeMap');
        const created = api.requests[0].json?.properties as Record<string, unknown>;
        assert.equal(created.title, 'Lost Hiker');
        assert.equal(created.sharing, 'SECRET');

        assert.deepEqual(res.fetched.map((f) => `${f.method} ${f.url}`), ['GET /api/core/event/evt-1', 'PATCH /api/core/event/evt-1']);
        assert.deepEqual(res.fetched[1].body, {
            external_id: { system: 'caltopo', value: 'MAP1' },
            links: [
                { name: 'Existing', url: 'https://example.com' },
                { name: 'CalTopo Map', url: `${api.base}/m/MAP1` }
            ]
        });
    } finally {
        await api.close();
    }
});

test('outgoing - URL & PUBLIC Maps are linked, a PRIVATE Map only files its ID', async () => {
    const api = await mock({ mapId: 'MAP2' });

    try {
        for (const sharing of ['URL', 'PUBLIC']) {
            const res = await outgoing(api.base, { ...OUTGOING, MapSharing: sharing }, [CREATE], { current: {} });
            assert.deepEqual(res.fetched[1].body, {
                external_id: { system: 'caltopo', value: 'MAP2' },
                links: [{ name: 'CalTopo Map', url: `${api.base}/m/MAP2` }]
            });
        }

        const res = await outgoing(api.base, { ...OUTGOING, MapSharing: 'PRIVATE' }, [CREATE], { current: {} });
        assert.deepEqual(res.fetched[1].body, { external_id: { system: 'caltopo', value: 'MAP2' } });

        assert.equal(api.requests.length, 3);
    } finally {
        await api.close();
    }
});

test('outgoing - an Event that already has a caltopo external ID never gets a second Map', async () => {
    const api = await mock();

    try {
        const res = await outgoing(api.base, OUTGOING, [CREATE], { current: { external_ids: { caltopo: 'OLD' } } });

        assert.equal(api.requests.length, 0);
        assert.deepEqual(res.fetched.map((f) => `${f.method} ${f.url}`), ['GET /api/core/event/evt-1']);
    } finally {
        await api.close();
    }
});

test('outgoing - only Events flagged caltopo_map get a map, unless MapEvents is All', async () => {
    const api = await mock({ mapId: 'MAP1' });

    try {
        // An incident or field team Event from another plugin
        for (const metadata of [{}, { caltopo_map: 'yes' }]) {
            const res = await outgoing(api.base, OUTGOING, [CREATE], { current: { metadata } });
            assert.equal(api.requests.length, 0);
            assert.deepEqual(res.fetched.map((f) => `${f.method} ${f.url}`), ['GET /api/core/event/evt-1']);
        }

        const all = await outgoing(api.base, { ...OUTGOING, MapEvents: 'All' }, [CREATE], { current: { metadata: {} } });
        assert.ok(api.requests.length > 0);
        assert.ok(all.fetched.some((f) => f.method === 'PATCH'));
    } finally {
        await api.close();
    }
});

test('outgoing - updates, deletes & other resources never create a map', async () => {
    const api = await mock();

    try {
        const res = await outgoing(api.base, OUTGOING, [
            { type: 'event', action: 'update', channels: [1], data: { ...EVENT, id: 'evt-2' } },
            { type: 'event', action: 'delete', channels: [1], data: { ...EVENT, id: 'evt-3' } },
            { type: 'board:event', action: 'create', channels: [1], data: { id: 'p', board: 'b', event: { ...EVENT, id: 'evt-4' } } },
            { type: 'feature', xml: '<event/>', geojson: { id: 'f', type: 'Feature', path: '/', properties: { callsign: 'x', type: 'a-f-G', how: 'm-g', time: '2026-01-01T00:00:00Z', start: '2026-01-01T00:00:00Z', stale: '2026-01-01T00:00:00Z', center: [0, 0] }, geometry: { type: 'Point', coordinates: [0, 0] } } }
        ], { current: {} });

        assert.equal(api.requests.length, 0);
        assert.equal(res.fetched.length, 0);
    } finally {
        await api.close();
    }
});

test('outgoing - an unreadable Event fails before a Map is created, a failed record never fails the Map', async () => {
    const api = await mock({ mapId: 'MAP3' });

    try {
        await assert.rejects(outgoing(api.base, OUTGOING, [CREATE]), /requires the event:read permission/);
        assert.equal(api.requests.length, 0);

        const res = await outgoing(api.base, OUTGOING, [CREATE], { current: {}, patch: false });
        assert.equal(api.requests.length, 1);
        assert.deepEqual(res.fetched.map((f) => f.method), ['GET', 'PATCH']);
    } finally {
        await api.close();
    }
});

/** A TAK client position as streamed to a feature:* subscribed Layer */
function position(callsign: string, props: Record<string, unknown> = {}) {
    return {
        type: 'feature',
        xml: '<event/>',
        geojson: {
            id: `ANDROID-${callsign}`,
            type: 'Feature',
            path: '/',
            properties: {
                callsign,
                type: 'a-f-G-U-C',
                how: 'm-g',
                time: new Date().toISOString(),
                start: new Date().toISOString(),
                stale: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
                center: [-105.6, 40.3],
                status: { battery: '88' },
                ...props
            },
            geometry: { type: 'Point', coordinates: [-105.6, 40.3, 2900] }
        }
    };
}

const PLI = {
    ConnectKeys: [
        { Name: 'Volunteers', ConnectKey: 'KEY-VOL', CallsignContains: ['CCSO-SAR'] },
        { Name: 'Sworn', ConnectKey: 'KEY-SWORN', CallsignContains: ['MCSO'] }
    ],
    Types: ['a-f-G'],
    DevicesOnly: true
};

test('Outgoing schema - a PLI only Layer needs no Team Account settings', async () => {
    const schema = await inputSchema(DataFlowType.Outgoing);

    assert.ok(schema.properties.PLI !== undefined);
    assert.deepEqual(schema.properties.PLI.properties.Types.default, ['a-f-G']);
    assert.equal(schema.properties.PLI.properties.DevicesOnly.default, true);
    assert.ok(!schema.required.includes('PLI'));
});

test('outgoing - feature positions are reported to the Connect Key of the matching rule', async () => {
    const api = await mock();

    try {
        const res = await outgoing(api.base, { PLI, DEBUG: false, MapMode: 'sar', MapSharing: 'SECRET', MapLayers: [{ layer: 'mbt' }], MarkerColor: 'FF0000' }, [
            position('CCSO-SAR 12'),
            position('MCSO Deputy 4'),
            position('Civilian 1'),
            position('CCSO-SAR Marker', { type: 'a-h-G' })
        ]);

        assert.deepEqual(api.requests.map((r) => [r.pathname, r.query]), [
            ['/api/v1/position/report/KEY-VOL', { id: 'CCSO-SAR 12', lat: '40.3', lng: '-105.6' }],
            ['/api/v1/position/report/KEY-SWORN', { id: 'MCSO Deputy 4', lat: '40.3', lng: '-105.6' }]
        ]);
        assert.equal(res.fetched.length, 0);
    } finally {
        await api.close();
    }
});

test('outgoing - a rejected position is logged and never fails the batch', async () => {
    const api = await mock();

    try {
        const pli = { ...PLI, ConnectKeys: [{ Name: 'Broken', ConnectKey: 'BADKEY', CallsignContains: [] }] };
        await outgoing(api.base, { ...OUTGOING, PLI: pli }, [position('CCSO-SAR 12'), position('CCSO-SAR 13')]);

        assert.equal(api.requests.length, 2);
    } finally {
        await api.close();
    }
});

test('outgoing - event:create without Team Account settings is skipped, not failed', async () => {
    const api = await mock();

    try {
        // A PLI only Layer is subscribed to event:create too, as CloudTAK subscribes every declared type
        const res = await outgoing(api.base, { PLI, MapMode: 'sar', MapSharing: 'SECRET', MapLayers: [{ layer: 'mbt' }], MarkerColor: 'FF0000', DEBUG: false }, [CREATE, position('CCSO-SAR 12')], { current: {} });

        assert.deepEqual(api.requests.map((r) => r.pathname), ['/api/v1/position/report/KEY-VOL']);
        assert.deepEqual(res.fetched, []);
    } finally {
        await api.close();
    }
});

test('control - Sync source dry runs each pair with signed map reads and never submits', async () => {
    const api = await mock({
        map: [
            { id: 'ct-1', type: 'Feature', properties: { class: 'Marker', title: 'From CalTopo' }, geometry: { type: 'Point', coordinates: [-111.65, 35.19] } },
            { id: 'folder-1', type: 'Feature', properties: { class: 'Folder', title: 'Tracks' } }
        ]
    });

    const logs: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };

    try {
        const task = await Task.init();
        const layer = {
            id: 1,
            connection: 1,
            task: 'etl-caltopo-v5.16.1',
            incoming: {
                environment: { Source: { Mode: 'Sync', ...CREDS, MissionToken: 'etl.profile', Pairs: [{ MapId: 'MAP1', MissionGuid: 'mission-1' }], DryRun: true }, DEBUG: true },
                ephemeral: {}
            }
        };

        // @ts-expect-error partial layer for testing
        task.fetchLayer = async () => layer;
        // @ts-expect-error private in base
        task.layer = layer;
        task.client = (verbose: boolean) => new CalTopo({ url: api.base, verbose });

        const read: string[] = [];
        task.missionReader = () => ({
            folders: async () => ({ names: new Map([['tak-1', 'Segments']]), ids: new Map([['tak-1', 'seg-folder']]) }),
            features: async (guid: string) => {
                read.push(guid);
                return [
                    { id: 'ct-1', properties: { callsign: 'From CalTopo' }, geometry: { type: 'Point', coordinates: [-111.65, 35.19] } },
                    { id: 'tak-1', properties: { callsign: 'Staging' }, geometry: { type: 'Point', coordinates: [-111.6, 35.2] } }
                ];
            }
        });

        let submitted = false;
        task.submit = async () => { submitted = true; return true; };
        const saved: Record<string, unknown>[] = [];
        task.setEphemeral = async (ephem: Record<string, unknown>) => { saved.push(structuredClone(ephem)); };

        await task.control();

        // A dry run saves only its status - no lock, no links
        assert.equal(saved.length, 1);
        assert.deepEqual(Object.keys(saved[0]), ['sync:status']);
        assert.equal((saved[0]['sync:status'] as { pairs: Array<{ dryRun: boolean }> }).pairs[0].dryRun, true);

        assert.deepEqual(read, ['mission-1']);
        assert.deepEqual(api.requests.map((r) => r.pathname), ['/api/v1/map/MAP1/since/0']);
        assert.equal(submitted, false);
        assert.ok(logs.some((l) => l.includes('dry run mission-1 -> MAP1: 2 Mission items, 2 CalTopo objects, 0 linked - folder 1, create 1, adopt 1')));
        assert.ok(logs.some((l) => l.includes('folder - Segments')));
        assert.ok(logs.some((l) => l.includes('create - Staging (tak-1) as Marker in Segments')));
    } finally {
        console.log = log;
        await api.close();
    }
});

/**
 * Run a writing Mission Sync against the mock CalTopo, carrying the Layer's ephemeral store
 * between runs like CloudTAK does
 */
async function syncRun(base: string, ephemeral: Record<string, unknown>, mission: unknown[], folders: Map<string, string>, mapId = 'MAP1', opts: { data?: number, submitted?: unknown[], appTracks?: Record<string, unknown>, seen?: Record<string, number>, dataSyncFails?: boolean, missionFails?: boolean, submissions?: Array<{ schema?: string, archive?: boolean, features: unknown[] }> } = {}) {
    const task = await Task.init();
    const layer = {
        id: 1,
        connection: 1,
        task: 'etl-caltopo-v5.16.1',
        incoming: {
            environment: { Source: { Mode: 'Sync', ...CREDS, MissionToken: 'etl.profile', Pairs: [{ MapId: mapId, MissionGuid: 'mission-1' }], DryRun: false, ...(opts.appTracks ? { AppTracks: opts.appTracks } : {}) }, DEBUG: false },
            ephemeral,
            data: opts.data ?? null
        },
        outgoing: { environment: {}, ephemeral: opts.seen ? { 'pli:seen': opts.seen } : {}, subscriptions: [] }
    };

    // @ts-expect-error partial layer for testing
    task.fetchLayer = async () => layer;
    // @ts-expect-error private in base
    task.layer = layer;
    task.client = (verbose: boolean) => new CalTopo({ url: base, verbose });
    task.missionReader = () => ({ folders: async () => ({ names: folders, ids: new Map() }), features: async () => { if (opts.missionFails) throw new Error('401 Invalid Token'); return mission as never; } });

    const saved: Record<string, unknown>[] = [];
    task.setEphemeral = async (ephem: Record<string, unknown>) => { saved.push(structuredClone(ephem)); };
    task.submit = async (fc: { schema?: string, features: unknown[] }, submitOpts?: { archive?: boolean }) => {
        if (fc.schema) opts.submissions?.push({ schema: fc.schema, archive: submitOpts?.archive, features: fc.features });
        else if (opts.dataSyncFails) throw new Error('Failed to post layer to ETL (400 - Submitted)');
        else opts.submitted?.push(...fc.features);
        return true;
    };

    await task.control();
    return saved;
}

test('control - Sync writes Folders before their objects, saves links & releases the lock', async () => {
    const api = await mock({ map: [{ id: 'skydio', type: 'Feature', properties: { class: 'Shape', title: 'Skydio Poly' }, geometry: { type: 'Point', coordinates: [-111, 35] } }] });

    const mission = [
        { id: 'seg-1', properties: { callsign: '01', stroke: '#00FF00' }, geometry: { type: 'Polygon', coordinates: [[[-111.6, 35.1], [-111.7, 35.1], [-111.7, 35.2], [-111.6, 35.1]]] } },
        { id: 'asg-1', properties: { callsign: 'ASSIGNMENT 01' }, geometry: { type: 'LineString', coordinates: [[-111.6, 35.1], [-111.7, 35.2]] } },
        { id: 'ipp', properties: { callsign: 'IPP' }, geometry: { type: 'Point', coordinates: [-111.65, 35.15] } }
    ];
    const folders = new Map([['seg-1', 'Segments'], ['asg-1', 'Assignments'], ['ipp', 'Assignments']]);

    try {
        const saved = await syncRun(api.base, {}, mission, folders);

        const writes = api.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, '<uuid>')}`);
        assert.deepEqual(writes, [
            'POST /api/v1/map/MAP1/Folder/<uuid>',
            'POST /api/v1/map/MAP1/Shape/seg-1',
            'POST /api/v1/map/MAP1/Assignment/asg-1',
            'POST /api/v1/map/MAP1/Marker/ipp'
        ]);

        const folder = api.requests.find((r) => r.pathname.includes('/Folder/'))!;
        const segment = api.requests.find((r) => r.pathname.endsWith('/Shape/seg-1'))!;
        assert.equal((folder.json!.properties as Record<string, unknown>).title, 'Segments');
        assert.equal((segment.json!.properties as Record<string, unknown>).folderId, folder.pathname.split('/').pop());
        assert.equal(segment.json!.id, 'seg-1');

        // Lock taken, then links saved with the lock released
        assert.equal(saved.length, 2);
        assert.notEqual(saved[0]['sync:lock'], undefined);
        assert.equal(saved[1]['sync:lock'], undefined);
        const links = (saved[1]['sync:MAP1:mission-1'] as { links: { tak: string, caltopo: string, origin: string }[] }).links;
        assert.deepEqual(links.map((l) => [l.tak, l.caltopo, l.origin]), [['seg-1', 'seg-1', 'tak'], ['asg-1', 'asg-1', 'tak'], ['ipp', 'ipp', 'tak']]);
    } finally {
        await api.close();
    }
});

test('control - a second Sync of an unchanged Mission writes nothing, an edit is one update', async () => {
    const mission = [{ id: 'seg-1', properties: { callsign: '01' }, geometry: { type: 'Point', coordinates: [-111.6, 35.1] } }];
    const first = await mock();

    let ephemeral: Record<string, unknown>;
    try {
        ephemeral = (await syncRun(first.base, {}, mission, new Map())).pop()!;
    } finally {
        await first.close();
    }

    // CalTopo now has the object the first run created
    const map = [{ id: 'seg-1', type: 'Feature', properties: { class: 'Marker', title: '01', description: '' }, geometry: { type: 'Point', coordinates: [-111.6, 35.1] } }];

    const second = await mock({ map });
    try {
        await syncRun(second.base, ephemeral, mission, new Map());
        assert.deepEqual(second.requests.filter((r) => r.method !== 'GET'), []);
    } finally {
        await second.close();
    }

    const third = await mock({ map });
    try {
        await syncRun(third.base, ephemeral, [{ ...mission[0], properties: { callsign: '01 (moved)' } }], new Map());
        assert.deepEqual(third.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.pathname}`), ['POST /api/v1/map/MAP1/Marker/seg-1']);
    } finally {
        await third.close();
    }
});

test('control - a held lock skips the run, a failed write is retried next run', async () => {
    const api = await mock();
    try {
        await syncRun(api.base, { 'sync:lock': Date.now() - 1000 }, [{ id: 'x', properties: { callsign: 'X' }, geometry: { type: 'Point', coordinates: [0, 0] } }], new Map());
        assert.deepEqual(api.requests, []);
    } finally {
        await api.close();
    }

    // A lock older than its TTL is ignored, and the READONLY Map rejects the write - no link
    // is saved, so the next run creates the object again
    const readonly = await mock();
    try {
        const saved = await syncRun(readonly.base, { 'sync:lock': Date.now() - 10 * 60 * 1000 }, [{ id: 'x', properties: { callsign: 'X' }, geometry: { type: 'Point', coordinates: [0, 0] } }], new Map(), 'READONLY');

        assert.deepEqual(readonly.requests.filter((r) => r.method !== 'GET').map((r) => r.pathname), ['/api/v1/map/READONLY/Marker/x']);
        const last = saved.pop()!;
        assert.deepEqual(last['sync:READONLY:mission-1'], { links: [] });

        // The failed write is in the pair's status for the plugin to show
        const status = last['sync:status'] as { at: string, pairs: Array<Record<string, unknown>> };
        assert.equal(typeof status.at, 'string');
        assert.equal(status.pairs.length, 1);
        assert.equal(typeof status.pairs[0].at, 'string');
        assert.deepEqual({ ...status.pairs[0], at: undefined }, {
            MapId: 'READONLY',
            MissionGuid: 'mission-1',
            at: undefined,
            ok: false,
            dryRun: false,
            mission: 1,
            caltopo: 0,
            linked: 0,
            plan: { create: 1 },
            applied: 0,
            failed: 1,
            toTak: 0,
            appTracks: 0,
            errors: ['TAK -> CalTopo: 1 writes failed - retried next run'],
        });
    } finally {
        await readonly.close();
    }
});

test('control - Sync status records a healthy pair, a dry run and an unreadable Map', async () => {
    const api = await mock({ map: [{ id: 'ct-1', type: 'Feature', properties: { class: 'Marker', title: 'Helispot' }, geometry: { type: 'Point', coordinates: [-111.6, 35.1] } }] });
    const mission = [{ id: 'tak-1', properties: { callsign: 'Staging' }, geometry: { type: 'Point', coordinates: [-111.5, 35.0] } }];

    try {
        const saved = await syncRun(api.base, {}, mission, new Map(), 'MAP1', { data: 7, submitted: [] });
        const pair = (saved.pop()!['sync:status'] as { pairs: Array<Record<string, unknown>> }).pairs[0];
        assert.equal(pair.ok, true);
        assert.deepEqual(pair.errors, []);
        assert.deepEqual([pair.mission, pair.caltopo, pair.applied, pair.failed, pair.linked, pair.toTak], [1, 1, 1, 0, 1, 1]);
        assert.deepEqual(pair.plan, { create: 1 });

        // A pair whose Mission can't be read is recorded but its links are left alone
        const broken = await syncRun(api.base, { 'sync:MAP1:mission-1': { links: [{ tak: 'a', caltopo: 'a', origin: 'tak' }] } }, mission, new Map(), 'MAP1', { missionFails: true });
        const last = broken.pop()!;
        const failedPair = (last['sync:status'] as { pairs: Array<Record<string, unknown>> }).pairs[0];
        assert.equal(failedPair.ok, false);
        assert.deepEqual(failedPair.errors, ['sync: 401 Invalid Token']);
        assert.equal((last['sync:MAP1:mission-1'] as { links: unknown[] }).links.length, 1);
    } finally {
        await api.close();
    }
});

test('control - Sync sends CalTopo objects to the Layer Data Sync, never what it created from TAK', async () => {
    const api = await mock({
        map: [
            { id: 'ct-marker', type: 'Feature', properties: { class: 'Marker', title: 'Helispot', description: '' }, geometry: { type: 'Point', coordinates: [-111.6, 35.1] } },
            { id: 'ct-asg', type: 'Feature', properties: { class: 'Assignment', number: 'A-02', description: '' }, geometry: { type: 'LineString', coordinates: [[-111.6, 35.1], [-111.7, 35.2]] } }
        ]
    });

    const mission = [{ id: 'tak-1', properties: { callsign: 'Staging' }, geometry: { type: 'Point', coordinates: [-111.5, 35.0] } }];

    try {
        const submitted: Array<{ id: string, properties: { callsign: string } }> = [];
        await syncRun(api.base, {}, mission, new Map(), 'MAP1', { data: 7, submitted: submitted });

        // tak-1 was created in CalTopo from TAK but the mock Map does not return it - CalTopo
        // objects are what goes back, with the Assignment labelled by its number
        assert.deepEqual(submitted.map((f) => [f.id, f.properties.callsign]), [['ct-marker', 'Helispot'], ['ct-asg', 'A-02']]);

        // Without a Data Sync nothing is submitted
        const none: unknown[] = [];
        await syncRun(api.base, {}, mission, new Map(), 'MAP1', { submitted: none });
        assert.deepEqual(none, []);
    } finally {
        await api.close();
    }
});

test('fromMap - a mapped CalTopo marker symbol becomes its TAK iconset icon & CoT type', async () => {
    const task = await instance();

    const [cp, plain] = task.fromMap([
        { id: 'cp-1', type: 'Feature', properties: { title: 'ICP', class: 'Marker', creator: 'x', updated: 1, 'marker-symbol': 'cp' }, geometry: { type: 'Point', coordinates: [-111.6, 35.1] } },
        { id: 'p-1', type: 'Feature', properties: { title: 'Spot', class: 'Marker', creator: 'x', updated: 1, 'marker-symbol': 'not-mapped' }, geometry: { type: 'Point', coordinates: [-111.6, 35.1] } },
    ]);

    assert.equal(cp.properties.type, 'a-f-G');
    assert.match(String(cp.properties.icon), /\/WildFire\/Incident Command Post\.png$/);

    assert.equal(plain.properties.type, 'u-d-p');
    assert.equal(plain.properties.icon, undefined);
});

test('control - Sync sends fresh App Tracks to the Connection as live positions, never into the Mission', async () => {
    const now = Date.now();
    const api = await mock({
        map: [
            { id: 'trk-1', type: 'Feature', properties: { class: 'AppTrack', title: 'Caltopo Guy' }, geometry: { type: 'LineString', coordinates: [[-111.684, 35.173, 2144, now - 30_000], [-111.6835, 35.1729, 2145, now - 5_000]] } },
            { id: 'trk-2', type: 'Feature', properties: { class: 'AppTrack', title: 'Also On ATAK' }, geometry: { type: 'LineString', coordinates: [[-111.6, 35.1, 2100, now - 5_000]] } },
            { id: 'trk-3', type: 'Feature', properties: { class: 'AppTrack', title: 'Went Home' }, geometry: { type: 'LineString', coordinates: [[-111.6, 35.1, 2100, now - 60 * 60_000]] } }
        ]
    });

    const appTracks = { MaxAge: 600, GroupName: 'White', Role: 'Team Member', CallsignLookup: [], NameFilter: [] };

    try {
        const submitted: unknown[] = [];
        const submissions: Array<{ schema?: string, archive?: boolean, features: Array<{ id: string, properties: { callsign: string } }> }> = [];
        await syncRun(api.base, {}, [], new Map(), 'MAP1', { data: 7, submitted, submissions, appTracks, seen: { 'also on atak': now - 60_000 } });

        // Not in the Data Sync batch
        assert.deepEqual(submitted, []);

        assert.equal(submissions.length, 1);
        assert.equal(submissions[0].schema, 'caltopo-app-tracks');
        assert.equal(submissions[0].archive, false);
        assert.deepEqual(submissions[0].features.map((f) => [f.id, f.properties.callsign]), [['caltopo-apptrack-trk-1', 'CALTOPO GUY']]);

        // A rejected Data Sync submission does not hold back the live positions
        const afterFailure: typeof submissions = [];
        await syncRun(api.base, {}, [], new Map(), 'MAP1', { data: 7, submissions: afterFailure, appTracks, dataSyncFails: true, seen: { 'also on atak': now - 60_000 } });
        assert.deepEqual(afterFailure.map((s) => s.features.length), [1]);

        // Without the AppTracks setting nothing is sent
        const none: typeof submissions = [];
        await syncRun(api.base, {}, [], new Map(), 'MAP1', { data: 7, submissions: none });
        assert.deepEqual(none, []);
    } finally {
        await api.close();
    }
});

test('outgoing - a forwarded TAK position records its callsign once per refresh window', async () => {
    const api = await mock();

    try {
        const res = await outgoing(api.base, { PLI, DEBUG: false, MapMode: 'sar', MapSharing: 'SECRET', MapLayers: [{ layer: 'mbt' }], MarkerColor: 'FF0000' }, [position('CCSO-SAR 12')]);

        assert.equal(res.ephemerals.length, 1);
        assert.deepEqual(Object.keys(res.ephemerals[0]['pli:seen'] as object), ['ccso-sar 12']);
    } finally {
        await api.close();
    }
});

test('fromMap - non colour fill & stroke values (a finished App Track) are dropped, colours kept', async () => {
    const task = await instance();

    const [track] = task.fromMap([
        { id: 'trk-1', type: 'Feature', properties: { title: 'Caltopo Guy', class: 'Shape', creator: 'x', updated: 1, fill: 'solid', stroke: '#f0f000', 'stroke-width': 2 }, geometry: { type: 'LineString', coordinates: [[-111.6, 35.1, 2100, 1], [-111.7, 35.2, 2100, 2]] } },
    ]);

    assert.equal(track.properties.fill, undefined);
    assert.equal(track.properties.stroke, '#f0f000');
});
