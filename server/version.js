'use strict';

// 화면 버전: public/ 파일들의 내용 해시. 배포로 화면 코드가 바뀌었는지 열려 있는 화면이 알아내는 데 쓴다.
// 환경 변수·git 정보 없이 파일 내용만으로 정하므로 내용이 같으면 재시작해도, 어느 기기에서도 같은 값이다.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const NO_VERSION = 'none';

/** dir 아래 파일의 상대 경로(구분자는 항상 '/')를 모은다. 점으로 시작하는 이름은 정적 서빙에서도 빠지므로 건너뛴다. */
function listFiles(dir, prefix, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    // 심볼릭 링크는 가리키는 대상으로 본다.
    const stat = entry.isSymbolicLink() ? fs.statSync(full) : entry;
    if (stat.isDirectory()) listFiles(full, rel, out);
    else if (stat.isFile()) out.push({ rel, full });
  }
  return out;
}

/**
 * publicDir 아래 모든 파일의 "상대 경로 + 내용"을 경로 순으로 sha256에 넣은 값의 앞 12자리(hex).
 * 디렉터리가 없으면 'none'. 기동할 때 한 번만 부른다(동기 읽기).
 */
function computeBuildVersion(publicDir) {
  let files;
  try {
    if (typeof publicDir !== 'string' || !fs.statSync(publicDir).isDirectory()) return NO_VERSION;
    files = listFiles(publicDir, '', []);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return NO_VERSION;
    throw err;
  }
  // 로케일에 따라 달라지지 않게 문자 코드 순으로 정렬한다.
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const content = fs.readFileSync(file.full);
    // 경로와 내용의 경계가 섞이지 않게 구분자와 길이를 함께 넣는다.
    hash.update(`${file.rel}\0${content.length}\0`);
    hash.update(content);
  }
  return hash.digest('hex').slice(0, 12);
}

module.exports = { computeBuildVersion, NO_VERSION };
