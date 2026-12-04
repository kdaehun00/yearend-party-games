'use strict';

// 화면 버전 감시의 판단 함수(public/js/version.js). 브라우저 전역을 쓰지 않는 순수 모듈이라 그대로 불러 검증한다.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'version.js')).href);

test('같은 버전이면 아무것도 하지 않는다', async () => {
  const { decide } = await load();
  assert.equal(decide('aaaaaaaaaaaa', 'aaaaaaaaaaaa', null), 'ok');
  // 예전에 다른 버전으로 새로고침한 기록이 있어도 같다
  assert.equal(decide('aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'aaaaaaaaaaaa'), 'ok');
  assert.equal(decide('aaaaaaaaaaaa', 'aaaaaaaaaaaa', null, false), 'ok');
});

test('버전이 바뀌었고 그 버전으로 새로고침한 적이 없으면 새로고침한다', async () => {
  const { decide } = await load();
  assert.equal(decide('aaaaaaaaaaaa', 'bbbbbbbbbbbb', null), 'reload');
  assert.equal(decide('aaaaaaaaaaaa', 'bbbbbbbbbbbb', undefined), 'reload');
  // 다른 버전으로 새로고침한 기록은 막지 않는다(배포가 두 번 이어진 경우)
  assert.equal(decide('bbbbbbbbbbbb', 'cccccccccccc', 'bbbbbbbbbbbb'), 'reload');
});

test('이미 그 버전으로 새로고침했으면 되풀이하지 않고 안내만 한다', async () => {
  const { decide } = await load();
  assert.equal(decide('aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'bbbbbbbbbbbb'), 'warn');
});

test('새로고침한 버전을 기록할 수 없으면(sessionStorage 불가) 안내만 한다', async () => {
  const { decide } = await load();
  assert.equal(decide('aaaaaaaaaaaa', 'bbbbbbbbbbbb', null, false), 'warn');
});

test('버전을 받지 못했으면(404·네트워크 오류·잘못된 응답) 아무것도 하지 않는다', async () => {
  const { decide } = await load();
  for (const bad of [null, undefined, '', 0, 12, {}, []]) {
    assert.equal(decide(bad, 'bbbbbbbbbbbb', null), 'ok');
    assert.equal(decide('aaaaaaaaaaaa', bad, null), 'ok');
    assert.equal(decide(bad, bad, null, false), 'ok');
  }
});
