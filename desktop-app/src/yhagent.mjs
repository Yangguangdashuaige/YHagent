import { setTimeout as delay } from 'node:timers/promises';

const SYSTEM = '你是小小轩，三角洲行动桌面助手。用简洁的中文回答并直接流式输出正文。长回答先给包含全部关键结论、数字和条件的简明摘要，再用独立一行 <<<详情>>> 分隔完整说明。查实时游戏数据时使用服务端工具。兼容桌宠工具时，pet_say 的 script 写摘要，details 写完整说明。用 pet_ask 展示需要用户选择的问题。';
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

export function connectYHagent({ url, token, model = 'yhagent', allowScreen = () => false }, request = fetch) {
  const endpoint = normalizeEndpoint(url) + '/chat/completions';
  return async ({ text, image, source, history, context, signal, onText, onReset, onTool }) => {
    const prompt = context ? `${text}\n\n桌宠补充事件：${context}` : text;
    const start = picture => [{ role: 'system', content: SYSTEM }, ...history, {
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
        body: JSON.stringify({ model, messages, tools: allowCapture ? [...tools, screenTool] : tools, stream: true, desktop_stream_reply: true }),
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
  const decoder = new TextDecoder();
  let pending = '';
  let data = [];
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (!line && data.length) {
        yield data.join('\n');
        data = [];
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
      newline = pending.indexOf('\n');
    }
  }
}

export async function demoAdapter({ text, source, signal, onText, onTool }) {
  if (source === 'touch') {
    await delay(200, undefined, { signal });
    await onTool({ id: 'touch', name: 'pet_say', arguments: JSON.stringify({ script: '收到。小小轩在这儿。' }) });
    return;
  }
  if (text.includes('给我几个选项')) {
    await onTool({
      id: 'choices', name: 'pet_ask',
      arguments: JSON.stringify({ question: '想体验哪种交互？', options: ['流式回复', '触碰反馈', '连接服务'] }),
    });
    return;
  }
  const reply = '这是本地演示。你可以在我回复时发一条新消息来打断，也可以输入「给我几个选项」查看交互。连接 YHagent 后就能查询游戏数据。';
  for (const character of reply) {
    await delay(45, undefined, { signal });
    onText(character);
  }
  return reply;
}
