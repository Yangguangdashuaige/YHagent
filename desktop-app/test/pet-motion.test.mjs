import assert from 'node:assert/strict';
import test from 'node:test';
import { moveDestination, PetMotion } from '../src/pet-motion.mjs';
import { normalizeStation, petPositionCommand, stationAt } from '../src/pet-station.mjs';

const normal = { enabled: true, quiet: false, roam: true, reduced: false };
const area = { x: 0, y: 24, width: 1000, height: 650 };
const otherScreen = { ...area, x: -1000, y: -100 };

function simulate(random = () => 0.2, start = { x: 500, y: 542 }) {
  const bounds = { ...start, width: 158, height: 132 };
  const cursor = { x: 0, y: 0 };
  const poses = [];
  let drags = 0;
  const motion = new PetMotion({
    bounds: () => ({ ...bounds }),
    cursor: () => cursor,
    area: bounds => bounds.x + bounds.width / 2 < 0 ? otherScreen : area,
    moveWindow: (x, y) => { Object.assign(bounds, { x, y }); },
    showPose: pose => poses.push(pose),
    onDrag: () => { drags++; },
  }, random);
  return { motion, bounds, cursor, poses, drags: () => drags };
}

test('autonomous patrol stays on the taskbar and pauses for voice before resuming', () => {
  const { motion, bounds } = simulate();
  motion.tick(0, normal);
  motion.tick(7900, normal);
  assert.equal(motion.pose.name, 'run');
  motion.tick(8100, normal);
  assert.ok(bounds.x < 500);
  const restingX = bounds.x;
  motion.tick(8150, { ...normal, quiet: true, pose: 'listen' });
  assert.equal(motion.pose.name, 'listen');
  assert.equal(bounds.y, 542);
  motion.tick(10_000, normal);
  motion.tick(15_000, normal);
  assert.equal(bounds.x, restingX);
  assert.equal(motion.pose.name, 'idle');
});

test('native movement stops under the pointer and clamps to this display', () => {
  const { motion, bounds, cursor } = simulate();
  motion.tick(0, normal);
  assert.equal(motion.move(0, 'right'), true);
  Object.assign(cursor, { x: 550, y: 620 });
  motion.tick(500, normal);
  assert.equal(bounds.x, 500);
  assert.equal(motion.pose.name, 'idle');
  Object.assign(cursor, { x: 0, y: 0 });
  motion.tick(4500, normal);
  assert.equal(bounds.x, 842);
  assert.equal(moveDestination('center', bounds, otherScreen), -579);
  assert.equal(moveDestination(1.1, bounds, area), null);
  assert.equal(motion.move(4500, { toString: null }, 'walk'), false);
});

test('drag release tosses across the active work area, lands and reports a single interaction', () => {
  const { motion, bounds, cursor, drags } = simulate();
  motion.tick(0, normal);
  Object.assign(cursor, { x: 555, y: 560 });
  motion.beginDrag(10);
  assert.equal(motion.pose.name, 'held');
  Object.assign(cursor, { x: -250, y: 180 });
  motion.tick(80, normal);
  Object.assign(cursor, { x: -350, y: 185 });
  motion.endDrag(130, false);
  assert.equal(motion.pose.name, 'fall');
  assert.equal(drags(), 1);
  motion.tick(800, normal);
  assert.equal(motion.pose.name, 'dizzy');
  assert.equal(bounds.y, 418);
  assert.ok(bounds.x < -405 && bounds.x >= -1000);
  motion.endDrag(850, false);
  assert.equal(drags(), 1);
});

test('a short press stays a tap and crossing the grab threshold retains the original offset', () => {
  const { motion, bounds, cursor, drags } = simulate();
  motion.tick(0, normal);
  Object.assign(cursor, { x: 558, y: 595 });
  motion.beginDrag(10, 5);
  Object.assign(cursor, { x: 560, y: 597 });
  motion.tick(26, normal);
  assert.equal(motion.endDrag(27, false), false);
  assert.equal(motion.pose.name, 'idle');
  assert.equal(bounds.x, 500);
  assert.equal(drags(), 0);

  motion.beginDrag(40, 5);
  Object.assign(cursor, { x: 577, y: 569 });
  motion.tick(56, normal);
  assert.equal(motion.pose.name, 'held');
  assert.deepEqual({ x: bounds.x, y: bounds.y }, { x: 517, y: 514 });
  assert.equal(motion.endDrag(63, false), true);
  assert.equal(drags(), 1);
});

test('actions queue in order, validate projected names and stop when hidden', () => {
  const { motion, poses } = simulate();
  motion.tick(0, normal);
  assert.equal(motion.act(0, ['salute', 'sit', 'sleep']), true);
  motion.tick(1100, normal);
  motion.tick(3900, normal);
  assert.deepEqual(poses.map(pose => pose.name), ['salute', 'sit', 'sleep']);
  assert.equal(motion.act(3950, ['constructor']), false);
  assert.equal(motion.act(3950, [{ toString: null }]), false);
  motion.tick(4000, { ...normal, enabled: false });
  assert.equal(motion.pose.name, 'idle');
});

test('reduced motion does not patrol and manual crossing avoids animated travel', () => {
  const { motion, bounds } = simulate();
  const reduced = { ...normal, reduced: true };
  motion.tick(0, reduced);
  motion.tick(20_000, reduced);
  assert.equal(bounds.x, 500);
  assert.equal(motion.move(20_100, 'left', 'run', true), true);
  assert.equal(bounds.x, 0);
  assert.equal(motion.pose.name, 'idle');
});

test('direct language distinguishes a persistent stay, temporary move and resumed patrol', () => {
  assert.deepEqual(petPositionCommand('小小轩，请去屏幕最左边呆着。'), { type: 'stay', to: 'left' });
  assert.deepEqual(petPositionCommand('以后都待在屏幕最右边'), { type: 'stay', to: 'right' });
  assert.deepEqual(petPositionCommand('走到左边一直待着别乱动'), { type: 'stay', to: 'left' });
  assert.deepEqual(petPositionCommand('去右边'), { type: 'move', to: 'right' });
  assert.deepEqual(petPositionCommand('别动'), { type: 'stay', to: 'here' });
  assert.deepEqual(petPositionCommand('继续自动巡逻'), { type: 'resume' });
  assert.equal(petPositionCommand('怎么让桌宠去屏幕最左边？'), null);
});

test('a restored station uses the current work area of the saved screen and suppresses patrol', () => {
  const { motion, bounds } = simulate();
  const savedDisplay = { id: 41, workArea: otherScreen };
  const saved = stationAt(bounds, savedDisplay, 'left');
  const restored = normalizeStation(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(restored, { displayId: 41, position: 0 });
  const resizedArea = { ...otherScreen, x: -900, height: 700 };
  motion.park(restored.position, resizedArea, true);
  motion.tick(0, { ...normal, roam: false });
  motion.tick(30_000, { ...normal, roam: false });
  assert.deepEqual({ x: bounds.x, y: bounds.y }, { x: -900, y: 468 });
  assert.equal(motion.pose.name, 'idle');
  assert.equal(normalizeStation({ position: 5, displayId: 41 }), null);
});
