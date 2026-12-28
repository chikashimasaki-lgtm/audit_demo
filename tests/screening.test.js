// 画面の中の判定ロジックを、ブラウザなしで動かして確かめる。追加の部品は使わない。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const PAGES = [...fs.readdirSync(ROOT).filter((f) => f.endsWith('.html')),
  'assurance-map/index.html', 'zensu-audit/index.html'];
const inlineScripts = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)]
  .filter((m) => !/application\/(ld\+)?json/.test(m[1])).map((m) => m[2]);

// 画面の部品の代わり。何を呼んでも何も起きない
function stub() {
  const p = new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'value' ? '' : k === Symbol.iterator ? function* () {} : p),
    set: () => true, apply: () => p, construct: () => p,
  });
  return p;
}
function load(file, names) {
  const ctx = vm.createContext({ document: stub(), window: stub(), navigator: stub(), location: stub(),
    localStorage: stub(), sessionStorage: stub(), setTimeout: () => 0, alert: () => {} });
  for (const n of ['cfgThreshold', 'cfgNonDeduct', 'cfgGrace', 'cfgTax', 'out']) ctx[n] = stub();
  vm.runInContext(inlineScripts(read(file)).join('\n') + `;globalThis.__x={${names}}`, ctx);
  return ctx.__x;
}
const plain = (v) => JSON.parse(JSON.stringify(v));

test('すべての画面のプログラムに書き間違いがない', () => {
  for (const f of PAGES) for (const s of inlineScripts(read(f))) assert.doesNotThrow(() => new vm.Script(s), f);
});

test('画面どうしのリンク先がある', () => {
  for (const f of PAGES) {
    const html = read(f).replace(/<script[\s\S]*?<\/script>/g, '');
    for (const [, href] of html.matchAll(/(?:href|src)="([^"#?:]+)(?:[#?][^"]*)?"/g)) {
      let target = path.join(ROOT, path.dirname(f), href);
      if (href.endsWith('/')) target = path.join(target, 'index.html');
      assert.ok(fs.existsSync(target), `${f} → ${href}`);
    }
  }
});

test('入力データを外へ送る仕組みがない', () => {
  for (const f of PAGES) {
    assert.doesNotMatch(read(f), /\bfetch\s*\(|XMLHttpRequest|sendBeacon|new WebSocket|<script[^>]+src="(https?:)?\/\//, f);
  }
});

for (const file of ['audit-screening.html', 'internal-assessments.html', 'cybersecurity-assessment.html']) {
  test(`${file}: 全ルールが全サンプル行でエラーなく判定できる`, () => {
    const x = load(file, 'LIBRARY,compileDef,rowsFromData,buildArgs');
    assert.ok(x.LIBRARY.some((d) => (d.data || []).length), 'サンプルがない');
    assert.ok(x.LIBRARY.some((d) => x.compileDef(d).compiled.length), 'ルールがない');
    for (const def of x.LIBRARY) {
      const ctx = x.compileDef(def);
      for (const row of x.rowsFromData(ctx, def.data || [])) {
        const args = x.buildArgs(ctx, row);
        // 画面ではエラーが「該当なし」として隠れるので、ここでは直接呼んで拾う
        for (const c of ctx.compiled) assert.doesNotThrow(() => c.fn(...args), `${def.id} / ${c.rule.name}`);
      }
    }
  });
}

test('決裁権限逸脱サンプルが想定どおりの評価になる', () => {
  const x = load('audit-screening.html', 'BYID,compileDef,rowsFromData,runRows');
  const def = x.BYID['expense-authority'];
  const ctx = x.compileDef(def);
  const got = Object.fromEntries(x.runRows(ctx, x.rowsFromData(ctx, def.data)).map((a) => [a.row['申請ID'], a.grade]));
  assert.deepStrictEqual(plain(got), {
    'REQ-101': '適正', 'REQ-102': '要改善', 'REQ-103': '要改善', 'REQ-104': '注意', 'REQ-105': '要改善',
    'REQ-106': '要改善', 'REQ-107': '適正', 'REQ-108': '注意', 'REQ-109': '要改善', 'REQ-110': '要改善',
  });
});

test('交際費の判定: 税抜・インボイス・役職の境目', () => {
  const { audit } = load('kousaihi.html', 'audit');
  const cfg = { threshold: 10000, nonDeduct: 20, grace: 10, tax: 10 };
  const row = (o) => ({ 関連決裁番号: 'ADV-1', 支出日: '2026-06-02', 事前承認日: '2026-06-01', 精算決裁日: '2026-06-05',
    金額税込: '11000', 人数: '1', 社外人数: '1', インボイス: '登録', 店舗: '喫茶室', 申請科目: '会議費', 社内役職: '担当',
    社外役職: '担当者', 事後理由: '', 事前最終決裁者: '課長', 事前合議者: '係長', 精算最終決裁者: '課長', 精算合議者: '係長', ...o });
  const g = (o) => { const a = audit(row(o), cfg); return [a.judged, a.grade]; };
  assert.deepStrictEqual(plain(g({})), ['会議費', '適正'], '税抜ちょうど1万円');
  assert.deepStrictEqual(plain(g({ インボイス: '未登録' })), ['交際費', '要改善(軽微)'], '未登録は税抜額が増える');
  assert.deepStrictEqual(plain(g({ 社外人数: '0' })), ['交際費', '要改善(軽微)'], '社内だけの飲食');
  assert.deepStrictEqual(plain(g({ 店舗: '銀座の料亭', 社内役職: '役員' })), ['会議費', '要改善'], '高級店と役職の不整合');
  assert.deepStrictEqual(plain(g({ 関連決裁番号: '' }))[1], '要改善(軽微)', '事前申請なし');
});

test('CSV出力で数式として実行される文字を無害化する', () => {
  for (const file of ['audit-screening.html', 'internal-assessments.html', 'cybersecurity-assessment.html', 'kousaihi.html']) {
    const { csvCell_ } = load(file, 'csvCell_');
    for (const s of ['=1+1', '+1', '-1', '@x']) assert.strictEqual(csvCell_(s), `"'${s}"`, file);
    assert.strictEqual(csvCell_('a"b'), '"a""b"', file);
  }
});

test('全数監査のデモデータ: 50件、不備は毎5件目の10件', () => {
  const d = require(path.join(ROOT, 'zensu-audit/data.js'));
  assert.strictEqual(d.approvals.length, 50);
  assert.deepStrictEqual(d.meta.defectIds, Array.from({ length: 10 }, (_, i) => 'AP-' + String((i + 1) * 5).padStart(3, '0')));
  const ids = new Set(d.approvals.map((a) => a.approvalId));
  for (const r of [...d.journals, ...d.evidences]) assert.ok(ids.has(r.approvalId));
});
