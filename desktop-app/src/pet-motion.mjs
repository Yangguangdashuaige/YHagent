import { positionFraction } from './pet-station.mjs';

export const gestures = Object.freeze({
  stand: 450, jump: 700, hop: 480, look: 1550, turn: 460, nod: 650,
  shake: 680, spin: 760, sit: 2600, sleep: 6200, dizzy: 1100,
  wave: 930, bow: 800, shiver: 700, cheer: 1000, dance: 1700, salute: 960,
  happy: 1000, wink: 590, love: 1250, shy: 1100, surprised: 850, angry: 1000,
  sad: 1400, sleepy: 1350, thinking: 1400, smug: 1000, pout: 1000,
  worried: 1100, determined: 1150, flustered: 1000, scared: 900,
  excited: 1200, cry: 1450, confused: 1000, neutral: 450,
});

const strollSpeed = { walk: 102, run: 230, boost: 480 };
const resting = ['look', 'sit', 'sleep', 'salute', 'hop', 'wink'];
const clamp = (number, min, max) => Math.max(min, Math.min(number, max));

function floor(bounds, area) {
  return Math.max(area.y, area.y + area.height - bounds.height);
}

function edges(bounds, area) {
  return [area.x, Math.max(area.x, area.x + area.width - bounds.width)];
}

function easedTravel(progress, duration) {
  const ramp = Math.min(0.25, 115 / duration);
  if (progress < ramp) return progress ** 2 / (2 * ramp * (1 - ramp));
  if (progress > 1 - ramp) return 1 - (1 - progress) ** 2 / (2 * ramp * (1 - ramp));
  return (progress - ramp / 2) / (1 - ramp);
}

export function moveDestination(to, bounds, area) {
  const position = positionFraction(to);
  if (position === null) return null;
  const [left, right] = edges(bounds, area);
  return Math.round(left + (right - left) * position);
}

export class PetMotion {
  #job;
  #next = 0;
  #direction = 1;
  #drag;
  #serial = 0;
  #pose = { name: 'idle', direction: 1, serial: 0 };
  #enabled = false;
  #quiet = false;
  #last = 0;

  constructor(io, random = Math.random) {
    this.io = io;
    this.random = random;
  }

  get pose() { return this.#pose; }
  get translating() { return this.#job?.target !== undefined; }

  #show(name, restart = false) {
    if (!restart && name === this.#pose.name && this.#direction === this.#pose.direction) return;
    this.#pose = { name, direction: this.#direction, serial: ++this.#serial };
    this.io.showPose(this.#pose);
  }

  #wait(now) {
    this.#next = now + 6500 + this.random() * 6500;
  }

  #place(x, y) {
    this.io.moveWindow(Math.round(x), Math.round(y));
  }

  #ground() {
    const bounds = this.io.bounds();
    const area = this.io.area(bounds);
    const x = clamp(bounds.x, ...edges(bounds, area));
    const y = floor(bounds, area);
    if (x !== bounds.x || y !== bounds.y) this.#place(x, y);
  }

  fit() {
    if (this.#drag) return;
    this.#job = undefined;
    this.#ground();
  }

  park(position, area, interrupt = false) {
    if (this.#drag) return;
    const bounds = this.io.bounds();
    const x = moveDestination(position, bounds, area);
    const y = floor(bounds, area);
    if (interrupt) {
      this.#job = undefined;
      this.#show('idle');
    }
    if (x !== null && (x !== bounds.x || y !== bounds.y)) this.#place(x, y);
  }

  enter(now, reduced) {
    this.fit();
    this.#wait(now);
    if (!reduced) {
      const bounds = this.io.bounds();
      const area = this.io.area(bounds);
      const lift = Math.min(105, bounds.y - area.y);
      if (lift > 0) this.#beginLanding(bounds, now, 420, 0, lift);
    }
  }

  #beginLanding(bounds, now, duration, drift, lift) {
    const area = this.io.area(bounds);
    const y = floor(bounds, area);
    const [left, right] = edges(bounds, area);
    this.#job = {
      name: 'fall', manual: true, at: now, duration,
      from: bounds.x, target: clamp(bounds.x + drift, left, right),
      y: y - lift, floor: y,
    };
    this.#place(bounds.x, y - lift);
    this.#show('fall', true);
  }

  beginDrag(now, threshold = 0) {
    if (this.#drag) return;
    const { x, y } = this.io.cursor();
    const bounds = this.io.bounds();
    this.#drag = {
      fromX: x, fromY: y, threshold, moved: threshold === 0,
      offsetX: x - bounds.x, offsetY: y - bounds.y, points: [{ x, now }],
    };
    if (this.#drag.moved) {
      this.#job = undefined;
      this.#show('held', true);
    }
  }

  #followDrag(now) {
    const point = this.io.cursor();
    const drag = this.#drag;
    if (!drag.moved) {
      if (Math.hypot(point.x - drag.fromX, point.y - drag.fromY) < drag.threshold) return;
      drag.moved = true;
      this.#job = undefined;
      this.#show('held', true);
    }
    drag.points = drag.points.filter(sample => now - sample.now <= 140);
    drag.points.push({ x: point.x, now });
    const x = point.x - drag.offsetX;
    const y = point.y - drag.offsetY;
    const bounds = this.io.bounds();
    if (x !== bounds.x || y !== bounds.y) this.#place(x, y);
  }

  endDrag(now, reduced, cancel = false) {
    if (!this.#drag) return false;
    if (!cancel) this.#followDrag(now);
    const { points, moved } = this.#drag;
    this.#drag = undefined;
    if (!moved) return false;
    const first = points[0];
    const last = points.at(-1);
    const dx = last.x - first.x;
    const ms = last.now - first.now;
    const toss = ms >= 35 && Math.abs(dx) >= 34 ? clamp(dx * 240 / ms, -280, 280) : 0;
    this.#wait(now);
    const bounds = this.io.bounds();
    const targetY = floor(bounds, this.io.area(bounds));
    if (reduced || cancel) {
      this.#ground();
      this.#show('idle');
    } else {
      if (toss) this.#direction = Math.sign(toss);
      this.#beginLanding(bounds, now, toss ? 600 : 430, toss, targetY - bounds.y);
    }
    if (!cancel) this.io.onDrag();
    return true;
  }

  move(now, to, mode = 'walk', reduced = false, passPointer = false) {
    if (this.#drag || typeof mode !== 'string' || !Object.hasOwn(strollSpeed, mode)) return false;
    const bounds = this.io.bounds();
    const area = this.io.area(bounds);
    const x = moveDestination(to, bounds, area);
    if (x === null) return false;
    if (reduced) {
      this.#job = undefined;
      if (x !== bounds.x) this.#direction = Math.sign(x - bounds.x);
      this.#place(x, floor(bounds, area));
      this.#show('idle');
      this.#wait(now);
      return true;
    }
    return this.#beginMove(now, bounds, area, x, mode, true, passPointer);
  }

  dash(now, reduced = false) {
    if (this.#drag) return false;
    const bounds = this.io.bounds();
    const area = this.io.area(bounds);
    const [left, right] = edges(bounds, area);
    const available = this.#direction > 0 ? right - bounds.x : bounds.x - left;
    const direction = available >= 75 ? this.#direction : -this.#direction;
    const x = clamp(bounds.x + direction * 220, left, right);
    if (reduced) return right > left && this.move(now, (x - left) / (right - left), 'boost', true);
    return this.#beginMove(now, bounds, area, x, 'boost', true);
  }

  #beginMove(now, bounds, area, target, name, manual, passPointer = false) {
    const [left, right] = edges(bounds, area);
    target = clamp(target, left, right);
    const from = clamp(bounds.x, left, right);
    const distance = Math.abs(target - from);
    if (distance < 2) return false;
    this.#direction = Math.sign(target - from);
    this.#job = {
      name, manual, passPointer, at: now, from, target,
      duration: Math.max(260, 1000 * distance / strollSpeed[name]), floor: floor(bounds, area),
    };
    this.#show(name, true);
    return true;
  }

  act(now, actions, manual = true) {
    if (this.#drag || !Array.isArray(actions) || !actions.length || actions.length > 3 ||
        actions.some(name => typeof name !== 'string' || !Object.hasOwn(gestures, name))) return false;
    this.#ground();
    const [name, ...queue] = actions;
    this.#beginGesture(now, name, queue, manual);
    return true;
  }

  #beginGesture(now, name, queue, manual) {
    if (name === 'turn') this.#direction *= -1;
    this.#job = { name, at: now, duration: gestures[name], manual, queue };
    this.#show(name, true);
  }

  tick(now, { enabled, roam, quiet, pose, reduced }) {
    if (!enabled) {
      if (this.#enabled || this.#job || this.#drag) {
        this.#drag = undefined;
        this.fit();
        this.#show('idle');
      }
      this.#enabled = false;
      return;
    }
    if (!this.#enabled) {
      this.#enabled = true;
      this.#wait(now);
    }
    const delta = Math.max(0, now - this.#last);
    this.#last = now;
    if (this.#drag) {
      if (!this.#drag.moved && this.#job) this.#job.at += delta;
      this.#followDrag(now);
      return;
    }
    if (this.#quiet && !quiet) this.#wait(now);
    this.#quiet = quiet;

    if (this.#job && !this.#job.manual && (quiet || !roam || reduced)) {
      this.#job = undefined;
      this.#ground();
      this.#wait(now);
    }

    const job = this.#job;
    if (job) {
      const bounds = this.io.bounds();
      if (job.target !== undefined && job.name !== 'fall' && !job.passPointer && this.#pointerOnPet(bounds)) {
        job.at += delta;
        this.#show('idle');
        return;
      }
      const progress = clamp((now - job.at) / job.duration, 0, 1);
      this.#show(job.name);
      if (job.target !== undefined) {
        const travel = job.name === 'boost' || job.name === 'fall' ?
          1 - (1 - progress) ** 2 : easedTravel(progress, job.duration);
        const y = job.name === 'fall' ? job.y + (job.floor - job.y) * progress ** 2 : job.floor;
        const x = Math.round(job.from + (job.target - job.from) * travel);
        if (x !== bounds.x || Math.round(y) !== bounds.y) this.#place(x, y);
      }
      if (progress >= 1) {
        this.#job = undefined;
        if (job.name === 'fall' && !reduced) this.#beginGesture(now, 'dizzy', [], true);
        else if (job.queue?.length) this.#beginGesture(now, job.queue[0], job.queue.slice(1), job.manual);
        else this.#wait(now);
      }
      return;
    }

    this.#show(pose || 'idle');
    if (quiet || reduced || !roam || now < this.#next) return;
    this.#wait(now);
    const bounds = this.io.bounds();
    if (this.#pointerOnPet(bounds)) return;
    if (this.random() < 0.55) {
      const area = this.io.area(bounds);
      const [left, right] = edges(bounds, area);
      const toward = bounds.x - left < 95 ? 1 : right - bounds.x < 95 ? -1 : this.random() < 0.5 ? -1 : 1;
      const pace = this.random();
      const mode = pace < 0.1 ? 'boost' : pace < 0.29 ? 'run' : 'walk';
      if (this.#beginMove(now, bounds, area, bounds.x + toward * (115 + this.random() * 240), mode, false)) return;
    }
    this.act(now, [resting[Math.floor(this.random() * resting.length)]], false);
  }

  #pointerOnPet(bounds) {
    const { x, y } = this.io.cursor();
    return x >= bounds.x + 12 && x <= bounds.x + bounds.width - 12 &&
      y >= bounds.y && y <= bounds.y + bounds.height;
  }
}
