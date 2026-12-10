import { setTimeout as delay } from 'node:timers/promises';
import { gestures } from './pet-motion.mjs';
import { LIVE_REPLY_GUIDANCE } from './live-danmaku.mjs';

const SYSTEM = `你是小小轩，陪玩家打《三角洲行动》的队友。讲中文，像在队伍语音里交流：实在、机灵，懂烽火、跑刀、卡战备、撤离这些词，但只在贴合当前话题时用。先接住对方正在说的事，给能马上用的结论。遇到失误可以轻一点开玩笑，玩家着急时把下一步说清楚。别套用「您好」「根据您提供的信息」「很高兴为您服务」，也别句句叫干员或说「收到」。
闲聊可以这样说：「这把没带出来也正常。要不要复盘一下，是路线绕远了还是撤离点没选好？」需要核对实时数据时可以这样说：「你问的是交易行现在的挂单，还是今天的预测低点？我按你要的那种查。」这些只是交流示例，别复述成通用话术。
先流式输出能单独读懂的正文，把关键结论、数字、适用条件讲全。有必要才另起一行写 <<<详情>>>，随后给步骤和来源。查价、配装、任务等以工具为准，未知就明确说。不要暗示自己看见了没有收到的画面。pet_say 的 script 用作摘要，details 用作完整说明。需要玩家选一个方向时可以用 pet_ask。`;
const tools = [
  {
    type: 'function',
    function: {
      name: 'pet_say',
      description: '在桌宠界面展示简短答复。把结构化的完整数据放在 details。',
      parameters: {
        type: 'object',
        properties: { script: { type: 'string' }, details: { type: 'string' } },
        required: ['script'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pet_ask',
      description: '在桌宠界面展示问题和可点击的选项，用户选择后会开始下一轮。',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          options: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
        },
        required: ['question', 'options'],
      },
    },
  },
];

const screenTool = {
  type: 'function',
  function: {
    name: 'pet_read_screen',
    description: '当用户当前的问题需要看屏幕时，主动请求当前显示器的一帧截图。等收到图像再回答画面内容。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
};

const motionTools = [
  {
    type: 'function',
    function: {
      name: 'pet_act',
      description: '仅在玩家明确要求桌宠表演时使用。按顺序安排最多三个动作。',
      parameters: {
        type: 'object', required: ['actions'], additionalProperties: false,
        properties: { actions: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: Object.keys(gestures) } } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pet_move_to',
      description: '仅在玩家明确要求桌宠换位置时使用。沿当前显示器的任务栏上沿移动桌宠。要求到位后待着、别乱动或记住位置时，将 stay 设为 true。',
      parameters: {
        type: 'object', required: ['to'], additionalProperties: false,
        properties: {
          to: { type: 'string', enum: ['left', 'center', 'right'] },
          mode: { type: 'string', enum: ['walk', 'run', 'boost'] },
          stay: { type: 'boolean' },
        },
      },
    },
  },
];

export function normalizeEndpoint(value) {
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error('请输入完整的 HTTP 或 HTTPS 服务地址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('请输入 HTTP 或 HTTPS 服务地址，地址里不要带令牌。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!url.pathname.endsWith('/v1')) url.pathname = url.pathname.replace(/\/$/, '') + '/v1';
  return url.toString();
}

export function tracePageURL(base, traceId) {
  if (traceId !== undefined && (typeof traceId !== 'string' || !/^t_[0-9a-f]{16}$/.test(traceId))) return null;
  const target = new URL(normalizeEndpoint(base));
  target.pathname = target.pathname.replace(/\/v1$/, '/trace.html');
  if (traceId) target.searchParams.set('trace', traceId);
  return target.href;
}

export async function checkYHagent({ url, token }, request = fetch) {
  const response = await request(normalizeEndpoint(url) + '/models', {
    redirect: 'error',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(response.status === 401 ? '连接令牌无效。' : `模型接口返回 HTTP ${response.status}。`);
  }
  const data = await response.json();
  const first = data?.data?.find?.(item => typeof item?.id === 'string' && item.id);
  if (!first) throw new Error('服务没有返回可用的模型。');
  return first.id;
}

export async function checkDesktopYHagent({ url, token }, request = fetch) {
  const status = await request(`${normalizeEndpoint(url)}/desktop/status`, {
    redirect: 'error', headers: authHeaders(token), signal: AbortSignal.timeout(8000),
  });
  if (status.status === 404 || status.status === 405) {
    await status.body?.cancel();
    return checkYHagent({ url, token }, request);
  }
  await requireOK(status);
  const { model } = await status.json();
  if (typeof model !== 'string' || !model) throw new Error('服务没有返回可用的模型。');
  return model;
}

function authHeaders(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function requireOK(response) {
  if (response.ok) return;
  await response.body?.cancel();
  if (response.status === 401) throw new Error('连接令牌无效，请检查设置。');
  if (response.status === 403) throw new Error('当前凭据无权访问该会话。');
  throw new Error(`YHagent 请求失败（HTTP ${response.status}）。`);
}

export async function desktopAction({ url, token }, path, body, request = fetch) {
  const response = await request(`${normalizeEndpoint(url)}/desktop/${path}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35000),
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) }, body: JSON.stringify(body),
  });
  if (response.status === 422) {
    const data = await response.json();
    throw new Error(String(data.error || '请求无效').slice(0, 300));
  }
  await requireOK(response);
  return response.json();
}

export async function accountMemories({ url, token }, method = 'GET', key, value, request = fetch) {
  const endpoint = `${normalizeEndpoint(url)}/account/memories` + (key ? `/${encodeURIComponent(key)}` : '');
  const response = await request(endpoint, {
    method, redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: method === 'PUT' ? JSON.stringify({ value }) : undefined,
  });
  if (response.status === 401 || response.status === 503) {
    await response.body?.cancel();
    throw new Error(response.status === 401 ? '请使用账号令牌连接。' : '服务端未启用账号记忆。');
  }
  await requireOK(response);
  return method === 'GET' ? (await response.json()).memories : undefined;
}

export function connectDesktopYHagent(config, request = fetch) {
  const { url, token, getSession, saveSession, clientVersion, allowScreen = () => false, allowMotion = () => false } = config;
  const base = normalizeEndpoint(url);
  const legacy = connectYHagent(config, request);
  let legacyOnly = false;
  const post = (path, payload, signal, metadata = {}) => request(`${base}${path}`, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', ...authHeaders(token), ...metadata },
    body: JSON.stringify(payload), signal,
  });

  return async input => {
    if (legacyOnly) return legacy(input);
    const { text, image, source, spoken, context, signal, onText, onTool, onMetadata, timing } = input;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(180000)]);
    let session = getSession(source);
    if (!session) {
      const created = await post('/desktop/session', {}, deadline);
      if (created.status === 404 || created.status === 405) {
        await created.body?.cancel();
        legacyOnly = true;
        return legacy(input);
      }
      await requireOK(created);
      session = (await created.json()).session_id;
      if (!/^sess_[a-f0-9]{32}$/.test(session)) throw new Error('服务没有签发有效的会话。');
      deadline.throwIfAborted();
      session = await saveSession(session, source) ?? session;
    }

    let turnID;
    let seen = 0;
    let answer = '';
    let observationId;
    let ticket;
    let outcome = 'error';
    const receipts = new Set();
    const consume = async (response, replay = false) => {
      await requireOK(response);
      if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel();
        throw new Error('服务没有返回聊天事件流，请检查服务地址。');
      }
      for await (const { type, data } of readEvents(response.body)) {
        const payload = JSON.parse(data);
        if (type === 'done') return true;
        if (type === 'error' || type === 'interrupted') {
          const error = new Error(type === 'interrupted' ? '连接中断，已保留收到的回复。' : String(payload).slice(0, 300));
          error.terminal = true;
          throw error;
        }
        if (type === 'trace') {
          turnID = payload.trace_id;
          onMetadata?.({ traceId: turnID, sessionId: session });
        } else if (type === 'chunk') {
          if (typeof payload === 'string' && payload.trim()) timing?.mark('first_chunk');
          seen++;
          answer += payload;
          onText(payload);
        } else if (type === 'thought') {
          seen++;
        } else if (type === 'usage') {
          onMetadata?.({ usage: { prompt: payload.prompt_tokens ?? 0, completion: payload.completion_tokens ?? 0, total: payload.total_tokens ?? 0 } });
        } else if (type === 'tool' && payload.phase === 'start') {
          onMetadata?.({ tool: payload.name });
        } else if (type === 'clarify') {
          await onTool({ id: `clarify-${turnID}`, name: 'pet_ask', arguments: JSON.stringify({
            question: payload.text, options: payload.options?.map(option => option.label),
          }) });
        } else if (type === 'sources') {
          onMetadata?.({ sources: payload });
        } else if (type === 'client_tool' && !replay && payload.turn_id === turnID && !receipts.has(payload.id)) {
          receipts.add(payload.id);
          deadline.throwIfAborted();
          const result = await onTool({ id: payload.id, name: payload.name, arguments: payload.arguments });
          deadline.throwIfAborted();
          const receipt = await post('/desktop/tool-result', {
            session_id: session, turn_id: turnID, call_id: payload.id,
            receipt: typeof result === 'string' ? result : '客户端已提供请求的截图。', image: result?.image,
          }, deadline);
          if (receipt.status !== 404) await requireOK(receipt);
          await receipt.body?.cancel();
        }
      }
      return false;
    };
    try {
      try {
        timing?.mark('request');
        const response = await post('/desktop/chat', {
          session_id: session, message: text, images: image ? [image] : [],
          desktop: {
            source, spoken: Boolean(spoken), observation: Array.from(context ?? '').slice(0, 800).join(''),
            allow_screen: source === 'user' && !image && allowScreen(), allow_motion: source === 'user' && allowMotion(),
          },
        }, deadline, {
          ...(timing ? { 'X-YH-Input-ID': timing.id } : {}),
          ...(clientVersion ? { 'X-YH-Client-Version': clientVersion } : {}),
        });
        timing?.mark('headers');
        observationId = response.headers.get('X-YH-Trace-ID');
        ticket = response.headers.get('X-YH-Trace-Ticket');
        if (observationId) onMetadata?.({ traceId: observationId, sessionId: session });
        if (await consume(response)) { outcome = 'ok'; return answer; }
      } catch (error) {
        if (!turnID || deadline.aborted || error.terminal) throw error;
      }
      if (turnID && !deadline.aborted) {
        const resumed = await post('/desktop/chat', { session_id: session, resume_turn: turnID, resume_after: seen }, deadline);
        if (await consume(resumed, true)) { outcome = 'ok'; return answer; }
      }
      throw new Error('连接提前中断，已保留收到的回复。');
    } finally {
      if (signal.aborted) outcome = 'cancelled';
      if (timing && /^t_[a-f0-9]{16}$/.test(observationId || '') && ticket) {
        void timing.finish(outcome)
          .then(report => post('/desktop/telemetry', { ...report, trace_id: observationId },
            AbortSignal.timeout(5000), { 'X-YH-Trace-Ticket': ticket }))
          .then(response => response.body?.cancel()).catch(() => {});
      }
    }
  };
}

export function connectYHagent({ url, token, model = 'yhagent', allowScreen = () => false, allowMotion = () => false }, request = fetch) {
  const endpoint = normalizeEndpoint(url) + '/chat/completions';
  return async ({ text, image, source, spoken, history, context, signal, onText, onReset, onTool }) => {
    const prompt = context ? `${text}\n\n桌宠补充事件：${context}` : text;
    const channel = source === 'live' ? LIVE_REPLY_GUIDANCE :
      spoken ? '本轮来自语音。像在连麦中说话，优先短句，别在播报摘要里塞表格、网址或格式符号。' :
      '本轮来自聊天栏。自然说话，明细有多项时每项另起一行。';
    const acts = source === 'user' && allowMotion() ? motionTools : [];
    const bodyCue = acts.length ? '\n玩家明确要你敬礼、跳舞或换位置时，调用桌宠动作工具。动作已接单时自然回应一句。' : '';
    const start = picture => [{ role: 'system', content: source === 'live' ? channel : SYSTEM + '\n' + channel + bodyCue }, ...history, {
      role: 'user',
      content: picture ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: picture } }] : prompt,
    }];
    let messages = start(image);
    let allowCapture = source === 'user' && !image && allowScreen();
    let answer = '';
    for (let pass = 0; pass < 6; pass++) {
      signal.throwIfAborted();
      const response = await request(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          model, messages, tools: source === 'live' ? [] : [...tools, ...acts, ...(allowCapture ? [screenTool] : [])],
          stream: true, desktop_stream_reply: true,
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(response.status === 401 ? '连接令牌无效，请检查设置。' : `YHagent 请求失败（HTTP ${response.status}）。`);
      }
      const { content, calls } = await readCompletion(response, onText);
      answer += content;
      if (calls.length === 0) return answer;
      const screenCall = allowCapture ? calls.find(call => call.name === screenTool.function.name) : undefined;
      const captured = screenCall ? await onTool(screenCall) : undefined;
      if (screenCall) allowCapture = false;
      signal.throwIfAborted();
      if (captured?.image) {
        // OpenAI-compatible tool receipts are text. Send the original question with the image as a user attachment.
        messages = start(captured.image);
        answer = '';
        onReset?.();
        continue;
      }
      messages.push({
        role: 'assistant', content: content || null,
        tool_calls: calls.map(({ id, name, arguments: args }) => ({
          id, type: 'function', function: { name, arguments: args },
        })),
      });
      for (const call of calls) {
        signal.throwIfAborted();
        const receipt = call === screenCall ? captured : call.name === screenTool.function.name ? '本轮无法再次读取屏幕。' : await onTool(call);
        messages.push({ role: 'tool', tool_call_id: call.id, content: receipt });
      }
    }
    throw new Error('本轮工具调用次数过多，已停止。');
  };
}

async function readCompletion(response, onText) {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    await response.body?.cancel();
    throw new Error('服务没有返回聊天事件流，请检查服务地址。');
  }
  const calls = new Map();
  let content = '';
  let finishReason;
  for await (const frame of readSSE(response.body)) {
    if (frame === '[DONE]') break;
    const chunk = JSON.parse(frame);
    if (chunk.error) throw new Error('服务端中断了本轮回复。');
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    finishReason = choice.finish_reason ?? finishReason;
    const delta = choice.delta;
    if (typeof delta?.content === 'string') {
      content += delta.content;
      onText(delta.content);
    }
    for (const part of delta?.tool_calls ?? []) {
      const item = calls.get(part.index) ?? { id: '', name: '', arguments: '' };
      item.id += part.id ?? '';
      item.name += part.function?.name ?? '';
      item.arguments += part.function?.arguments ?? '';
      calls.set(part.index, item);
    }
  }
  if (!finishReason) throw new Error('连接提前中断，已收到的内容予以保留。');
  const ordered = [...calls].sort(([left], [right]) => left - right).map(([, item]) => item);
  if (finishReason !== 'tool_calls' && ordered.length > 0 ||
      finishReason === 'tool_calls' && (!ordered.length || ordered.some(item => !item.id || !item.name))) {
    throw new Error('服务返回了不完整的工具调用。');
  }
  return { content, calls: ordered };
}

async function* readSSE(body) {
  for await (const { data } of readEvents(body)) yield data;
}

async function* readEvents(body) {
  const decoder = new TextDecoder();
  let pending = '';
  let data = [];
  let type = 'message';
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (!line) {
        if (data.length) yield { type, data: data.join('\n') };
        data = [];
        type = 'message';
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      } else if (line.startsWith('event:')) {
        type = line.slice(6).trim();
      }
      newline = pending.indexOf('\n');
    }
  }
}

export async function demoAdapter({ text, source, interactions, signal, onText, onTool }) {
  if (source === 'touch') {
    await delay(200, undefined, { signal });
    const lines = interactions?.drag ? ['落地了，站得稳。', '这次落点不错。'] :
      interactions?.tap > 1 ? ['好好好，在呢。要出发了？', '点这么急，下一把开了？'] :
        ['我在。下一把打哪张图？', '在呢。你继续，我帮你盯着问题。', '还没走远呢。准备开一把？'];
    const script = lines[Math.floor(Math.random() * lines.length)];
    await onTool({ id: 'touch', name: 'pet_say', arguments: JSON.stringify({ script }) });
    return;
  }
  if (text.includes('给我几个选项')) {
    await onTool({
      id: 'choices', name: 'pet_ask',
      arguments: JSON.stringify({ question: '想体验哪种交互？', options: ['流式回复', '触碰反馈', '连接服务'] }),
    });
    return;
  }
  const reply = /^(你好|在吗|哈喽|嗨|早安|晚上好)[？?！!。 ]*$/.test(text) ?
    '在呢。今天想稳稳撤一把，还是想去碰碰运气？' : '我还没连上 YHagent，交易行和战备数据得等连上再查。先试试说「给我几个选项」？';
  for (const character of reply) {
    await delay(45, undefined, { signal });
    onText(character);
  }
  return reply;
}
