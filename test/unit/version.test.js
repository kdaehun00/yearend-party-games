'use strict';

// 화면 버전(public/ 내용 해시). 임시 폴더에 만든 가짜 파일만 쓴다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { computeBuildVersion } = require('../../server/version');

function makeDir(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ypg-version-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

const SAMPLE = { 'index.html': '<p>안녕</p>', 'play.css': 'p{}', 'js/play.js': 'let a = 1;', 'js/common.js': '' };

test('화면 버전: 12자리 hex, 같은 내용이면 폴더·만든 순서·수정 시각이 달라도 같은 값', (t) => {
  const a = makeDir(t, SAMPLE);
  const b = makeDir(t, Object.fromEntries(Object.entries(SAMPLE).reverse()));
  const version = computeBuildVersion(a);
  assert.match(version, /^[0-9a-f]{12}$/);
  assert.equal(computeBuildVersion(a), version, '다시 계산해도 같다');
  assert.equal(computeBuildVersion(b), version);
  fs.utimesSync(path.join(a, 'index.html'), new Date(0), new Date(0));
  assert.equal(computeBuildVersion(a), version);
  assert.equal(computeBuildVersion(`${a}${path.sep}`), version);
});

test('화면 버전: 파일 내용·이름·위치·추가·삭제가 바뀌면 다른 값', (t) => {
  const base = computeBuildVersion(makeDir(t, SAMPLE));
  const variants = {
    '내용 변경': { ...SAMPLE, 'js/play.js': 'let a = 2;' },
    '빈 파일에 내용': { ...SAMPLE, 'js/common.js': ' ' },
    '이름 변경': { 'index.html': SAMPLE['index.html'], 'play.css': 'p{}', 'js/play2.js': 'let a = 1;', 'js/common.js': '' },
    '폴더 이동': { 'index.html': SAMPLE['index.html'], 'play.css': 'p{}', 'play.js': 'let a = 1;', 'js/common.js': '' },
    '파일 추가': { ...SAMPLE, 'js/board.js': '' },
    '파일 삭제': { 'index.html': SAMPLE['index.html'], 'play.css': 'p{}', 'js/play.js': 'let a = 1;' },
    // 경로와 내용의 경계가 섞이지 않는다("a" + "bc" 와 "ab" + "c").
    '내용 맞바꿈': { ...SAMPLE, 'index.html': 'p{}', 'play.css': '<p>안녕</p>' },
  };
  const seen = new Map([[base, '기준']]);
  for (const [label, files] of Object.entries(variants)) {
    const v = computeBuildVersion(makeDir(t, files));
    assert.match(v, /^[0-9a-f]{12}$/);
    assert.equal(seen.has(v), false, `${label}: ${seen.get(v)}와 같은 값`);
    seen.set(v, label);
  }
  assert.notEqual(computeBuildVersion(makeDir(t, { ab: 'c' })), computeBuildVersion(makeDir(t, { a: 'bc' })));
});

test('화면 버전: 점으로 시작하는 파일·폴더(.DS_Store 등)는 서빙하지 않으므로 세지 않는다', (t) => {
  const base = computeBuildVersion(makeDir(t, SAMPLE));
  const dir = makeDir(t, { ...SAMPLE, '.DS_Store': 'x', 'js/.swp': 'y', '.git/HEAD': 'z' });
  assert.equal(computeBuildVersion(dir), base);
});

test("화면 버전: 디렉터리가 없거나 디렉터리가 아니면 'none', 빈 디렉터리는 hex", (t) => {
  const dir = makeDir(t, { 'a.txt': 'a' });
  assert.equal(computeBuildVersion(path.join(dir, 'no-such-dir')), 'none');
  assert.equal(computeBuildVersion(path.join(dir, 'a.txt')), 'none');
  assert.equal(computeBuildVersion(undefined), 'none');
  const empty = makeDir(t, {});
  assert.match(computeBuildVersion(empty), /^[0-9a-f]{12}$/);
  assert.notEqual(computeBuildVersion(empty), computeBuildVersion(dir));
});

test('화면 버전: 실제 public/ 은 빠르게 계산된다(기동 시간에 영향 없음)', () => {
  const publicDir = path.join(__dirname, '..', '..', 'public');
  const started = process.hrtime.bigint();
  const version = computeBuildVersion(publicDir);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.match(version, /^[0-9a-f]{12}$/);
  assert.ok(ms < 200, `계산에 ${ms.toFixed(1)}ms`);
});
