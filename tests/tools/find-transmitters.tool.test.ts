/**
 * @fileoverview Tests for `fcc_spectrum_find_transmitters` over the fixture index: the cold,
 * dangling, and malformed pointer states, every declared error reason on both surfaces,
 * coordinate and range validation, DMS and decimal inputs, blank optional inputs, unit
 * conversion, band filtering, cursor paging, the per-site frequency cap, zero-hit notices,
 * redaction, the antimeridian, the ASR registration-number rule, operating areas (location type
 * label, radius of operation, and the `location_type` filter with its paging and notice), the
 * required enrichment on the zero-result and under-cap pages, and `format()` parity with
 * registry text carrying CR/LF and `|`.
 * @module tests/tools/find-transmitters.tool.test
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { findTransmitters } from '@/mcp-server/tools/definitions/find-transmitters.tool.js';
import { POINTER_FILE, writePointer } from '@/services/uls/schema.js';
import {
  type ContractResult,
  contractText,
  dms,
  errorOf,
  expectCarries,
  expectDeclaredError,
  FIXTURE_GENERATION_ID,
  forgeCursor,
  formattedText,
  type PageEnrichment,
  releaseIndex,
  renderedText,
  successOf,
  useIndex,
} from '../fixtures/tool-harness.js';
import {
  AREA_SITES_WEEKLY,
  DATA_QUALITY_WEEKLY,
  QUIRKS_WEEKLY,
  sprawlingPagingWeekly,
} from '../fixtures/uls-fixtures.js';
import {
  buildFixtureIndex,
  type FixtureIndex,
  makeTempMirror,
  type TempMirror,
} from '../fixtures/uls-index.js';

/**
 * The `add` of every counter a definition creates, by counter name (one per module load, since
 * some cases load the definition afresh); each still records on the real counter.
 */
const counterAdds = vi.hoisted(() => new Map<string, Mock[]>());

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...actual,
    createCounter: (...args: Parameters<typeof actual.createCounter>) => {
      const counter = actual.createCounter(...args);
      const add = vi.fn(counter.add);
      counterAdds.set(args[0], [...(counterAdds.get(args[0]) ?? []), add]);
      return { add };
    },
  };
});

const WIDE_RADIUS_COUNTER = 'fcc_spectrum.find_transmitters.wide_radius';

/** Total added to the wide-radius counter so far, across every load of the definition. */
const wideRadiusCount = () =>
  (counterAdds.get(WIDE_RADIUS_COUNTER) ?? [])
    .flatMap((add) => add.mock.calls)
    .reduce((sum, [value]) => sum + Number(value), 0);
const WIDE_RADIUS_LOG = 'Transmitter search wider than 100 km';

type Output = Parameters<NonNullable<typeof findTransmitters.format>>[0];
type Site = Output['sites'][number];

interface SearchCenter {
  latitude: number;
  longitude: number;
  radiusKm: number;
}
type Page = Output & PageEnrichment & { searchCenter: SearchCenter };

const DATA_AS_OF = '2026-09-27T13:44:10Z';

/** Site 1 of USI 1001, filed at 47-36-22.3 N 122-19-55.6 W. */
const SEATTLE = { latitude: dms(47, 36, 22.3), longitude: dms(122, 19, 55.6, true) };
/** Site 1 of USI 1006 (status X). */
const PORTLAND = { latitude: dms(45, 30, 54.7), longitude: dms(122, 40, 42.2, true) };
/** Site 1 of USI 1003, an individual licensee. */
const SPOKANE = { latitude: dms(47, 39, 32), longitude: dms(117, 25, 33, true) };

const MARKET_HINT =
  'Market-area licenses (PCS, AWS, 700 MHz, 3.7 GHz) usually have no site records; call fcc_spectrum_search_frequencies with kind "market".';
const PATH_HINT =
  'Candidate receive frequencies come from the path transmitter. ULS does not tie a frequency to a specific path. Missing or shared receive locations and intermediate hops are excluded from path matching.';

const run = (input: Record<string, unknown>) => runToolContract(findTransmitters, input as never);
const page = (result: ContractResult) => successOf<Page>(result);
const siteIds = (sites: readonly Site[]) =>
  sites.map((site) => `${site.usi}:${site.locationNumber}`);

interface AdvertisedField {
  description?: string;
  maximum?: number;
  minimum?: number;
  type?: string;
}

/** The input schema `tools/list` advertises for a find_transmitters definition. */
const advertisedInput = (definition: { input: z.ZodType } = findTransmitters) =>
  z.toJSONSchema(definition.input, { io: 'input' }) as {
    properties: Record<string, AdvertisedField | undefined>;
  };

/**
 * Run `definition`'s handler directly under a mock context, returning the log lines it wrote
 * and how many times it added to the wide-radius counter.
 */
async function handlerTrace(definition: typeof findTransmitters, input: Record<string, unknown>) {
  const ctx = createMockContext({ errors: definition.errors });
  const before = wideRadiusCount();
  await definition.handler(definition.input.parse(input), ctx);
  return { logs: (ctx.log as MockContextLogger).calls, counted: wideRadiusCount() - before };
}

/**
 * find_transmitters and the tool harness from a fresh module graph loaded with
 * FCC_SPECTRUM_WIDE_RADIUS set to `value`. Parse the config as server setup does before
 * advertising or calling the tool.
 */
async function loadWithWideRadius(value: string) {
  vi.resetModules();
  vi.stubEnv('FCC_SPECTRUM_WIDE_RADIUS', value);
  const [{ findTransmitters: definition }, harness, config] = await Promise.all([
    import('@/mcp-server/tools/definitions/find-transmitters.tool.js'),
    import('../fixtures/tool-harness.js'),
    import('@/config/server-config.js'),
  ]);
  config.getServerConfig();
  vi.unstubAllEnvs();
  return { definition, harness };
}

describe('filed location classes', () => {
  let fixture: FixtureIndex;
  beforeAll(async () => {
    fixture = await buildFixtureIndex({
      groups: ['paging'],
      weekly: { paging: DATA_QUALITY_WEEKLY },
    });
  });
  beforeEach(async () => {
    await useIndex(fixture.mirrorDir, { services: ['paging'] });
  });
  afterAll(async () => {
    await releaseIndex();
    await fixture.dispose();
  });

  it('normalizes the filter and renders each selected class with all cursor pages', async () => {
    let cursor: string | undefined;
    const locations: number[] = [];
    do {
      const result = await run({
        latitude: 47,
        longitude: -122,
        location_class: ' t ',
        limit: 1,
        cursor,
      });
      const data = page(result);
      expect(data.appliedFilters.location_class).toBe('T');
      expect(data.totalCount).toBe(2);
      expect(data.sites[0]).toMatchObject({
        locationClassCode: 'T',
        locationClassLabel: 'Transmit Location',
      });
      expect(contractText(result)).toContain('T (Transmit Location)');
      expectCarries(formattedText(findTransmitters.format!(data)), data.sites);
      locations.push(...data.sites.map((site) => site.locationNumber));
      cursor = data.nextCursor;
    } while (cursor);
    expect(locations).toEqual([1, 2]);
  });

  it('keeps blank and unset populations and gives zero-hit class recovery', async () => {
    const base = { latitude: 47, longitude: -122 };
    expect(page(await run({ ...base, location_class: ' ' })).sites).toEqual(
      page(await run(base)).sites,
    );
    const empty = await run({ ...base, location_class: 'C' });
    expect(page(empty)).toMatchObject({ sites: [], totalCount: 0, truncated: false });
    expect(contractText(empty)).toContain('drop location_class');
    expect(errorOf(await run({ ...base, location_class: 'Z' })).code).toBe(
      JsonRpcErrorCode.InvalidParams,
    );
    expectDeclaredError(
      findTransmitters,
      await run({ ...base, location_class: 'T', cursor: 'bad' }),
      'invalid_cursor',
    );
  });
});

describe('index not available', () => {
  let cold: TempMirror;
  beforeAll(async () => {
    cold = await makeTempMirror('find-transmitters-cold');
  });
  afterAll(async () => {
    await releaseIndex();
    await cold.remove();
  });

  it.each([
    ['a plain search', SEATTLE],
    ['a search whose band is invalid', { ...SEATTLE, frequency_low: 152, frequency_high: 151 }],
    ['a search with an unknown service', { ...SEATTLE, radio_service: 'Q9' }],
  ])('fails %s on a cold index with index_not_ready before any other check', async (_l, input) => {
    await useIndex(cold.mirrorDir);
    const result = await run(input);
    const error = expectDeclaredError(findTransmitters, result, 'index_not_ready');
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe('No completed index generation is published yet.');
    expect(error.data?.retryable).toBe(false);
    expect(contractText(result)).toContain('not retryable');
    expect(Object.keys(result.structuredContent ?? {})).toEqual(['error']);
  });

  it('fails with index_not_ready when current.json names a missing generation', async () => {
    const dangling = await makeTempMirror('find-transmitters-dangling');
    try {
      await writePointer(dangling.mirrorDir, {
        file: 'fcc-uls-20990101T000000Z.db',
        publishedAt: '2026-09-29T20:00:00Z',
      });
      await useIndex(dangling.mirrorDir);
      expectDeclaredError(findTransmitters, await run(SEATTLE), 'index_not_ready');
    } finally {
      await releaseIndex();
      await dangling.remove();
    }
  });

  it('fails with index_not_ready when current.json is malformed', async () => {
    const malformed = await makeTempMirror('find-transmitters-malformed');
    try {
      await writeFile(join(malformed.mirrorDir, POINTER_FILE), '{"file": 42');
      await useIndex(malformed.mirrorDir);
      expectDeclaredError(findTransmitters, await run(SEATTLE), 'index_not_ready');
    } finally {
      await releaseIndex();
      await malformed.remove();
    }
  });
});

describe('warm index', () => {
  let fixture: FixtureIndex;
  beforeAll(async () => {
    fixture = await buildFixtureIndex();
  });
  beforeEach(async () => {
    await useIndex(fixture.mirrorDir);
  });
  afterAll(async () => {
    await releaseIndex();
    await fixture.dispose();
  });

  describe('declared errors', () => {
    it.each([
      [
        'frequency_high below frequency_low',
        { frequency_low: 152, frequency_high: 151 },
        'frequency_high (151 MHz) is below frequency_low (152 MHz).',
      ],
      [
        'frequency_high without frequency_low',
        { frequency_high: 152 },
        'frequency_high was given without frequency_low.',
      ],
      [
        'frequency_high with a blank frequency_low',
        { frequency_low: '', frequency_high: 152 },
        'frequency_high was given without frequency_low.',
      ],
      [
        'a band above 300 GHz',
        { frequency_low: 299, frequency_high: 301, unit: 'GHz' },
        'The band reaches above 300 GHz (300000 MHz), the top of the radio spectrum ULS licenses.',
      ],
      [
        'one frequency above 300 GHz',
        { frequency_low: 300_001 },
        'The band reaches above 300 GHz (300000 MHz), the top of the radio spectrum ULS licenses.',
      ],
    ])('fails invalid_frequency_range for %s', async (_label, band, message) => {
      const result = await run({ ...SEATTLE, ...band });
      const error = expectDeclaredError(findTransmitters, result, 'invalid_frequency_range');
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(message);
      expect(Object.keys(result.structuredContent ?? {})).toEqual(['error']);
    });

    it('accepts a band whose top is exactly 300 GHz', async () => {
      const result = page(
        await run({ ...SEATTLE, frequency_low: 299, frequency_high: 300, unit: 'GHz' }),
      );
      expect(result.appliedFilters).toMatchObject({
        frequency_low_mhz: 299_000,
        frequency_high_mhz: 300_000,
      });
      expect(result.sites).toEqual([]);
    });

    it('fails unknown_radio_service for a code neither the table nor the index holds', async () => {
      const error = expectDeclaredError(
        findTransmitters,
        await run({ ...SEATTLE, radio_service: ' q9 ' }),
        'unknown_radio_service',
      );
      expect(error.message).toBe('"Q9" is not a ULS radio service code.');
      expect(error.data?.radioService).toBe('Q9');
    });

    it('fails service_not_indexed for a known code no indexed group carries', async () => {
      const error = expectDeclaredError(
        findTransmitters,
        await run({ ...SEATTLE, radio_service: 'CL' }),
        'service_not_indexed',
      );
      expect(error.message).toBe(
        'Radio service CL (Cellular) is not in any service group this deployment indexes (paging, mdsitfs, amat).',
      );
      expect(error.data?.radioService).toBe('CL');
    });

    it.each([
      ['a cursor that does not decode', 'garbage'],
      ['a cursor from another generation', forgeCursor('20990101T000000Z', 't', 0, 1001, 1, 1)],
      ['a search_licenses cursor', forgeCursor(FIXTURE_GENERATION_ID, 'c', 'KZZ901', 1001)],
      ['a transmitter cursor missing a key', forgeCursor(FIXTURE_GENERATION_ID, 't', 0, 1001, 1)],
      [
        'a transmitter cursor with a string key',
        forgeCursor(FIXTURE_GENERATION_ID, 't', 0, '1001', 1, 1),
      ],
    ])('fails invalid_cursor for %s', async (_label, cursor) => {
      const result = await run({ ...SEATTLE, cursor });
      expectDeclaredError(findTransmitters, result, 'invalid_cursor');
      expect(Object.keys(result.structuredContent ?? {})).toEqual(['error']);
    });

    it('logs invalid_cursor at notice, as a caller-input rejection rather than a fault', () => {
      expect(
        findTransmitters.errors?.find((entry) => entry.reason === 'invalid_cursor')?.severity,
      ).toBe('notice');
    });

    it.each([
      ['DMS minutes of 61', { ...SEATTLE, latitude: '47-61-00 N' }],
      ['a DMS latitude with no hemisphere', { ...SEATTLE, latitude: '47-36-22.3' }],
      ['a latitude with a longitude hemisphere', { ...SEATTLE, latitude: '47-36-22.3 W' }],
      ['a longitude with a latitude hemisphere', { ...SEATTLE, longitude: '122-19-55.6 N' }],
      ['DMS seconds of 60', { ...SEATTLE, longitude: '122-19-60 W' }],
      ['latitude 90.5', { ...SEATTLE, latitude: 90.5 }],
      ['a DMS latitude past 90', { ...SEATTLE, latitude: '91-00-00 N' }],
      ['longitude -180.5', { ...SEATTLE, longitude: -180.5 }],
      ['a blank latitude', { ...SEATTLE, latitude: '' }],
      ['a missing longitude', { latitude: SEATTLE.latitude }],
      ['radius_km 0.05', { ...SEATTLE, radius_km: 0.05 }],
      ['radius_km 230.5', { ...SEATTLE, radius_km: 230.5 }],
      ['limit 0', { ...SEATTLE, limit: 0 }],
      ['a fractional limit', { ...SEATTLE, limit: 2.5 }],
      ['max_frequencies_per_site 0', { ...SEATTLE, max_frequencies_per_site: 0 }],
      ['status C, which keeps no site records', { ...SEATTLE, status: 'C' }],
      ['unit Hz', { ...SEATTLE, frequency_low: 152, unit: 'Hz' }],
      ['frequency 0', { ...SEATTLE, frequency_low: 0 }],
      ['a negative frequency', { ...SEATTLE, frequency_low: -152 }],
      ['a three-character service code', { ...SEATTLE, radio_service: 'ABC' }],
      ['a cursor with spaces', { ...SEATTLE, cursor: 'has space' }],
    ])('rejects %s with InvalidParams', async (_label, input) => {
      const error = errorOf(await run(input));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
    });

    it.each([
      ['an unknown code', 'Z'],
      ['a label in place of its code', 'Mobile'],
      ['two codes', 'F,M'],
      ['a number naming no code', 7],
    ])('rejects %s as location_type at that field, with InvalidParams', async (_label, value) => {
      const error = errorOf(await run({ ...SEATTLE, location_type: value }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.data?.issues).toEqual([expect.objectContaining({ path: ['location_type'] })]);
    });
  });

  describe('inputs', () => {
    it.each([
      ['dash DMS', '47-36-22.3 N', '122-19-55.6 W'],
      ['dash DMS with no space before the hemisphere', '47-36-22.3n', '122-19-55.6w'],
      ['degree-sign DMS', `47°36'22.3"N`, `122°19'55.6"W`],
      ['space-separated DMS', '47 36 22.3 N', '122 19 55.6 W'],
      ['decimal strings', String(SEATTLE.latitude), String(SEATTLE.longitude)],
      ['numbers', SEATTLE.latitude, SEATTLE.longitude],
    ])('reads %s as the same search center', async (_label, latitude, longitude) => {
      const result = page(await run({ latitude, longitude, radius_km: 1 }));
      expect(result.searchCenter).toEqual({ ...SEATTLE, radiusKm: 1 });
      expect(siteIds(result.sites)).toEqual(['1001:1', '1008:1']);
    });

    it('advertises coordinates as decimal-degree numbers only, though it still reads strings', () => {
      const { properties } = advertisedInput();
      expect(properties.latitude).toMatchObject({ type: 'number', minimum: -90, maximum: 90 });
      expect(properties.longitude).toMatchObject({ type: 'number', minimum: -180, maximum: 180 });
      const searchCenter = findTransmitters.enrichment?.searchCenter?.description;
      for (const text of [
        findTransmitters.description,
        properties.latitude?.description,
        properties.longitude?.description,
        searchCenter,
      ]) {
        expect(text).toBeDefined();
        expect(text).not.toMatch(/DMS|string|°|"-?\d/i);
      }
      for (const text of [properties.latitude?.description, properties.longitude?.description]) {
        expect(text).toContain('decimal degrees');
      }
      expect(findTransmitters.description).toContain('Coordinates are decimal degrees.');
    });

    it('reads blank optional inputs as unset', async () => {
      const input = {
        ...SEATTLE,
        frequency_low: '',
        frequency_high: ' ',
        unit: '',
        radio_service: '  ',
        location_type: ' ',
        status: '',
        cursor: '',
      };
      const parsed = findTransmitters.input.parse(input);
      expect(parsed).toMatchObject({
        unit: 'MHz',
        status: 'A',
        radius_km: 5,
        limit: 25,
        max_frequencies_per_site: 10,
      });
      for (const key of [
        'frequency_low',
        'frequency_high',
        'radio_service',
        'location_type',
        'cursor',
      ] as const) {
        expect(parsed[key]).toBeUndefined();
      }
      const result = page(await run(input));
      expect(result.appliedFilters).toEqual({ status: 'A', max_frequencies_per_site: 10 });
      expect(siteIds(result.sites)).toEqual(['1001:1', '1008:1']);
      expect(result.notice).toBeUndefined();
    });

    it('converts kHz to MHz and echoes the band in appliedFilters', async () => {
      const result = page(await run({ ...SEATTLE, frequency_low: 152_240, unit: 'khz' }));
      expect(result.appliedFilters).toEqual({
        frequency_low_mhz: 152.24,
        frequency_high_mhz: 152.24,
        status: 'A',
        max_frequencies_per_site: 10,
      });
      expect(siteIds(result.sites)).toEqual(['1001:1']);
    });

    it('converts GHz to MHz and lists only the frequencies inside the band', async () => {
      const result = page(
        await run({
          ...SEATTLE,
          radius_km: 50,
          frequency_low: 0.9,
          frequency_high: 1,
          unit: 'GHz',
        }),
      );
      expect(result.appliedFilters).toMatchObject({
        frequency_low_mhz: 900,
        frequency_high_mhz: 1000,
      });
      expect(siteIds(result.sites)).toEqual(['1008:1', '1001:2']);
      expect(result.sites.map((site) => site.frequencies.map((f) => f.frequencyMhz))).toEqual([
        [929.6125],
        [931.0125],
      ]);
    });

    it('counts only overlapping frequencies when a band is given', async () => {
      const result = page(await run({ ...SEATTLE, radius_km: 1, frequency_low: 454.1 }));
      expect(result.sites).toHaveLength(1);
      expect(result.sites[0]).toMatchObject({
        usi: '1001',
        frequencyCount: 1,
        frequenciesShown: 1,
        frequencies: [{ frequencyMhz: 454.1, stationClasses: ['FB'] }],
      });
    });

    it('filters by an index-observed service code the FCC table lacks', async () => {
      const result = page(await run({ ...SEATTLE, radius_km: 1, radio_service: 'zq' }));
      expect(result.appliedFilters).toEqual({
        radio_service: 'ZQ',
        status: 'A',
        max_frequencies_per_site: 10,
      });
      expect(result.sites).toEqual([
        expect.objectContaining({ usi: '1008', radioServiceCode: 'ZQ', radioServiceLabel: 'ZQ' }),
      ]);
    });
  });

  describe('paging', () => {
    it.each([
      [101, 51],
      [1000000, 1000000],
    ])(
      'composes dual clamps (%i, %i) with empty and complete pages',
      async (limit, max_frequencies_per_site) => {
        for (const center of [SEATTLE, { latitude: 0, longitude: 0 }]) {
          const baseline = page(await run({ ...center, limit: 100, max_frequencies_per_site: 50 }));
          const result = await run({ ...center, limit, max_frequencies_per_site });
          const actual = page(result);
          const { notice: _baselineNotice, ...expected } = baseline;
          const { notice: _actualNotice, ...bounded } = actual;
          expect(bounded).toEqual(expected);
          for (const fragment of [
            `limit ${limit} was clamped to 100`,
            `max_frequencies_per_site ${max_frequencies_per_site} was clamped to 50`,
          ]) {
            expect(actual.notice).toContain(fragment);
            expect(contractText(result)).toContain(fragment);
          }
          if (baseline.notice) expect(actual.notice).toContain(baseline.notice);
        }
      },
    );
    it('discloses truncation and follows the cursor through three pages', async () => {
      const input = { ...SEATTLE, radius_km: 50, limit: 1 };
      const first = await run(input);
      const one = page(first);
      const notice =
        'Showing 1 of 3 sites; pass nextCursor as cursor with the same inputs for the next page.';
      expect(one).toMatchObject({ totalCount: 3, truncated: true, shown: 1, cap: 1, notice });
      expect(one.nextCursor).toEqual(expect.any(String));
      const rendered = contractText(first);
      expect(rendered).toContain(`**nextCursor:** ${one.nextCursor}`);
      expect(rendered).toContain(`> ${notice}`);
      expect(rendered).toContain('**truncated:** true');

      const two = page(await run({ ...input, cursor: one.nextCursor }));
      expect(two).toMatchObject({ totalCount: 3, truncated: true, shown: 1 });
      expect(two.notice).toBe(
        'Showing 1 of 3 sites; pass nextCursor as cursor with the same inputs for the next page.',
      );
      const three = page(await run({ ...input, cursor: two.nextCursor }));
      expect(three).toMatchObject({ totalCount: 3, truncated: false, shown: 1, cap: 1 });
      expect(three.nextCursor).toBeUndefined();
      expect(three.notice).toBeUndefined();
      const all = [...one.sites, ...two.sites, ...three.sites];
      expect(siteIds(all)).toEqual(['1001:1', '1008:1', '1001:2']);
      const distances = all.map((s) => s.distanceKm);
      expect(distances).toEqual([...distances].sort((a, b) => a - b));
    });

    it('returns everything on one page when the limit covers it', async () => {
      const result = page(await run({ ...SEATTLE, radius_km: 50 }));
      expect(result).toMatchObject({ totalCount: 3, truncated: false, shown: 3, cap: 25 });
      expect(result.nextCursor).toBeUndefined();
    });
  });

  describe('per-site frequency cap', () => {
    it('lists the first frequencies and keeps the full count', async () => {
      const result = await run({ ...SEATTLE, radius_km: 1, max_frequencies_per_site: 1 });
      const structured = page(result);
      expect(structured.appliedFilters).toEqual({ status: 'A', max_frequencies_per_site: 1 });
      const [seattle] = structured.sites;
      expect(seattle).toMatchObject({
        usi: '1001',
        frequencyCount: 2,
        frequenciesShown: 1,
        frequencies: [{ frequencyMhz: 152.24 }],
      });
      expect(contractText(result).split('\n')).toContain('- **Frequencies:** 1 of 2 listed');
    });

    it('collapses a frequency filed on several modulation steps into one row', async () => {
      const [seattle] = page(await run({ ...SEATTLE, radius_km: 1 })).sites;
      expect(seattle?.frequencies[0]).toEqual({
        frequencyMhz: 152.24,
        bandwidthMhz: 0.016,
        stationClasses: ['FB2'],
        maxErpW: 300,
        emissions: ['11K2F3E', '16K0F3E'],
      });
      expect(seattle).toMatchObject({ frequencyCount: 2, frequenciesShown: 2 });
    });
  });

  describe('notices', () => {
    it('names the radius and status moves when nothing active is near Portland', async () => {
      const result = page(await run(PORTLAND));
      expect(result).toMatchObject({ totalCount: 0, shown: 0, sites: [] });
      expect(result.notice).toBe(
        `No FCC-licensed site within 5 km matches these filters; raise radius_km (max 230) or pass status "any". ${MARKET_HINT}`,
      );
    });

    it('finds the term-pending Portland site under status "any"', async () => {
      const result = page(await run({ ...PORTLAND, status: 'ANY' }));
      expect(result.appliedFilters).toEqual({ status: 'any', max_frequencies_per_site: 10 });
      expect(result.sites).toEqual([
        expect.objectContaining({ usi: '1006', licenseStatus: 'X', distanceKm: 0 }),
      ]);
    });

    it('offers no options when the radius is at its maximum and status is "any"', async () => {
      const result = page(await run({ latitude: 0, longitude: 0, radius_km: 230, status: 'any' }));
      expect(result.notice).toBe(
        `No FCC-licensed site within 230 km matches these filters. ${MARKET_HINT}`,
      );
    });

    it('still offers a wider radius at 100 km', async () => {
      const result = page(await run({ latitude: 0, longitude: 0, radius_km: 100, status: 'any' }));
      expect(result.notice).toBe(
        `No FCC-licensed site within 100 km matches these filters; raise radius_km (max 230). ${MARKET_HINT}`,
      );
    });

    it('lists every option for a band and service search with nothing on it', async () => {
      const result = page(
        await run({ ...SEATTLE, frequency_low: 500, frequency_high: 510, radio_service: 'CD' }),
      );
      expect(result.notice).toBe(
        `No FCC-licensed site within 5 km matches 500–510 MHz under these filters; raise radius_km (max 230), widen the band (lower frequency_low or raise frequency_high), drop radio_service, pass status "any", or call fcc_spectrum_search_frequencies to search by state. ${MARKET_HINT} ${PATH_HINT}`,
      );
    });

    it('suggests frequency_high for a single-frequency search with nothing on it', async () => {
      const result = page(await run({ ...SEATTLE, frequency_low: 500, status: 'any' }));
      expect(result.notice).toBe(
        `No FCC-licensed site within 5 km matches 500 MHz under these filters; raise radius_km (max 230), widen the band with frequency_high, or call fcc_spectrum_search_frequencies to search by state. ${MARKET_HINT} ${PATH_HINT}`,
      );
    });
  });

  describe('redaction', () => {
    it("withholds an individual licensee's name while redacting", async () => {
      const result = await run({ ...SPOKANE, radius_km: 1 });
      const [site] = page(result).sites;
      expect(site).toMatchObject({
        usi: '1003',
        callsign: 'KZZ903',
        licenseeName: null,
        licenseeRedacted: true,
        state: 'WA',
      });
      const rendered = contractText(result);
      expect(rendered.split('\n')).toContain(
        '- **Licensee:** Redacted (individual licensee) · **Redacted:** yes · **Lease:** no',
      );
      expect(rendered).not.toContain('Pat Q Example');
    });

    it("shows the individual's name with redaction off", async () => {
      await useIndex(fixture.mirrorDir, { redactIndividuals: false });
      const result = await run({ ...SPOKANE, radius_km: 1 });
      expect(page(result).sites[0]).toMatchObject({
        licenseeName: 'Pat Q Example',
        licenseeRedacted: false,
      });
      expect(contractText(result).split('\n')).toContain(
        '- **Licensee:** Pat Q Example · **Redacted:** no · **Lease:** no',
      );
    });
  });

  describe('the antimeridian', () => {
    it('finds a site across 180° from a center on the other side', async () => {
      const result = page(await run({ latitude: 52, longitude: 179.9, radius_km: 25 }));
      expect(result.sites).toEqual([
        expect.objectContaining({
          usi: '1009',
          callsign: 'KZZ909',
          latitude: 52,
          longitude: -179.8,
          frequencyCount: 1,
          frequencies: [{ frequencyMhz: 929.5, stationClasses: ['FB'], emissions: ['XYZ'] }],
        }),
      ]);
      expect(result.sites[0]?.distanceKm).toBeGreaterThan(20);
      expect(result.sites[0]?.distanceKm).toBeLessThan(25);
    });

    it('leaves it out when the radius stops short', async () => {
      const result = page(await run({ latitude: 52, longitude: 179.9, radius_km: 20 }));
      expect(result.sites).toEqual([]);
      expect(result.totalCount).toBe(0);
    });
  });

  describe('enrichment contract (runToolContract)', () => {
    it('carries every required field and the notice on the zero-result page', async () => {
      const result = await run(PORTLAND);
      const structured = page(result);
      expect(structured).toMatchObject({
        sites: [],
        dataAsOf: DATA_AS_OF,
        totalCount: 0,
        truncated: false,
        shown: 0,
        cap: 25,
        searchCenter: { ...PORTLAND, radiusKm: 5 },
        appliedFilters: { status: 'A', max_frequencies_per_site: 10 },
      });
      expect(structured.nextCursor).toBeUndefined();
      const rendered = contractText(result);
      expect(rendered).toContain('No sites matched.');
      expect(rendered).toContain(`**dataAsOf:** \`${DATA_AS_OF}\``);
      expect(rendered).toContain(
        `**Search center:** ${PORTLAND.latitude}, ${PORTLAND.longitude} · radius 5 km`,
      );
      expect(rendered).toContain('**Applied filters:** status="A" · max_frequencies_per_site=10');
      expect(rendered).toContain('**0 total**');
      expect(rendered).toContain(`> ${structured.notice}`);
    });

    it('carries every site field on an under-cap page, with no notice or cursor', async () => {
      const result = await run({ ...SEATTLE, radius_km: 1 });
      const structured = page(result);
      expect(structured).toMatchObject({
        dataAsOf: DATA_AS_OF,
        totalCount: 2,
        truncated: false,
        shown: 2,
        cap: 25,
        searchCenter: { ...SEATTLE, radiusKm: 1 },
        appliedFilters: { status: 'A', max_frequencies_per_site: 10 },
      });
      expect(structured.notice).toBeUndefined();
      expect(structured.nextCursor).toBeUndefined();
      expect(siteIds(structured.sites)).toEqual(['1001:1', '1008:1']);
      const rendered = contractText(result);
      expectCarries(rendered, structured.sites);
      expect(rendered).toContain('**2 total**');
      expect(rendered).toContain('**Lease:** no');
      expect(rendered).toContain(
        `**Search center:** ${SEATTLE.latitude}, ${SEATTLE.longitude} · radius 1 km`,
      );
      expect(rendered).not.toContain('nextCursor');
    });

    it('marks a filed state and a site that filed none', async () => {
      const result = await run({ ...SEATTLE, radius_km: 50 });
      const structured = page(result);
      expectCarries(contractText(result), structured.sites);
      const [seattle, unlisted, tacoma] = structured.sites;
      expect(seattle).toMatchObject({ county: 'KING', state: 'WA', stateFromCoordinates: false });
      expect(unlisted).not.toHaveProperty('locationTypeCode');
      expect(unlisted).not.toHaveProperty('locationTypeLabel');
      expect(tacoma).toMatchObject({ usi: '1001', locationNumber: 2 });
      expect(contractText(result).split('\n')).toContain('- **Place:** KING, WA (state as filed)');
    });
  });
});

describe('filing quirks', () => {
  let quirks: FixtureIndex;
  beforeAll(async () => {
    quirks = await buildFixtureIndex({ groups: ['paging'], weekly: { paging: QUIRKS_WEEKLY } });
  });
  beforeEach(async () => {
    await useIndex(quirks.mirrorDir, { services: ['paging'] });
  });
  afterAll(async () => {
    await releaseIndex();
    await quirks.dispose();
  });

  it('returns each site under a shared location number and ties the frequencies to the number', async () => {
    const result = await run({ latitude: '47-40-00 N', longitude: '122-21-00 W', radius_km: 2 });
    const structured = page(result);
    expect(
      structured.sites.map((site) => [
        site.locationNumber,
        site.groundElevationM,
        site.sitesSharingNumber,
      ]),
    ).toEqual([
      [1, 120, 2],
      [1, 60, 2],
    ]);
    const rendered = contractText(result);
    expect(rendered.split('\n')).toContain(
      '- **Shared location number:** 2 sites share location 1; the frequencies below are filed against the number, and ULS does not say which site uses each.',
    );
    expectCarries(rendered, structured.sites);
  });

  it('returns asrNumber only for a seven-digit registration number, in both surfaces', async () => {
    // KZZ505's two location-1 sites file N/A and 9999999.
    const shared = await run({ latitude: '47-40-00 N', longitude: '122-21-00 W', radius_km: 2 });
    for (const site of page(shared).sites) expect(site).not.toHaveProperty('asrNumber');
    expect(contractText(shared)).not.toContain('**ASR:**');
    expect(contractText(shared)).not.toContain('N/A');
    expect(contractText(shared)).not.toContain('9999999');

    // KZZ502 files an ASR application file number.
    const fileNumber = await run({
      latitude: '47-31-00 N',
      longitude: '122-31-00 W',
      radius_km: 0.5,
    });
    expect(page(fileNumber).sites).toEqual([expect.objectContaining({ usi: '5002' })]);
    expect(page(fileNumber).sites[0]).not.toHaveProperty('asrNumber');
    expect(contractText(fileNumber)).not.toContain('A1090210');

    // KZZ505 location 2 files a registration number.
    const registered = await run({
      latitude: '47-36-00 N',
      longitude: '122-12-00 W',
      radius_km: 0.5,
    });
    expect(page(registered).sites).toEqual([
      expect.objectContaining({ usi: '5005', locationNumber: 2, asrNumber: '1012345' }),
    ]);
    expect(contractText(registered)).toContain(' · **ASR:** 1012345');
  });
});

describe('operating areas', () => {
  /** Location 1 of KZZ531 (fixed); its other numbers sit due north. */
  const CENTER = { latitude: 46, longitude: -119 };
  const SERVICE = 'IG (Industrial/Business Pool, Conventional)';

  let areas: FixtureIndex;
  beforeAll(async () => {
    areas = await buildFixtureIndex({ groups: ['paging'], weekly: { paging: AREA_SITES_WEEKLY } });
  });
  beforeEach(async () => {
    await useIndex(areas.mirrorDir, { services: ['paging'] });
  });
  afterAll(async () => {
    await releaseIndex();
    await areas.dispose();
  });

  it('returns each area at its center, with its type label and radius on both surfaces', async () => {
    const result = await run(CENTER);
    const structured = page(result);
    expect(structured.totalCount).toBe(7);
    expect(siteIds(structured.sites)).toEqual([
      '5301:1',
      '5301:2',
      '5301:3',
      '5301:4',
      '5301:5',
      '5301:6',
      '5301:6',
    ]);
    const [fixed, mobile, temporary, fixedWithRadius, untyped, shared] = structured.sites;
    expect(mobile).toMatchObject({
      locationTypeCode: 'M',
      locationTypeLabel: 'Mobile',
      radiusKm: 4,
      latitude: expect.closeTo(dms(46, 0, 30), 9),
      longitude: -119,
    });
    expect(temporary).toMatchObject({ locationTypeLabel: 'Temporary Fixed', radiusKm: 80.5 });
    expect(fixedWithRadius).toMatchObject({ locationTypeLabel: 'Fixed', radiusKm: 1.5 });
    expect(fixed).not.toHaveProperty('radiusKm');
    expect(untyped).not.toHaveProperty('locationTypeLabel');
    expect(shared).toMatchObject({
      locationTypeLabel: 'Mobile',
      radiusKm: 8,
      sitesSharingNumber: 2,
    });

    const rendered = contractText(result);
    expectCarries(rendered, structured.sites);
    const rows = rendered.split('\n');
    for (const line of [
      `### ${mobile?.distanceKm} km · KZZ531 · USI 5301 · location 2`,
      `- **Status:** A · **Service:** ${SERVICE} · **Location type:** M (Mobile)`,
      `- **Coordinates:** ${mobile?.latitude}, -119 · **Radius of operation:** 4 km`,
      `- **Status:** A · **Service:** ${SERVICE} · **Location type:** T (Temporary Fixed)`,
      `- **Coordinates:** ${temporary?.latitude}, -119 · **Radius of operation:** 80.5 km`,
      '- **Coordinates:** 46, -119 · **Ground elevation:** 120 m',
      `- **Status:** A · **Service:** ${SERVICE}`,
    ]) {
      expect(rows).toContain(line);
    }
  });

  it('keeps one location type case-insensitively, echoing the code and counting only its sites', async () => {
    const all = page(await run(CENTER));
    const counts: Record<string, number> = {};
    for (const code of ['f', ' M ', 't']) {
      const result = await run({ ...CENTER, location_type: code });
      const structured = page(result);
      const normalized = code.trim().toUpperCase();
      expect(structured.appliedFilters).toEqual({
        location_type: normalized,
        status: 'A',
        max_frequencies_per_site: 10,
      });
      expect(structured.sites.every((site) => site.locationTypeCode === normalized)).toBe(true);
      expect(structured.totalCount).toBe(structured.sites.length);
      expect(contractText(result)).toContain(`location_type="${normalized}"`);
      counts[normalized] = structured.totalCount;
    }
    expect(counts).toEqual({ F: 2, M: 3, T: 1 });
    // The one untyped site is the rest of the unfiltered set.
    expect(all.totalCount).toBe(2 + 3 + 1 + 1);
    expect(siteIds(page(await run({ ...CENTER, location_type: 'F' })).sites)).toEqual([
      '5301:1',
      '5301:4',
    ]);
  });

  it('pages through one location type past the first page, shared-number sites included', async () => {
    const input = { ...CENTER, location_type: 'm', limit: 1 };
    const one = page(await run(input));
    expect(one).toMatchObject({ totalCount: 3, truncated: true, shown: 1 });
    expect(one.notice).toBe(
      'Showing 1 of 3 sites; pass nextCursor as cursor with the same inputs for the next page.',
    );
    const second = await run({ ...input, cursor: one.nextCursor });
    const two = page(second);
    expect(two).toMatchObject({ totalCount: 3, truncated: true, shown: 1 });
    expect(two.sites[0]).toMatchObject({ locationNumber: 6, radiusKm: 8, sitesSharingNumber: 2 });
    expect(contractText(second).split('\n')).toContain(
      `- **Coordinates:** ${two.sites[0]?.latitude}, ${two.sites[0]?.longitude} · **Radius of operation:** 8 km`,
    );
    const three = page(await run({ ...input, cursor: two.nextCursor }));
    expect(three).toMatchObject({ totalCount: 3, truncated: false, shown: 1 });
    expect(three.nextCursor).toBeUndefined();
    expect(
      [...one.sites, ...two.sites, ...three.sites].map((site) => [
        site.locationNumber,
        site.locationTypeCode,
        site.radiusKm,
      ]),
    ).toEqual([
      [2, 'M', 4],
      [6, 'M', 8],
      [6, 'M', 12],
    ]);
  });

  it('returns an empty page that still counts the matches for a cursor past the last site', async () => {
    const cursor = forgeCursor(FIXTURE_GENERATION_ID, 't', 99, 9999, 1, 1);
    const result = page(await run({ ...CENTER, location_type: 'M', cursor }));
    expect(result).toMatchObject({ sites: [], totalCount: 3, shown: 0, truncated: false });
    expect(result.nextCursor).toBeUndefined();
    expect(result.notice).toBeUndefined();
  });

  it('names dropping location_type among the ways to widen a search that finds nothing', async () => {
    const result = await run({ ...CENTER, location_type: '6' });
    const structured = page(result);
    expect(structured).toMatchObject({ totalCount: 0, sites: [] });
    expect(structured.appliedFilters).toMatchObject({ location_type: '6' });
    expect(structured.notice).toBe(
      `No FCC-licensed site within 5 km matches these filters; raise radius_km (max 230), drop location_type, or pass status "any". ${MARKET_HINT}`,
    );
    expect(contractText(result)).toContain(`> ${structured.notice}`);

    const widest = page(
      await run({ ...CENTER, location_type: '6', radius_km: 230, status: 'any' }),
    );
    expect(widest.notice).toBe(
      `No FCC-licensed site within 230 km matches these filters; drop location_type. ${MARKET_HINT}`,
    );
  });
});

describe('the 230 km radius', () => {
  /**
   * KZZ701 (USI 7001) files locations 1–120. Location n sits (n mod 60) minutes north and west
   * of this center, about 2.24 km a minute: 60 and 120 sit on it, n and n + 60 share a spot,
   * and 59 and 119 lie farthest, near 132 km. Location 1 files a second site one second further
   * out. Each location files one frequency, 150 MHz + n × 12.5 kHz.
   */
  const CENTER = { latitude: 47, longitude: -122 };

  let sprawl: FixtureIndex;
  beforeAll(async () => {
    sprawl = await buildFixtureIndex({
      groups: ['paging'],
      weekly: {
        paging: sprawlingPagingWeekly({
          antennasPerLocation: 1,
          leases: 0,
          locations: 120,
          sitesAtFirst: 2,
        }),
      },
    });
  });
  beforeEach(async () => {
    await useIndex(sprawl.mirrorDir, { services: ['paging'] });
  });
  afterAll(async () => {
    await releaseIndex();
    await sprawl.dispose();
  });

  /** Every page of one search, following nextCursor, with each page's rendered text. */
  async function allPages(input: Record<string, unknown>) {
    const pages: { data: Page; text: string }[] = [];
    let cursor: string | undefined;
    do {
      const result = await run({ ...input, ...(cursor && { cursor }) });
      pages.push({ data: page(result), text: contractText(result) });
      cursor = pages.at(-1)?.data.nextCursor;
    } while (cursor && pages.length < 20);
    return pages;
  }

  it('advertises a 230 km ceiling', () => {
    expect(advertisedInput().properties.radius_km).toMatchObject({
      type: 'number',
      minimum: 0.1,
      maximum: 230,
      description: 'Search radius in km (0.1–230).',
    });
  });

  it('returns sites beyond 100 km, nearest first, across every page at 230 km', async () => {
    const pages = await allPages({ ...CENTER, radius_km: 230 });
    expect(pages.map(({ data }) => [data.shown, data.totalCount, data.truncated])).toEqual([
      [25, 121, true],
      [25, 121, true],
      [25, 121, true],
      [25, 121, true],
      [21, 121, false],
    ]);
    const [first, second] = pages;
    expect(first?.data.notice).toBe(
      'Showing 25 of 121 sites; pass nextCursor as cursor with the same inputs for the next page.',
    );
    expect(first?.text).toContain(`**nextCursor:** ${first?.data.nextCursor}`);
    expect(second?.data.searchCenter).toEqual({ ...CENTER, radiusKm: 230 });
    const last = pages.at(-1);
    expect(last?.data.nextCursor).toBeUndefined();
    expect(last?.data.notice).toBeUndefined();

    const sites = pages.flatMap(({ data }) => data.sites);
    expect(siteIds(sites.slice(0, 5))).toEqual([
      '7001:60',
      '7001:120',
      '7001:1',
      '7001:61',
      '7001:1',
    ]);
    expect(siteIds(sites.slice(-2))).toEqual(['7001:59', '7001:119']);
    const distances = sites.map((site) => site.distanceKm);
    expect(distances).toEqual(distances.toSorted((a, b) => a - b));
    expect(distances.filter((distance) => distance > 100)).toHaveLength(30);
    expect(distances.at(-1)).toBeCloseTo(131.96, 1);
    expect(new Set(sites.map((site) => `${site.locationNumber}@${site.latitude}`)).size).toBe(121);
    for (const { data, text } of pages) expectCarries(text, data.sites);
  });

  it.each([
    [113, 103],
    [100, 91],
  ])('keeps only the sites within %i km', async (radius_km, total) => {
    const result = page(await run({ ...CENTER, radius_km, limit: 100 }));
    expect(result.totalCount).toBe(total);
    expect(result.searchCenter.radiusKm).toBe(radius_km);
    expect(Math.max(...result.sites.map((site) => site.distanceKm))).toBeLessThanOrEqual(radius_km);
  });

  it('finds a band filed only beyond 100 km, and offers the wider radius at 100 km', async () => {
    const band = { frequency_low: 150.5625, frequency_high: 150.7375 };
    const wide = page(await run({ ...CENTER, ...band, radius_km: 230, limit: 10 }));
    expect(wide).toMatchObject({ totalCount: 15, shown: 10, truncated: true });
    const rest = page(
      await run({ ...CENTER, ...band, radius_km: 230, limit: 10, cursor: wide.nextCursor }),
    );
    expect(rest).toMatchObject({ totalCount: 15, shown: 5, truncated: false });
    const sites = [...wide.sites, ...rest.sites];
    expect(sites.map((site) => site.locationNumber)).toEqual(
      Array.from({ length: 15 }, (_, i) => 45 + i),
    );
    expect(sites.every((site) => site.distanceKm > 100)).toBe(true);
    expect(sites.map((site) => site.frequencies.map((f) => f.frequencyMhz))).toEqual(
      sites.map((site) => [Number((150 + site.locationNumber * 0.0125).toFixed(5))]),
    );

    const near = page(await run({ ...CENTER, ...band, radius_km: 100 }));
    expect(near).toMatchObject({ totalCount: 0, sites: [] });
    expect(near.notice).toBe(
      `No FCC-licensed site within 100 km matches 150.5625–150.7375 MHz under these filters; raise radius_km (max 230), widen the band (lower frequency_low or raise frequency_high), pass status "any", or call fcc_spectrum_search_frequencies to search by state. ${MARKET_HINT} ${PATH_HINT}`,
    );
  });

  it('logs one line and counts one call for each search wider than 100 km, neither at 100 km', async () => {
    const wideLines = (logs: MockContextLogger['calls']) =>
      logs.filter((line) => line.msg === WIDE_RADIUS_LOG);

    const at100 = await handlerTrace(findTransmitters, { ...CENTER, radius_km: 100 });
    expect(at100.counted).toBe(0);
    expect(wideLines(at100.logs)).toEqual([]);

    const justOver = await handlerTrace(findTransmitters, { ...CENTER, radius_km: 100.1 });
    expect(justOver.counted).toBe(1);
    expect(wideLines(justOver.logs)).toEqual([
      { level: 'info', msg: WIDE_RADIUS_LOG, data: { radiusKm: 100.1 } },
    ]);

    const banded = await handlerTrace(findTransmitters, {
      ...CENTER,
      radius_km: 230,
      frequency_low: 150.5625,
    });
    expect(banded.counted).toBe(1);
    expect(wideLines(banded.logs)).toHaveLength(1);
  });
});

describe('with FCC_SPECTRUM_WIDE_RADIUS=false', () => {
  let fixture: FixtureIndex;
  let narrow: typeof findTransmitters;
  let harness: typeof import('../fixtures/tool-harness.js');
  beforeAll(async () => {
    fixture = await buildFixtureIndex();
    ({ definition: narrow, harness } = await loadWithWideRadius('false'));
    await harness.useIndex(fixture.mirrorDir);
  });
  afterAll(async () => {
    await harness.releaseIndex();
    await fixture.dispose();
  });

  const runNarrow = (input: Record<string, unknown>) => runToolContract(narrow, input as never);

  it('advertises and enforces the 100 km ceiling', async () => {
    expect(advertisedInput(narrow).properties.radius_km).toMatchObject({
      type: 'number',
      minimum: 0.1,
      maximum: 100,
      description: 'Search radius in km (0.1–100).',
    });
    for (const radius_km of [100.5, 113, 230]) {
      const error = errorOf(await runNarrow({ ...SEATTLE, radius_km }));
      expect(error.code, `${radius_km}`).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
    }
    const widest = page(await runNarrow({ ...SEATTLE, radius_km: 100 }));
    expect(siteIds(widest.sites)).toEqual(['1001:1', '1008:1', '1001:2']);
  });

  it('offers raise radius_km (max 100) while under it, and nothing at 100 km', async () => {
    expect(page(await runNarrow(PORTLAND)).notice).toBe(
      `No FCC-licensed site within 5 km matches these filters; raise radius_km (max 100) or pass status "any". ${MARKET_HINT}`,
    );
    expect(
      page(await runNarrow({ latitude: 0, longitude: 0, radius_km: 100, status: 'any' })).notice,
    ).toBe(`No FCC-licensed site within 100 km matches these filters. ${MARKET_HINT}`);
  });

  it('writes no wide-radius log line or count at its ceiling', async () => {
    const trace = await handlerTrace(narrow, { ...SEATTLE, radius_km: 100 });
    expect(trace.counted).toBe(0);
    expect(trace.logs.filter((line) => line.msg === WIDE_RADIUS_LOG)).toEqual([]);
  });
});

describe('format()', () => {
  const site: Site = {
    usi: '77',
    callsign: 'KZZ\r\n077',
    isLease: true,
    licenseStatus: 'A',
    radioServiceCode: 'CD',
    radioServiceLabel: 'Paging\r\nand Radiotelephone',
    licenseeName: 'Acme\r\nRadio\nCo',
    licenseeRedacted: false,
    locationNumber: 1,
    locationTypeCode: 'F',
    locationTypeLabel: 'Fixed',
    distanceKm: 1.5,
    latitude: 47.5,
    longitude: -122.25,
    radiusKm: 2.5,
    groundElevationM: 50.3,
    overallHeightM: 45.5,
    asrNumber: '1012345',
    county: 'KI\r\nNG',
    state: 'WA',
    stateFromCoordinates: false,
    frequencyCount: 3,
    frequenciesShown: 1,
    frequencies: [
      {
        frequencyMhz: 152.24,
        bandwidthMhz: 0.0112,
        stationClasses: ['FB|2', 'FX\\O'],
        maxErpW: 250,
        maxEirpDbm: 55.5,
        emissions: ['11K2F3E', '10|M0'],
      },
    ],
  };

  it('flattens CR/LF in every registry text slot so each stays on its line', () => {
    const rendered = formattedText(findTransmitters.format?.({ sites: [site] }));
    expect(rendered).not.toContain('\r');
    const rows = rendered.split('\n');
    for (const line of [
      '## FCC-licensed sites (1 on this page)',
      '### 1.5 km · KZZ 077 · USI 77 · location 1',
      '- **Licensee:** Acme Radio Co · **Redacted:** no · **Lease:** yes',
      '- **Status:** A · **Service:** CD (Paging and Radiotelephone) · **Location type:** F (Fixed)',
      '- **Coordinates:** 47.5, -122.25 · **Radius of operation:** 2.5 km · **Ground elevation:** 50.3 m · **Overall height:** 45.5 m · **ASR:** 1012345',
      '- **Place:** KI NG, WA (state as filed)',
      '- **Frequencies:** 1 of 3 listed',
    ]) {
      expect(rows).toContain(line);
    }
    expectCarries(rendered, { ...site, frequencies: [] });
  });

  it('escapes | and \\ in the station-class and emission cells', () => {
    const rendered = formattedText(findTransmitters.format?.({ sites: [site] }));
    const row = rendered.split('\n').find((line) => line.startsWith('| 152.24 '));
    expect(renderedText(rendered)).toContain('FB|2, FX\\O\n250\n55.5\n11K2F3E, 10|M0');
    expect(row?.split(/(?<!\\)\|/)).toHaveLength(9);
  });

  it('renders a sparse site without inventing values', () => {
    const sparse: Site = {
      usi: '78',
      isLease: false,
      licenseStatus: 'L',
      radioServiceCode: 'ZQ',
      radioServiceLabel: 'ZQ',
      licenseeName: null,
      licenseeRedacted: false,
      locationNumber: 3,
      distanceKm: 0,
      latitude: 47,
      longitude: -122,
      frequencyCount: 0,
      frequenciesShown: 0,
      frequencies: [],
    };
    const rendered = formattedText(
      findTransmitters.format?.({
        sites: [
          sparse,
          { ...sparse, usi: '79', licenseeRedacted: true, state: 'WA', stateFromCoordinates: true },
        ],
        nextCursor: 'abc_DEF-1',
      }),
    );
    const rows = rendered.split('\n');
    expect(rows).toContain('### 0 km · (no callsign) · USI 78 · location 3');
    expect(rows).toContain('- **Licensee:** Not on file · **Redacted:** no · **Lease:** no');
    expect(rows).toContain('- **Status:** L · **Service:** ZQ (ZQ)');
    expect(rows).toContain('- **Coordinates:** 47, -122');
    expect(rows).toContain(
      '- **Licensee:** Redacted (individual licensee) · **Redacted:** yes · **Lease:** no',
    );
    expect(rows).toContain('- **Place:** WA (state derived from coordinates)');
    expect(rows.filter((line) => line.startsWith('- **Place:**'))).toHaveLength(1);
    expect(rendered).not.toContain('**Location type:**');
    expect(rendered).not.toContain('**Radius of operation:**');
    expect(rendered).not.toContain('| Frequency MHz');
    expect(rendered.endsWith('**nextCursor:** abc_DEF-1')).toBe(true);
  });

  it('says so when no site matched', () => {
    const rendered = formattedText(findTransmitters.format?.({ sites: [] }));
    expect(rendered).toBe('## FCC-licensed sites (0 on this page)\n\nNo sites matched.');
  });
});

describe('cursors and search inputs', () => {
  let fixture: FixtureIndex;
  beforeAll(async () => {
    fixture = await buildFixtureIndex();
  });
  beforeEach(async () => {
    await useIndex(fixture.mirrorDir);
  });
  afterAll(async () => {
    await releaseIndex();
    await fixture.dispose();
  });

  /** The page the first page of `input` continues to under `next`. */
  const continued = async (
    input: Record<string, unknown>,
    next: Record<string, unknown>,
  ): Promise<Page> => {
    const first = page(await run(input));
    expect(first.nextCursor).toEqual(expect.any(String));
    return page(await run({ ...next, cursor: first.nextCursor }));
  };

  // Within 50 km of SEATTLE: 1001:1, 1008:1, 1001:2; within the default 5 km, the first two.
  const WIDE = { ...SEATTLE, radius_km: 50, limit: 1 };
  const BAND = { ...WIDE, frequency_low: 100, frequency_high: 1000 };

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    [
      'DMS strings for the decimal center',
      WIDE,
      { latitude: '47-36-22.3 N', longitude: '122-19-55.6 W', radius_km: 50, limit: 1 },
    ],
    ['the default radius passed', { ...SEATTLE, limit: 1 }, { ...SEATTLE, radius_km: 5, limit: 1 }],
    ['the default status and unit passed', WIDE, { ...WIDE, status: 'active', unit: 'mhz' }],
    [
      'the band in kHz',
      BAND,
      { ...BAND, frequency_low: 100000, frequency_high: 1000000, unit: 'kHz' },
    ],
    ['the band in GHz', BAND, { ...BAND, frequency_low: 0.1, frequency_high: 1, unit: 'GHz' }],
    ['another limit and per-site budget', WIDE, { ...WIDE, limit: 2, max_frequencies_per_site: 1 }],
  ])('continues a search given %s', async (_label, input, equivalent) => {
    const expected = await continued(input, input);
    const actual = await continued(input, equivalent);
    expect(actual.sites.length).toBeGreaterThan(0);
    expect(siteIds(actual.sites).slice(0, expected.sites.length)).toEqual(siteIds(expected.sites));
    expect(actual.totalCount).toBe(expected.totalCount);
  });

  it.each<[string, Record<string, unknown>]>([
    ['another radius', { ...WIDE, radius_km: 49 }],
    ['another center', { ...WIDE, latitude: SEATTLE.latitude + 0.001 }],
    ['a band', { ...WIDE, frequency_low: 152.24 }],
  ])('fails invalid_cursor on both surfaces for a cursor carried to %s', async (_label, other) => {
    const first = page(await run(WIDE));
    expectDeclaredError(
      findTransmitters,
      await run({ ...other, cursor: first.nextCursor }),
      'invalid_cursor',
    );
  });

  it('names the input mismatch in the invalid_cursor contract and keeps its recovery', () => {
    expect(findTransmitters.errors?.find((entry) => entry.reason === 'invalid_cursor')).toEqual({
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor does not decode, belongs to an earlier index generation, or was minted for a search with another center, radius, or filter.',
      severity: 'notice',
      recovery:
        'Call fcc_spectrum_find_transmitters again with the same inputs and no cursor to start from the first page.',
    });
  });
});
