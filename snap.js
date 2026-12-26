'use strict';

// Geometry in logical pixels. Nearly coinciding targets are merged:
// screen first; then top/left edges before bottom/right ones.
function snappedPosition(b, screenArea, windows = [], distance = 16) {
  const xs = [screenArea.x, screenArea.x + screenArea.width - b.width];
  const ys = [screenArea.y, screenArea.y + screenArea.height - b.height];
  for (const v of windows) {
    const nearX = b.x <= v.x + v.width + distance && b.x + b.width >= v.x - distance;
    const nearY = b.y <= v.y + v.height + distance && b.y + b.height >= v.y - distance;
    if (nearY) xs.push(v.x - b.width, v.x + v.width);
    if (nearX) ys.push(v.y - b.height, v.y + v.height);
    // Align the ends when they are about to sit next to each other.
    const besideX = Math.min(Math.abs(b.x + b.width - v.x), Math.abs(b.x - v.x - v.width)) <= distance;
    const besideY = Math.min(Math.abs(b.y + b.height - v.y), Math.abs(b.y - v.y - v.height)) <= distance;
    if (besideX && nearY) ys.push(v.y, v.y + v.height - b.height);
    if (besideY && nearX) xs.push(v.x, v.x + v.width - b.width);
  }
  const closest = (value, targets, min, max) => {
    let best = value, margin = distance + 1;
    const distinct = [];
    for (const target of targets) {
      if (target < min || target > max) continue;
      // For example, a 132 px note next to a 133 px window would have two
      // alignments 1 px apart. There must be a single snap point.
      if (distinct.some((previous) => Math.abs(previous - target) <= distance)) continue;
      distinct.push(target);
      const diff = Math.abs(value - target);
      if (diff < margin) {
        best = target; margin = diff;
      }
    }
    return best;
  };
  return {
    x: closest(b.x, xs, screenArea.x, screenArea.x + screenArea.width - b.width),
    y: closest(b.y, ys, screenArea.y, screenArea.y + screenArea.height - b.height),
  };
}

module.exports = { snappedPosition };
