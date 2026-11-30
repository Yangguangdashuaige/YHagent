export const bubbleSize = { width: 350, height: 228 };

const gap = 2;
const minSideWidth = 230;
const minVerticalHeight = 90;
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const tailOffset = (value, extent) => {
  const inset = Math.min(18, Math.floor(extent / 2));
  return clamp(value, inset, extent - inset);
};

export function placeBubble(pet, area) {
  const right = area.x + area.width;
  const bottom = area.y + area.height;
  const petRight = pet.x + pet.width;
  const petBottom = pet.y + pet.height;
  const width = Math.min(bubbleSize.width, area.width);
  const height = Math.min(bubbleSize.height, area.height);
  const roomRight = right - petRight - gap;
  const roomLeft = pet.x - area.x - gap;

  // Favor a full-width bubble, then keep it next to the pet when a narrower one fits.
  const side = roomRight >= width ? 'right' : roomLeft >= width ? 'left' :
    roomRight >= roomLeft ? 'right' : 'left';
  const sideWidth = Math.min(width, side === 'right' ? roomRight : roomLeft);
  if (sideWidth >= minSideWidth) {
    const x = side === 'right' ? petRight + gap : pet.x - gap - sideWidth;
    const y = clamp(pet.y + 76 - height, area.y, bottom - height);
    const tail = tailOffset(pet.y + 52 - y, height);
    return { side, tail, bounds: { x, y, width: sideWidth, height } };
  }

  const roomAbove = pet.y - area.y - gap;
  const roomBelow = bottom - petBottom - gap;
  const above = roomAbove >= height || (roomBelow < height && roomAbove >= roomBelow);
  const available = above ? roomAbove : roomBelow;
  const stackHeight = Math.min(height, Math.max(Math.min(height, minVerticalHeight), available));
  const center = Math.round(pet.x + pet.width / 2);
  const x = clamp(center - Math.round(width / 2), area.x, right - width);
  const y = clamp(above ? pet.y - gap - stackHeight : petBottom + gap, area.y, bottom - stackHeight);
  return {
    side: above ? 'above' : 'below',
    tail: tailOffset(center - x, width),
    bounds: { x, y, width, height: stackHeight },
  };
}
