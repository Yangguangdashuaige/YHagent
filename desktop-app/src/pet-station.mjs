const sides = { left: 0, center: 0.5, right: 1 };
const hold = '(?:在(?:那儿|那里|这里|原地)?|就|一直)?(?:待|呆|站|坐)(?:一会儿?|着)?|驻停|停住|(?:不要|别)(?:再)?(?:动|乱动|走动|乱跑|巡逻)';
const side = '(?:我(?:的)?)?(?:屏幕|桌面|任务栏)?(?:的)?(?:最)?(左(?:边|侧|端)?|右(?:边|侧|端)?|中间|中央|正中(?:间|央)?)';
const preface = '(?:以后(?:都)?|一直|先|就)?';
const moveRequest = new RegExp('^' + preface + '(?:去|走到|跑到|挪到|移到|到|站到|坐到)' + side + '((?:' + hold + '){0,2})[？?]?$');
const stayRequest = new RegExp('^' + preface + '(?:停|待|呆|站|坐|守|驻停)在' + side + '(?:' + hold + ')?[？?]?$');

export function positionFraction(value) {
  const number = typeof value === 'string' && Object.hasOwn(sides, value) ? sides[value] : value;
  return Number.isFinite(number) && number >= 0 && number <= 1 ? number : null;
}

export function normalizeStation(value) {
  if (!value || typeof value.position !== 'number' || positionFraction(value.position) === null ||
      !Number.isSafeInteger(value.displayId)) return null;
  return { position: value.position, displayId: value.displayId };
}

export function stationAt(bounds, display, to) {
  const { x, width } = display.workArea;
  const travel = Math.max(0, width - bounds.width);
  const fraction = travel ? Math.max(0, Math.min(1, (bounds.x - x) / travel)) : 0;
  const position = to === 'here' ? fraction : positionFraction(to);
  return position === null ? null : normalizeStation({ position, displayId: display.id });
}

export function stationLabel(position) {
  if (position === 0) return '任务栏最左侧';
  if (position === 1) return '任务栏最右侧';
  if (position === 0.5) return '任务栏中央';
  return '任务栏当前位置';
}

export function petPositionCommand(text) {
  const input = text.trim()
    .replace(/[\s，,。！!、]+/g, '')
    .replace(/^(?:(?:小小轩|泡芙|桌宠|请|麻烦你|麻烦|你|给我|让桌宠|把桌宠))+/, '')
    .replace(/(?:吧|哦|呀|一下)+$/, '');

  if (/^(?:恢复|继续|开始|重新开始|开启|打开)(?:自动|沿任务栏)?(?:巡逻|走动)[？?]?$|^可以(?:开始)?(?:巡逻|走动)了?[？?]?$/.test(input)) {
    return { type: 'resume' };
  }
  if (/^(?:(?:别|不要)(?:再)?(?:动|乱动|自己走动|到处跑|到处走)|(?:暂停|停止|关掉)(?:自动)?巡逻|原地(?:待|呆|站|坐)着|就(?:在)?这(?:儿|里)?(?:待|呆|站|坐)着)[？?]?$/.test(input)) {
    return { type: 'stay', to: 'here' };
  }

  const direct = input.match(moveRequest);
  const named = direct || input.match(stayRequest);
  if (!named) return null;
  const to = named[1].startsWith('左') ? 'left' : named[1].startsWith('右') ? 'right' : 'center';
  return { type: !direct || direct[2] ? 'stay' : 'move', to };
}
