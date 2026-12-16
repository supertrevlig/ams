import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openDb } from '../../db.ts';
import { applySnapshot } from './index.ts';

const FIXTURE = path.join(import.meta.dirname, 'fixtures', '20-ads.jsonl');
const DAY_ONE = '2026-12-13';
const DAY_TWO = '2026-12-14';

type FixtureAd = Record<string, any>;

interface Variant {
  path: string;
  updatedId: string;
  deletedId: string;
  addedId: string;
  originalDescription: string;
  updatedDescription: string;
}

async function withConnection<T>(fn: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
  const db = await openDb({ path: ':memory:' });
  try {
    return await fn(db.connection);
  } finally {
    db.close();
  }
}

async function rows(connection: DuckDBConnection, sql: string): Promise<unknown[][]> {
  return (await connection.runAndReadAll(sql)).getRows();
}

async function one(connection: DuckDBConnection, sql: string): Promise<unknown[]> {
  const result = await rows(connection, sql);
  assert.equal(result.length, 1, `expected exactly one row from: ${sql}`);
  return result[0];
}

async function writeVariant(dir: string): Promise<Variant> {
  const text = await readFile(FIXTURE, 'utf8');
  const records = text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FixtureAd);

  const updated = structuredClone(records[7]);
  const updatedDescription = 'Uppdaterad text för deltatestet.';
  updated.brief_description = updatedDescription;

  const added = structuredClone(records[9]);
  added.id = 'fixture-9999';
  added.originalJobPosting.title = 'Nytt testjobb';
  added.originalJobPosting.url = 'https://example.com/ads/fixture-9999';

  const next = records
    .map((record) => (record.id === updated.id ? updated : record))
    .filter((record) => record.id !== records[8].id);
  next.push(added);

  const variantPath = path.join(dir, 'variant.jsonl');
  await writeFile(variantPath, next.map((record) => JSON.stringify(record)).join('\n') + '\n');

  return {
    path: variantPath,
    updatedId: updated.id as string,
    deletedId: records[8].id as string,
    addedId: 'fixture-9999',
    originalDescription: records[7].brief_description as string,
    updatedDescription,
  };
}

test('loads fixture edge cases into ads', async () => {
  await withConnection(async (connection) => {
    const result = await applySnapshot(connection, FIXTURE, DAY_ONE, false, new Date());
    assert.deepEqual(result, {
      records: 20,
      inserted: 20,
      updated: 0,
      deleted: 0,
      adsTotal: 20,
    });

    assert.equal((await one(connection, "SELECT employer_name FROM ads WHERE id = 'fixture-0001'"))[0], null);
    assert.equal(
      Number((await one(connection, "SELECT len(source_links) FROM ads WHERE id = 'fixture-0002'"))[0]),
      49,
    );
    assert.equal(
      Number(
        (await one(connection, "SELECT len(workplace_addresses) FROM ads WHERE id = 'fixture-0003'"))[0],
      ),
      0,
    );
    assert.equal(
      (await one(connection, "SELECT application_deadline FROM ads WHERE id = 'fixture-0004'"))[0],
      null,
    );
    assert.equal(
      (
        await one(
          connection,
          `SELECT json_extract_string(
             text_enrichments_results,
             '$.enriched_result.enriched_candidates.occupations[0].concept_label'
           ) FROM ads WHERE id = 'fixture-0005'`,
        )
      )[0],
      'Snickare',
    );
    assert.equal(
      (await one(connection, "SELECT json_type(text_enrichments_results) FROM ads WHERE id = 'fixture-0005'"))[0],
      'OBJECT',
    );
    assert.equal((await one(connection, "SELECT ssyk_lvl4 FROM ads WHERE id = 'fixture-0006'"))[0], '0110');
    assert.equal(
      (await one(connection, "SELECT occupation IS NULL FROM ads WHERE id = 'fixture-0007'"))[0],
      true,
    );
    assert.equal(
      Number((await one(connection, "SELECT count(*) FROM stage_runs WHERE status = 'success'"))[0]),
      1,
    );
  });
});

test('rejects missing required and malformed nested fields without changing current state', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-ingest-invalid-'));
  try {
    const records = (await readFile(FIXTURE, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FixtureAd);
    const cases: Array<{ field: string | null; mutate: (ad: FixtureAd) => void }> = [
      { field: 'id', mutate: (ad) => { delete ad.id; } },
      { field: 'firstSeen', mutate: (ad) => { delete ad.firstSeen; } },
      { field: 'isValid', mutate: (ad) => { delete ad.isValid; } },
      { field: 'brief_description', mutate: (ad) => { delete ad.brief_description; } },
      { field: 'sourceLinks', mutate: (ad) => { delete ad.sourceLinks; } },
      { field: 'sourceLinks[].link', mutate: (ad) => { ad.sourceLinks = [{ displayName: 'missing link' }]; } },
      { field: 'workplace_addresses', mutate: (ad) => { delete ad.workplace_addresses; } },
      { field: 'originalJobPosting', mutate: (ad) => { delete ad.originalJobPosting; } },
      { field: 'originalJobPosting.title', mutate: (ad) => { delete ad.originalJobPosting.title; } },
      { field: 'originalJobPosting.url', mutate: (ad) => { delete ad.originalJobPosting.url; } },
      { field: 'originalJobPosting.datePosted', mutate: (ad) => { delete ad.originalJobPosting.datePosted; } },
      { field: null, mutate: (ad) => { ad.originalJobPosting = ['invalid object']; } },
      { field: null, mutate: (ad) => { ad.sourceLinks = { link: 'invalid array' }; } },
    ];
    await withConnection(async (connection) => {
      await applySnapshot(connection, FIXTURE, DAY_ONE, false, new Date());
      for (const { field, mutate } of cases) {
        const changed = structuredClone(records);
        mutate(changed[0]);
        const file = path.join(dir, 'invalid.jsonl');
        await writeFile(file, changed.map((ad) => JSON.stringify(ad)).join('\n') + '\n');
        if (field === null) {
          await assert.rejects(applySnapshot(connection, file, DAY_TWO, false, new Date()));
        } else {
          await assert.rejects(
            applySnapshot(connection, file, DAY_TWO, false, new Date()),
            (error: unknown) => error instanceof Error && error.message.includes(`: ${field}`),
            field,
          );
        }
        assert.equal(Number((await one(connection, 'SELECT count(*) FROM ads'))[0]), 20);
        assert.equal(Number((await one(connection, 'SELECT count(*) FROM ad_events'))[0]), 20);
        assert.equal(Number((await one(connection, 'SELECT count(*) FROM stage_runs'))[0]), 1);
        assert.equal(
          (await one(connection, "SELECT last_seen_snapshot::VARCHAR FROM ads WHERE id = 'fixture-0001'"))[0],
          DAY_ONE,
        );
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reapplying the same snapshot emits no events', async () => {
  await withConnection(async (connection) => {
    await applySnapshot(connection, FIXTURE, DAY_ONE, false, new Date());
    const again = await applySnapshot(connection, FIXTURE, DAY_ONE, false, new Date());
    assert.deepEqual(again, {
      records: 20,
      inserted: 0,
      updated: 0,
      deleted: 0,
      adsTotal: 20,
    });
    assert.equal(Number((await one(connection, 'SELECT count(*) FROM ad_events'))[0]), 20);
  });
});

test('narrow hashes ignore occupation and link ordering', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-ingest-'));
  try {
    const text = await readFile(FIXTURE, 'utf8');
    const records = text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FixtureAd);
    const occupationAd = records.find((row) => {
      const occupation = row.originalJobPosting?.relevantOccupation;
      return occupation !== null && typeof occupation === 'object' && !Array.isArray(occupation);
    });
    const linkAd = records.find(
      (row) => Array.isArray(row.sourceLinks) && row.sourceLinks.length > 1,
    );
    assert.ok(occupationAd);
    assert.ok(linkAd);

    const reordered = structuredClone(records);
    const occupationRow = reordered.find((row) => row.id === occupationAd.id);
    assert.ok(occupationRow);
    occupationRow.originalJobPosting.relevantOccupation = Object.fromEntries(
      Object.entries(occupationRow.originalJobPosting.relevantOccupation as object).reverse(),
    );
    const linkRow = reordered.find((row) => row.id === linkAd.id);
    assert.ok(linkRow);
    linkRow.sourceLinks = [...linkRow.sourceLinks].reverse();
    const reorderedPath = path.join(dir, 'reordered.jsonl');
    await writeFile(
      reorderedPath,
      reordered.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );

    await withConnection(async (connection) => {
      await applySnapshot(connection, FIXTURE, DAY_ONE, false, new Date());
      const beforeOccupation = await one(
        connection,
        `SELECT text_hash, resolution_hash FROM ads WHERE id = '${occupationAd.id}'`,
      );
      const beforeLink = await one(
        connection,
        `SELECT text_hash, resolution_hash FROM ads WHERE id = '${linkAd.id}'`,
      );

      await applySnapshot(connection, reorderedPath, DAY_TWO, false, new Date());
      const afterOccupation = await one(
        connection,
        `SELECT text_hash, resolution_hash FROM ads WHERE id = '${occupationAd.id}'`,
      );
      const afterLink = await one(
        connection,
        `SELECT text_hash, resolution_hash FROM ads WHERE id = '${linkAd.id}'`,
      );
      assert.deepEqual(afterOccupation, beforeOccupation);
      assert.deepEqual(afterLink, beforeLink);

      const changed = structuredClone(reordered);
      const changedRow = changed.find((row) => row.id === occupationAd.id);
      assert.ok(changedRow);
      changedRow.originalJobPosting.title = `${changedRow.originalJobPosting.title} (ny)`;
      const changedPath = path.join(dir, 'changed.jsonl');
      await writeFile(
        changedPath,
        changed.map((row) => JSON.stringify(row)).join('\n') + '\n',
      );

      await applySnapshot(connection, changedPath, '2026-12-15', false, new Date());
      const afterTitle = await one(
        connection,
        `SELECT text_hash, resolution_hash FROM ads WHERE id = '${occupationAd.id}'`,
      );
      assert.notEqual(afterTitle[0], beforeOccupation[0]);
      assert.notEqual(afterTitle[1], beforeOccupation[1]);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('tracks inserted, updated and deleted ads', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-ingest-'));
  try {
    const variant = await writeVariant(dir);
    await withConnection(async (connection) => {
      await applySnapshot(connection, FIXTURE, DAY_ONE, false, new Date());
      const result = await applySnapshot(connection, variant.path, DAY_TWO, false, new Date());
      assert.deepEqual(result, {
        records: 20,
        inserted: 1,
        updated: 1,
        deleted: 1,
        adsTotal: 20,
      });

      const updated = await one(
        connection,
        `SELECT brief_description, first_seen_snapshot::VARCHAR, last_seen_snapshot::VARCHAR
         FROM ads WHERE id = '${variant.updatedId}'`,
      );
      assert.equal(updated[0], variant.updatedDescription);
      assert.equal(updated[1], DAY_ONE);
      assert.equal(updated[2], DAY_TWO);

      assert.equal(
        Number((await one(connection, `SELECT count(*) FROM ads WHERE id = '${variant.deletedId}'`))[0]),
        0,
      );
      const added = await one(
        connection,
        `SELECT first_seen_snapshot::VARCHAR, last_seen_snapshot::VARCHAR
         FROM ads WHERE id = '${variant.addedId}'`,
      );
      assert.deepEqual(added, [DAY_TWO, DAY_TWO]);

      const events = await rows(
        connection,
        `SELECT event, count(*) FROM ad_events
         WHERE snapshot_date = DATE '${DAY_TWO}' GROUP BY 1 ORDER BY 1`,
      );
      assert.deepEqual(
        events.map(([event, count]) => [String(event), Number(count)]),
        [
          ['deleted', 1],
          ['inserted', 1],
          ['updated', 1],
        ],
      );
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('dry run reports changes without persisting', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-ingest-'));
  try {
    const variant = await writeVariant(dir);
    await withConnection(async (connection) => {
      await applySnapshot(connection, FIXTURE, DAY_ONE, false, new Date());
      const result = await applySnapshot(connection, variant.path, DAY_TWO, true, new Date());
      assert.deepEqual(result, {
        records: 20,
        inserted: 1,
        updated: 1,
        deleted: 1,
        adsTotal: 20,
      });

      assert.equal(
        (await one(connection, `SELECT brief_description FROM ads WHERE id = '${variant.updatedId}'`))[0],
        variant.originalDescription,
      );
      assert.equal(
        Number((await one(connection, `SELECT count(*) FROM ads WHERE id = '${variant.deletedId}'`))[0]),
        1,
      );
      assert.equal(
        Number((await one(connection, `SELECT count(*) FROM ads WHERE id = '${variant.addedId}'`))[0]),
        0,
      );
      assert.equal(
        Number((await one(connection, "SELECT count(*) FROM stage_runs WHERE status = 'success'"))[0]),
        1,
      );
      assert.equal(
        Number(
          (
            await one(
              connection,
              `SELECT count(*) FROM ad_events WHERE snapshot_date = DATE '${DAY_TWO}'`,
            )
          )[0],
        ),
        0,
      );
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
