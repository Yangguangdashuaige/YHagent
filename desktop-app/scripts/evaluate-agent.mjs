import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { connectDesktopYHagent } from '../src/yhagent.mjs';

const rows = (await readFile(new URL('../../server/eval/agent.golden.jsonl', import.meta.url), 'utf8'))
  .trim().split(/\r?\n/).map(line => JSON.parse(line));
assert.ok(rows.length >= 30);
assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
for (const row of rows) {
  assert.match(row.id, /^A\d{2,}$/);
  assert.ok(Number(row.id.slice(1)) > 0, '草稿必须分配未使用的正编号');
  assert.ok(row.turns.length && row.turns.every(term => typeof term === 'string' && term.trim()));
  assert.ok(row.tools_any.every(tool => /^(delta_|search_|web_search$|ask_user$)/.test(tool)));
  assert.ok(row.answer_any.length && row.answer_any.every(term => typeof term === 'string' && term.trim()));
  for (const key of ['answer_all', 'forbid']) {
    if (row[key] !== undefined) assert.ok(Array.isArray(row[key]) && row[key].every(term => typeof term === 'string' && term.trim()));
  }
}
if (process.argv.includes('--validate')) {
  console.log(`已验证 ${rows.length} 条 Agent 评测用例。`);
} else {
  await evaluate();
}

async function evaluate() {
  const url = process.env.YHAGENT_BASE_URL;
  const token = process.env.YHAGENT_TOKEN;
  assert.ok(url && token, '请先设置 YHAGENT_BASE_URL 与 YHAGENT_TOKEN。');
  const caseID = process.argv[2];
  const selected = caseID ? rows.filter(row => row.id === caseID.toUpperCase()) : rows;
  assert.ok(selected.length, '未找到该用例。');
  let passed = 0;
  for (const row of selected) {
    let session;
    let tools;
    let tokens = 0;
    let clarification;
    const nativeOnly = (endpoint, options) => {
      if (endpoint.endsWith('/chat/completions')) throw new Error('评测需要新版 Go 服务。');
      return fetch(endpoint, options);
    };
    const chat = connectDesktopYHagent({ url, token, getSession: () => session, saveSession: id => { session = id; } }, nativeOnly);
    const started = performance.now();
    let answer;
    try {
      for (const text of row.turns) {
        tools = new Set();
        clarification = '';
        answer = await chat({
          text, spoken: row.spoken, source: 'user', signal: AbortSignal.timeout(100000), onText: () => {},
          onTool(call) {
            if (call.name === 'pet_ask') clarification = JSON.parse(call.arguments).question || '';
            return '已显示澄清选项。';
          },
          onMetadata(metadata) {
            if (metadata.tool) tools.add(metadata.tool);
            if (metadata.usage) tokens += metadata.usage.total;
          },
        });
      }
      const normalized = (answer + '\n' + clarification).toLowerCase();
      const ok = (row.tools_any.length === 0 || row.tools_any.some(name => tools.has(name))) &&
        row.answer_any.some(term => normalized.includes(term.toLowerCase())) &&
        (row.answer_all ?? []).every(term => normalized.includes(term.toLowerCase())) &&
        !(row.forbid ?? []).some(term => normalized.includes(term.toLowerCase()));
      if (ok) passed++;
      console.log(`${row.id} ${ok ? 'PASS' : 'FAIL'} tools=${[...tools].join(',')} tokens=${tokens} ms=${Math.round(performance.now() - started)}`);
    } catch (error) { console.log(`${row.id} ERROR ${error.name}`); }
  }
  console.log(`通过 ${passed}/${selected.length}。`);
  if (passed !== selected.length) process.exitCode = 1;
}
