import assert from 'node:assert/strict';
import test from 'node:test';
import { bubbleSize, placeBubble } from '../src/bubble-placement.mjs';

const pet = { x: 30, y: 540, width: 158, height: 132 };
const area = { x: 0, y: 0, width: 1280, height: 720 };

test('places the full bubble beside a pet on either edge of a monitor', () => {
  const right = placeBubble(pet, area);
  assert.equal(right.side, 'right');
  assert.ok(right.bounds.x > pet.x + pet.width);
  assert.equal(right.bounds.width, bubbleSize.width);

  const petOnLeftMonitor = { ...pet, x: -190, y: 6 };
  const left = placeBubble(petOnLeftMonitor, { ...area, x: -1280 });
  assert.equal(left.side, 'left');
  assert.ok(left.bounds.x + left.bounds.width < petOnLeftMonitor.x);
  assert.equal(left.bounds.y, 0);
  assert.equal(left.bounds.y + left.tail, petOnLeftMonitor.y + 52);
});

test('uses the roomier side when only a narrower side bubble fits', () => {
  const result = placeBubble({ ...pet, x: 275 }, { ...area, width: 680 });
  assert.equal(result.side, 'left');
  assert.equal(result.bounds.width, 273);
});

test('uses the available vertical space when neither side can fit', () => {
  const narrow = { ...area, width: 300, height: 500 };
  const upper = placeBubble({ ...pet, x: 10, y: 16 }, narrow);
  assert.equal(upper.side, 'below');
  assert.equal(upper.bounds.width, 300);
  assert.equal(upper.bounds.x + upper.tail, 89);
  assert.ok(upper.bounds.y > 16 + pet.height);

  const lower = placeBubble({ ...pet, x: 132, y: 355 }, narrow);
  assert.equal(lower.side, 'above');
  assert.equal(lower.bounds.x + lower.tail, 211);
  assert.ok(lower.bounds.y + lower.bounds.height < 355);
});
