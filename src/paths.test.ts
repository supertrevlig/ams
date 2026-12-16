import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { dataDir, dbPath, modelDir, rawDir, tmpDir } from './paths.ts';

void test('uses AMS_DATA_DIR before XDG and home defaults', () => {
  const env = { AMS_DATA_DIR: '/srv/ams-data', XDG_DATA_HOME: '/xdg' };
  assert.equal(dataDir(env, '/home/person'), '/srv/ams-data');
  assert.equal(dbPath(env, '/home/person'), '/srv/ams-data/jobad.duckdb');
  assert.equal(rawDir(env, '/home/person'), '/srv/ams-data/raw');
  assert.equal(tmpDir(env, '/home/person'), '/srv/ams-data/tmp');
  assert.equal(modelDir(env, '/home/person'), '/srv/ams-data/models');
});

void test('resolves a relative AMS_DATA_DIR against the working directory', () => {
  assert.equal(dataDir({ AMS_DATA_DIR: 'local-data' }), path.resolve('local-data'));
});

void test('uses XDG_DATA_HOME when AMS_DATA_DIR is unset', () => {
  assert.equal(
    dataDir({ XDG_DATA_HOME: '/home/person/.local/share' }, '/ignored'),
    '/home/person/.local/share/ams',
  );
  assert.equal(
    dataDir({ AMS_DATA_DIR: '', XDG_DATA_HOME: '/xdg' }, '/ignored'),
    '/xdg/ams',
  );
});

void test('falls back to ~/.local/share/ams for unset or relative XDG_DATA_HOME', () => {
  assert.equal(dataDir({}, '/home/person'), '/home/person/.local/share/ams');
  assert.equal(
    dataDir({ XDG_DATA_HOME: 'relative-xdg' }, '/home/person'),
    '/home/person/.local/share/ams',
  );
});
