/**
 * @fileoverview Occupied edges and microwave endpoints through both search contracts.
 * @module tests/tools/occupied-bands.test
 */
import { join } from 'node:path';
import type { z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findTransmitters } from '@/mcp-server/tools/definitions/find-transmitters.tool.js';
import { searchFrequencies } from '@/mcp-server/tools/definitions/search-frequencies.tool.js';
import { createUlsStore, generationStamp, META_KEYS } from '@/services/uls/schema.js';
import {
  contractText,
  expectCarries,
  expectDeclaredError,
  forgeCursor,
  type PageEnrichment,
  releaseIndex,
  successOf,
  useIndex,
} from '../fixtures/tool-harness.js';
import { em, en, fr, hd, lo, MICRO_WEEKLY, mf, pa, recordsZip } from '../fixtures/uls-fixtures.js';
import { buildFixtureIndex, type FixtureIndex } from '../fixtures/uls-index.js';

type Sites = Parameters<NonNullable<typeof findTransmitters.format>>[0] & PageEnrichment;
type Assignments = Parameters<NonNullable<typeof searchFrequencies.format>>[0] & PageEnrichment;
const center = { latitude: 47, longitude: -122, radius_km: 5 };
const usi = 9200;
const source = { usi, location: 1, antenna: 13, seq: 1 };
const nearby = (input: Partial<z.input<typeof findTransmitters.input>>) =>
  runToolContract(findTransmitters, { ...center, ...input });
const band = (frequency_low: number, frequency_high = frequency_low) => ({
  frequency_low,
  frequency_high,
});
const site = (number: number, locationClass: string) =>
  lo({ usi, number, type: 'F', locationClass, lat: [47, 0, number, 'N'], lon: [122, 0, 0, 'W'] });
const path = (path: number, rxLocation: number) =>
  pa({
    usi,
    path,
    txLocation: 1,
    txAntenna: 13,
    rxLocation,
    receiver: 'KZZ952',
    passive: rxLocation === 2 ? 'Y' : 'N',
  });
const weekly = {
  countsCreated: MICRO_WEEKLY.countsCreated,
  lastModified: MICRO_WEEKLY.lastModified,
  zip: recordsZip('Sun Sep 27 09:39:09 EDT 2026', {
    HD: [usi, 9201].map((id) =>
      hd({ usi: id, callsign: id === usi ? 'KZZ951' : 'KZZ952', status: 'A', service: 'MG' }),
    ),
    EN: [usi, 9201].map((id) => en({ usi: id, name: 'Band Test Co', applicantType: 'C' })),
    LO: [
      site(1, 'T'),
      site(2, 'R'),
      site(3, 'P'),
      site(4, 'R'),
      site(4, 'R'),
      site(5, 'T'),
      site(6, 'P'),
      lo({
        usi: 9201,
        number: 7,
        type: 'F',
        locationClass: 'R',
        lat: [47, 0, 7, 'N'],
        lon: [122, 0, 0, 'W'],
      }),
    ],
    FR: [
      fr({ ...source, frequency: 6855, eirp: 70, erp: 10 }),
      fr({ ...source, frequency: 6855, eirp: 65, seq: 2 }),
      fr({ ...source, frequency: 6875, seq: 3 }),
      fr({ ...source, frequency: 6900, antenna: 14 }),
      fr({ ...source, frequency: 6855, location: 3, erp: 2 }),
      fr({ ...source, frequency: 152.24, seq: 4 }),
    ],
    EM: [em({ ...source, code: '10M0F3E' }), em({ ...source, seq: 4, code: '16K0F3E' })],
    PA: [path(9, 2), path(9, 2), path(10, 2), path(11, 3), path(12, 4), path(13, 5), path(14, 7)],
    MF: [
      ...[3680, 3700, 3720].map((lower) => mf({ usi, lower, upper: lower + 20 })),
      mf({ usi, lower: 3800 }),
      mf({ usi, lower: 3810, upper: 3810 }),
    ],
  }),
};
let fixture: FixtureIndex;
beforeAll(async () => {
  fixture = await buildFixtureIndex({ groups: ['micro'], weekly: { micro: weekly } });
});
afterAll(async () => {
  await releaseIndex();
  await fixture.dispose();
});

it('preserves direct rows without a band and inclusive half-hertz point matches', async () => {
  await useIndex(fixture.mirrorDir, { services: ['micro'] });
  const all = successOf<Sites>(await nearby({}));
  expect(all.sites.map((s) => [s.locationNumber, s.frequencyCount])).toEqual([
    [1, 4],
    [2, 0],
    [3, 1],
    [4, 0],
    [4, 0],
    [5, 0],
    [6, 0],
    [7, 0],
  ]);
  for (const query of [{ frequency_low: 6860.0000005 }, band(6850), band(6860)]) {
    const result = successOf<Sites>(await nearby({ ...query, location_class: 'T' }));
    expect(result.sites).toMatchObject([
      { locationNumber: 1, frequencies: [{ frequencyMhz: 6855, maxEirpDbm: 70 }] },
    ]);
  }
  for (const query of [{ frequency_low: 3720 }, band(3720)]) {
    const result = successOf<Assignments>(
      await runToolContract(searchFrequencies, { ...query, kind: 'market' }),
    );
    expect(result.totalCount).toBe(2);
  }
});

describe.each([50000, 0])('band search with exactCap %i', (exactCap) => {
  beforeEach(async () => {
    await useIndex(fixture.mirrorDir, {
      services: ['micro'],
      frequencySearch: { exactCap, walkBudget: 8, windowTarget: 1 },
    });
  });
  it('excludes touching blocks and preserves genuine overlaps through paging', async () => {
    for (const [delta, expected] of [
      [0, [3700]],
      [-0.0000001, [3700]],
      [0.0000001, [3680, 3700, 3720]],
    ] as const) {
      let cursor: string | undefined;
      const seen: number[] = [];
      do {
        const result = await runToolContract(searchFrequencies, {
          ...band(3700 - delta, 3720 + delta),
          kind: 'market',
          limit: 1,
          cursor,
        });
        const data = successOf<Assignments>(result);
        if (exactCap) expect(data.totalCount).toBe(expected.length);
        expectCarries(contractText(result), data.assignments);
        seen.push(...data.assignments.map((a) => a.frequencyMhz));
        cursor = data.nextCursor;
      } while (cursor);
      expect(seen).toEqual(expected);
    }
  });
  it('uses the same edges in assignment scans, both site plans and hydration', async () => {
    for (const [query, count] of [
      [band(6840, 6850), 0],
      [band(6860, 6870), 0],
      [band(152.248, 153), 0],
      [band(6840, 6849.9999999), 0],
      [band(6860.0000001, 6870), 0],
      [band(6840, 6850.0000001), 1],
      [band(6859.9999999, 6870), 1],
      [band(6875, 6890), 1],
      [band(6860, 6874.9999996), 1],
      [band(6860, 6874.9999994), 0],
    ] as const) {
      const assignments = successOf<Assignments>(
        await runToolContract(searchFrequencies, { ...query, kind: 'site' }),
      );
      expect(assignments.assignments, JSON.stringify(query)).toHaveLength(count);
      const direct = successOf<Sites>(await nearby({ ...query, location_class: 'T' }));
      expect(direct.totalCount).toBe(count);
      expect(direct.sites.flatMap((s) => s.frequencies)).toHaveLength(count);
      const receiver = successOf<Sites>(await nearby({ ...query, location_class: 'R' }));
      expect(receiver.totalCount).toBe(count);
    }
    const result = successOf<Sites>(await nearby(band(6860, 6875)));
    expect(result.sites.map((s) => s.frequencies.map((f) => f.frequencyMhz))).toEqual([
      [6875],
      [6875],
      [6875],
    ]);
  });
  it('keeps point blocks at either edge and treats equivalent units alike', async () => {
    const markets = successOf<Assignments>(
      await runToolContract(searchFrequencies, {
        ...band(3800.0000004, 3809.9999996),
        kind: 'market',
      }),
    );
    expect(markets.assignments.map((a) => a.frequencyMhz)).toEqual([3800, 3810]);
    for (const query of [
      { ...band(152248, 153000), unit: 'kHz' },
      { ...band(0.152248, 0.153), unit: 'GHz' },
    ]) {
      const result = successOf<Sites>(await nearby({ ...query, location_class: 'T' }));
      expect(result.totalCount).toBe(0);
      expect(result.notice).toContain('is authorized on 152.248–153 MHz');
    }
    expect(successOf<Sites>(await nearby(band(152.2479999999, 153))).totalCount).toBe(3);
  });
  it('keeps direct and candidate power apart and pages each unambiguous endpoint once', async () => {
    const query = { ...band(6855), limit: 1 };
    const first = successOf<Sites>(await nearby(query));
    expect(first.totalCount).toBe(3);
    expect(first.notice).toContain('Missing or shared receive locations');
    expect(first.sites[0]?.locationNumber).toBe(1);
    const second = await nearby({ ...query, cursor: first.nextCursor });
    const data = successOf<Sites>(second);
    expect(data).toMatchObject({
      totalCount: 3,
      sites: [
        {
          locationNumber: 2,
          locationClassCode: 'R',
          frequencyCount: 1,
          frequencies: [
            {
              frequencyMhz: 6855,
              maxEirpDbm: 70,
              maxErpW: 10,
              receiveCandidate: {
                transmitLocationNumber: 1,
                transmitAntennaNumber: 13,
                pathNumbers: [9, 10],
              },
            },
          ],
        },
      ],
    });
    expectCarries(contractText(second), data.sites);
    expect(contractText(second)).toContain('Candidate receive');
    expect(contractText(second)).toContain('transmitter');
    const last = successOf<Sites>(await nearby({ ...query, cursor: data.nextCursor }));
    expect(last).toMatchObject({
      totalCount: 3,
      truncated: false,
      sites: [
        {
          locationNumber: 3,
          locationClassCode: 'P',
          frequencyCount: 2,
          frequencies: [
            { frequencyMhz: 6855, maxErpW: 2 },
            { frequencyMhz: 6855, maxErpW: 10, receiveCandidate: { pathNumbers: [11] } },
          ],
        },
      ],
    });
    expect(last.sites[0]?.frequencies[0]).not.toHaveProperty('receiveCandidate');
    const past = successOf<Sites>(
      await nearby({
        ...query,
        cursor: forgeCursor(generationStamp(fixture.generation), 't', 99, 9999, 1, 1),
      }),
    );
    expect(past).toMatchObject({ totalCount: 3, sites: [], truncated: false });
    expect(past.notice).toContain('Missing or shared receive locations');
    expectDeclaredError(
      findTransmitters,
      await nearby({ ...query, location_class: 'P', cursor: data.nextCursor }),
      'invalid_cursor',
    );
    expect(successOf<Sites>(await nearby({ ...band(6900), location_class: 'R' })).totalCount).toBe(
      0,
    );
    expect(
      successOf<Sites>(
        await nearby({ ...band(6840, 6880), location_class: 'R', max_frequencies_per_site: 1 }),
      ).sites,
    ).toMatchObject([
      { frequencyCount: 2, frequenciesShown: 1, frequencies: [{ frequencyMhz: 6855 }] },
    ]);
  });
});

it('discloses partial path coverage even when no endpoint matches', async () => {
  const store = createUlsStore(join(fixture.mirrorDir, fixture.generation));
  try {
    (await store.raw())
      .prepare('INSERT INTO meta (key,value) VALUES (?,?)')
      .run(META_KEYS.pathCoverageIncomplete, '8');
  } finally {
    await store.close();
  }
  await useIndex(fixture.mirrorDir, { services: ['micro'] });
  for (const query of [band(6855), band(6950)]) {
    const result = await nearby({ ...query, location_class: 'R' });
    expect(successOf<Sites>(result).notice).toContain('incomplete');
    expect(contractText(result)).toContain('incomplete');
  }
  for (const query of [{}, { ...band(6855), location_class: 'T' }]) {
    expect(successOf<Sites>(await nearby(query)).notice ?? '').not.toContain('incomplete');
  }
});
