import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join, sep } from 'node:path';

import {
  readFeiyuVitality,
  detectFeiyuLife,
  resolveHome,
  VITALITY_CONTRACT_FILE,
} from '../lib/feiyuLifeAdapter.js';

const norm = (p) => String(p).replace(/[\\/]/g, sep);

function makeFs(files = {}) {
  const keys = Object.fromEntries(Object.entries(files).map(([k, v]) => [norm(k), v]));
  return {
    existsSync: (p) => Object.prototype.hasOwnProperty.call(keys, norm(p)),
    readFileSync: (p) => keys[norm(p)],
  };
}

const NOW = Date.parse('2026-12-13T16:00:00+08:00');
const contract = (over = {}) => JSON.stringify({
  source: 'feiyu-life',
  energy: 95,
  stress: 3,
  sleepDebtMinutes: 20,
  socialNeed: 34,
  updatedAt: NOW - 60_000,
  readAt: NOW - 60_000,
  ...over,
});
const contractPath = (home) => join(home, 'deepsleep', VITALITY_CONTRACT_FILE);

test('没有独立包（无契约文件）→ available=false，回退本地推算', () => {
  const r = readFeiyuVitality({ home: '/home/.dsh', fs: makeFs() });
  assert.equal(r.available, false);
  assert.equal(r.reason, 'no-contract');
});

test('读到有效契约 → 解析 vitality 字段', () => {
  const fs = makeFs({ [contractPath('/home/.dsh')]: contract() });
  const r = readFeiyuVitality({ home: '/home/.dsh', now: NOW, fs });
  assert.equal(r.available, true);
  assert.equal(r.source, 'feiyu-life');
  assert.equal(r.energy, 95);
  assert.equal(r.sleepDebtMinutes, 20);
  assert.equal(r.stress, 3);
  assert.equal(r.socialNeed, 34);
});

test('越界值夹紧到合法区间', () => {
  const raw = contract({ energy: 150, stress: -5, sleepDebtMinutes: 2000, socialNeed: 130 });
  const fs = makeFs({ [contractPath('/h')]: raw });
  const r = readFeiyuVitality({ home: '/h', now: NOW, fs });
  assert.equal(r.energy, 100);
  assert.equal(r.stress, 0);
  assert.equal(r.sleepDebtMinutes, 1440);
  assert.equal(r.socialNeed, 100);
});

test('契约损坏 → available=false（unreadable）', () => {
  const fs = makeFs({ [contractPath('/h')]: '{not json' });
  const r = readFeiyuVitality({ home: '/h', fs });
  assert.equal(r.available, false);
  assert.equal(r.reason, 'unreadable');
});

test('契约不是对象 / energy 非法 → available=false', () => {
  const notObj = makeFs({ [contractPath('/h')]: '[]' });
  assert.equal(readFeiyuVitality({ home: '/h', fs: notObj }).reason, 'bad-contract');
  const badEnergy = makeFs({ [contractPath('/h')]: contract({ energy: '高' }) });
  assert.equal(readFeiyuVitality({ home: '/h', fs: badEnergy }).reason, 'bad-energy');
});

test('数据陈旧（超 staleMs）→ 不回灌，available=false', () => {
  const raw = contract({ sleepDebtMinutes: 30, updatedAt: NOW - 2 * 3600_000 });
  const fs = makeFs({ [contractPath('/h')]: raw });
  const r = readFeiyuVitality({ home: '/h', now: NOW, staleMs: 30 * 60_000, fs });
  assert.equal(r.available, false);
  assert.equal(r.reason, 'stale');
});

test('契约带 schemaVersion：1 接受、缺省按 v1、不认识的版本判不可用', () => {
  const ok = makeFs({ [contractPath('/h')]: contract({ schemaVersion: 1 }) });
  assert.equal(readFeiyuVitality({ home: '/h', now: NOW, fs: ok }).available, true);
  const legacy = makeFs({ [contractPath('/h')]: contract() });
  assert.equal(readFeiyuVitality({ home: '/h', now: NOW, fs: legacy }).available, true);
  const future = makeFs({ [contractPath('/h')]: contract({ schemaVersion: 2 }) });
  const r = readFeiyuVitality({ home: '/h', now: NOW, fs: future });
  assert.equal(r.available, false);
  assert.equal(r.reason, 'unsupported-version');
});

test('detectFeiyuLife 只看契约文件是否存在', () => {
  assert.equal(detectFeiyuLife({ home: '/h', fs: makeFs() }), false);
  const fs = makeFs({ [contractPath('/h')]: contract() });
  assert.equal(detectFeiyuLife({ home: '/h', fs }), true);
});

test('resolveHome 优先 DSH_HOME，缺省回退 ~/.dsh', () => {
  assert.equal(resolveHome({ DSH_HOME: '/custom/home' }, '/u'), '/custom/home');
  assert.equal(resolveHome({}, '/u/me'), join('/u/me', '.dsh'));
});
