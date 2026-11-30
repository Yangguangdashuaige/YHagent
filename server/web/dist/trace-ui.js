'use strict';
const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = value => Number.isFinite(value) ? (value < 1000 ? value + ' ms' : (value / 1000).toFixed(2) + ' s') : '—';
const traceID = /^t_[a-f0-9]{16}$/;
const sourceNames = { text:'桌宠文字', voice:'桌宠语音', live:'直播', touch:'触碰', replay:'断线回放', web:'网页/通用接口', legacy:'旧版兼容', unknown:'历史', other:'其他版本' };
const names = { request_decode:'解码与会话校验', queue:'全局排队', session_lock:'会话锁', wal_replay:'回合回放',
  mic_ready:'麦克风就绪', first_audio:'首段音频', asr_preview:'转录预览', ptt_release:'松开说话键', asr_ready:'转录完成',
  request:'发送请求', headers:'收到响应头', first_chunk:'收到首段文字', first_render:'界面显示首字', done:'结束传输' };
const outcomeNames = { ok:'成功', error:'失败', replayed:'回放完成', cancelled:'用户取消/断开',
  queue_cancelled:'排队取消', queue_timeout:'排队超时', session_busy:'会话忙', upstream_timeout:'上游超时',
  upstream_error:'上游调用失败', tool_round_limit:'达到工具轮数上限', timeout:'超时', no_image:'无截图', not_acquired:'未取得锁',
  disconnected:'连接关闭', insufficient:'证据不足' };
const labelOf = (map, key) => Object.hasOwn(map, key) ? map[key] : key;
const table = (heads, lines) => '<div class="scroll"><table><thead><tr>' +
  heads.map(head => '<th>' + esc(head) + '</th>').join('') + '</tr></thead><tbody>' +
  lines.map(row => '<tr>' + row.map(cell => '<td>' + cell + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
const section = (title, body) => '<section><h3>' + esc(title) + '</h3>' + body + '</section>';
let rows = [];
let events = [];
let selected = new URLSearchParams(location.search).get('trace') || '';
let detailRequest = 0;
let listRequest = 0;
let statsRequest = 0;
let eventRequest = 0;

async function api(path) {
  const access = $('accessToken').value.trim() || localStorage.getItem('yh_token') || '';
  if (!access) throw new Error('请输入管理员账号访问令牌或访问码。');
  const admin = $('adminToken').value.trim();
  const response = await fetch(path, {
    cache: 'no-store',
    headers: { Authorization:'Bearer ' + access, ...(admin ? {'X-Admin-Token':admin} : {}) },
  });
  if (response.status === 401) throw new Error('访问令牌无效。');
  if (response.status === 403) throw new Error('需要管理员账号或管理员口令。');
  if (response.status === 404) throw new Error('记录不存在或已超出保留期限。');
  if (!response.ok) throw new Error('接口暂不可用（HTTP ' + response.status + '）。');
  return response.json();
}

function showList() {
  const keyword = $('kw').value.trim().toLowerCase();
  const status = $('fStatus').value;
  const mode = $('fMode').value;
  const filtered = rows.filter(row => (status === 'all' || (status === 'ok' && row.ok) ||
    (status === 'fail' && !row.ok) || (status === 'down' && row.rating === -1)) &&
    (mode === 'all' || (mode === 'plan' ? row.mode === 'plan' : row.mode !== 'plan')) &&
    (!keyword || [row.trace_id,row.input_id,row.client_version,row.source,row.outcome].some(value => value?.toLowerCase().includes(keyword))));
  $('filterCount').textContent = filtered.length + ' / ' + rows.length + ' 条';
  $('list').innerHTML = filtered.length ? table(['时间','Trace ID','入口 / 版本','状态','服务耗时','首字','token','反馈'], filtered.map(row => [
    esc(row.ts?.replace('T',' ')),
    traceID.test(row.trace_id) ? '<button type="button" class="link" data-open="' + esc(row.trace_id) + '">' + esc(row.trace_id) + '</button>' : esc(row.trace_id),
    esc(labelOf(sourceNames,row.source) + (row.client_version ? ' / ' + row.client_version : '')),
    esc(labelOf(outcomeNames,row.outcome)), fmt(row.total_ms), fmt(row.first_tok_ms), esc(row.total_tokens), row.rating === -1 ? '点踩' : row.rating === 1 ? '点赞' : '—',
  ])) : '<div class="empty">暂无符合条件的回合</div>';
}

async function loadList() {
  const request = ++listRequest;
  $('error').textContent = '';
  try {
    const data = await api('/v1/traces?limit=' + encodeURIComponent($('limit').value));
    if (request !== listRequest) return;
    rows = data.traces;
    showList();
    $('filters').classList.remove('hidden');
    $('loginHint').classList.add('hidden');
    void loadStats();
    if (traceID.test(selected)) void openTrace(selected, false);
  } catch (error) {
    if (request !== listRequest) return;
    detailRequest++;
    statsRequest++;
    rows = []; showList(); $('detail').replaceChildren();
    $('stats').classList.add('hidden');
    $('error').textContent = error.message;
  }
}

async function loadStats() {
  const request = ++statsRequest;
  try {
    const { groups } = await api('/v1/traces/stats?hours=' + encodeURIComponent($('hours').value));
    if (request !== statsRequest) return;
    $('stats').classList.remove('hidden');
    $('stats').innerHTML = '<div class="hint">服务端全窗口统计，与下方列表上限无关。P95 按 100 ms 桶向上取整，上限 300 s。</div>' +
      table(['入口','客户端版本','次数','失败','取消','总 token','服务端 P95','模型首字 P95（样本）','客户端首字 P95（样本）','松键后转录 P95（样本）'], groups.map(g => [
        esc(labelOf(sourceNames,g.source)), esc(g.version || '—'), esc(g.count), esc(g.failures), esc(g.cancelled), esc(g.tokens),
        fmt(g.p95_ms), fmt(g.p95_first_ms) + ' (' + esc(g.first_count) + ')',
        fmt(g.p95_client_first_ms) + ' (' + esc(g.client_first_count) + ')', fmt(g.p95_asr_ms) + ' (' + esc(g.asr_count) + ')',
      ]));
  } catch (error) {
    if (request !== statsRequest) return;
    $('stats').classList.remove('hidden');
    $('stats').textContent = '窗口统计暂不可用。' + error.message;
  }
}

function detailMarkup(d) {
  const client = Object.entries(d.client?.ms || {}).sort((a,b) => a[1] - b[1]);
  const stages = [
    ...(d.stages ?? []),
    ...(d.llm ?? []).map(x => ({name:'模型第 ' + x.round + ' 轮',offset_ms:x.offset_ms,ms:x.ms})),
    ...(d.tools ?? []).map(x => ({...x,outcome:x.outcome || (x.ok ? 'ok' : 'error')})),
  ].sort((a,b) => (a.offset_ms ?? 0) - (b.offset_ms ?? 0));
  const total = Math.max(1, d.total_ms);
  let html = '<h2>' + esc(d.trace_id) + ' · ' + esc(labelOf(outcomeNames,d.outcome || (d.ok ? 'ok' : 'error'))) + '</h2>';
  html += '<div class="meta">客户端输入 ID ' + esc(d.client?.input_id || d.input_id || '—') +
    ' · 缓存命中 ' + esc(d.cache_hits ?? 0) + ' · 旧行情缓存 ' + esc(d.stale_served ?? 0) +
    (d.continued_from && traceID.test(d.continued_from) ? ' · 续传自 <button data-open="' + esc(d.continued_from) + '">' + esc(d.continued_from) + '</button>' : '') + '</div>';
  html += '<div class="detail-actions"><button id="copyTrace" type="button">复制详情链接</button><button data-events="' +
    esc(d.trace_id) + '">查看关联事件</button></div>';
  html += section('客户端时间线（相对输入开始）', client.length ? table(['阶段','偏移'], client.map(([k,v]) =>
    [esc(labelOf(names,k)),fmt(v)])) + (d.client.ms.asr_ready != null && d.client.ms.ptt_release != null ?
    '<p class="hint">松键后转录耗时 ' + fmt(d.client.ms.asr_ready - d.client.ms.ptt_release) + '</p>' : '') :
    '<p class="hint">未收到客户端时间数据。旧客户端、未送达响应头或提前退出可能没有报告。</p>');
  html += section('服务端时间线（相对 HTTP 入口，工具可并行）',
    table(['阶段','偏移','耗时','结果','时间线'], stages.map(x => {
      const left = Math.max(0, Math.min(100, 100 * (x.offset_ms ?? 0) / total));
      const width = Math.min(100-left, Math.max(1, 100*x.ms/total));
      return [esc(labelOf(names,x.name)),fmt(x.offset_ms),fmt(x.ms),esc(labelOf(outcomeNames,x.outcome) || '—'),
        '<div class="timeline-track"><span class="timeline-bar" style="margin-left:' + left + '%;width:' + width + '%"></span></div>'];
    })) + (d.first_token_seen || d.first_tok_ms > 0 ? '<p class="hint">模型首段输出 ' + fmt(d.first_tok_ms) + '</p>' : ''));
  if (d.llm?.length) html += section('模型用量', table(['轮次','输入','输出','缓存 token','历史估算','工具结果估算'], d.llm.map(x => [
    esc(x.round),esc(x.prompt_tokens ?? '—'),esc(x.completion_tokens ?? '—'),esc(x.cached_tokens ?? '—'),
    esc(x.history_estimate ?? '—'),esc(x.tool_result_estimate ?? '—'),
  ])));
  if (d.retrieval?.length) html += section('知识检索', table(['模式','向量','检索','重排','证据','候选 / 已展示'], d.retrieval.map(x => [
    esc(x.mode),esc(x.embedding) + ' ' + fmt(x.embedding_ms),fmt(x.search_ms),esc(x.rerank) + ' ' + fmt(x.rerank_ms),
    esc(labelOf(outcomeNames,x.evidence)) + ' · 缺失 ' + esc(x.missing_terms),
    esc(x.matches?.join(', ') || '—') + '<br>' + esc(x.exposed?.join(', ') || '—'),
  ])) + '<p class="hint">回答中识别到的显式引用 ' + esc(d.cited?.join(', ') || '无') + '。来源卡片不代表模型实际引用。</p>');
  if (d.dialogue?.length) html += section('脱敏对话预览', '<pre>' + esc(d.dialogue.map(x => x.role + ' · ' + x.text).join('\n\n')) + '</pre>');
  if (d.rating === -1) html += section('点踩 · 整理成回归用例', '<p class="hint">请填写可公开复现的问题和正确判定词。不会自动导入玩家原文。</p>' +
    '<label>复现问题 <input id="draftQuestion" maxlength="240"></label><br><label>正确判定词（逗号分隔） <input id="draftAnswer" maxlength="240"></label><br>' +
    '<label>禁止出现（可选） <input id="draftForbid" maxlength="240"></label><br><button id="copyDraft">复制 JSONL 草稿</button>');
  return html + '<p id="detailMsg" class="hint" role="status"></p>';
}

async function openTrace(id, updateLocation = true) {
  if (!traceID.test(id)) return;
  const request = ++detailRequest;
  selected = id;
  if (updateLocation) {
    const target = new URL(location.href); target.searchParams.set('trace', id);
    history.replaceState(null, '', target);
  }
  $('detail').textContent = '正在读取 ' + id;
  try {
    const detail = await api('/v1/traces/' + id);
    if (request !== detailRequest) return;
    $('detail').innerHTML = detailMarkup(detail);
  } catch (error) {
    if (request === detailRequest) $('detail').textContent = error.message;
  }
}

function showEvents() {
  const term = $('evKw').value.trim().toLowerCase();
  const filtered = events.filter(e => !term || [e.event,e.trace_id,e.session_id].some(v => v?.toLowerCase().includes(term)));
  $('evCount').textContent = filtered.length + ' / ' + events.length + ' 条';
  $('evList').innerHTML = filtered.map(e => '<div class="ev"><span class="lvl">' + esc(e.level) + '</span><div class="body"><span class="evt">' +
    esc(e.event) + '</span><span class="ts">' + esc(e.ts) + '</span> ' +
    (traceID.test(e.trace_id) ? '<button class="ref" data-open="' + esc(e.trace_id) + '">' + esc(e.trace_id) + '</button>' : '') +
    '<div class="flds">' + esc(Object.entries(e.fields || {}).map(([k,v]) => k + '=' + v).join(' · ')) + '</div></div></div>').join('') ||
    '<div class="empty">暂无匹配事件</div>';
}

async function loadEvents() {
  const request = ++eventRequest;
  $('evError').textContent = '';
  try {
    const data = await api('/v1/events?limit=' + encodeURIComponent($('limit').value));
    if (request !== eventRequest) return;
    events = data.events; showEvents();
  } catch (error) {
    if (request === eventRequest) { events = []; showEvents(); $('evError').textContent = error.message; }
  }
}

function switchTab(isTrace) {
  $('traceView').classList.toggle('hidden', !isTrace);
  $('eventsView').classList.toggle('hidden', isTrace);
  $('tabTrace').classList.toggle('active', isTrace);
  $('tabEvents').classList.toggle('active', !isTrace);
}

async function copy(text, message) {
  try { await navigator.clipboard.writeText(text); $('detailMsg').textContent = message; }
  catch { $('detailMsg').textContent = '无法自动复制，请手动复制：' + text; }
}

document.addEventListener('click', e => {
  const open = e.target.closest('[data-open]');
  const related = e.target.closest('[data-events]');
  if (open) { switchTab(true); void openTrace(open.dataset.open); }
  if (related) { switchTab(false); $('evKw').value = related.dataset.events; void loadEvents(); }
  if (e.target.id === 'copyTrace') {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set('trace', selected);
    void copy(url.href, '已复制详情链接，查看者仍需管理员权限。');
  }
  if (e.target.id === 'copyDraft') {
    const split = s => [...new Set(s.split(/[，,]/).map(x => x.trim()).filter(Boolean))];
    const question = $('draftQuestion').value.trim();
    const answer = split($('draftAnswer').value);
    if (!question || !answer.length) { $('detailMsg').textContent = '请填写问题和正确判定词。'; return; }
    const row = {id:'A00',turns:[question],tools_any:[],answer_any:answer};
    const forbid = split($('draftForbid').value);
    if (forbid.length) row.forbid = forbid;
    void copy(JSON.stringify(row), '草稿已复制。审核内容、补充工具断言并换成未使用的编号后加入 agent.golden.jsonl。');
  }
});
$('tabTrace').onclick = () => switchTab(true);
$('tabEvents').onclick = () => { switchTab(false); void loadEvents(); };
$('refreshBtn').onclick = () => { void loadList(); if (!$('eventsView').classList.contains('hidden')) void loadEvents(); };
for (const name of ['accessToken','adminToken']) $(name).onkeydown = e => { if (e.key === 'Enter') $('refreshBtn').click(); };
for (const name of ['kw','fStatus','fMode']) $(name).addEventListener('input', showList);
$('hours').onchange = loadStats;
$('evKw').oninput = showEvents;
if (localStorage.getItem('yh_token')) void loadList(); else $('loginHint').classList.remove('hidden');
