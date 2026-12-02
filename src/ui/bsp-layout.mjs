/**
 * Pure BSP (Binary Space Partitioning) layout engine with flat-geometry output.
 * Computes CSS percentage rectangles for every mounted pane so splitting,
 * swapping, hiding, or maximizing NEVER unmounts an xterm.js instance.
 */

export function createLeaf(paneId) {
  return { type: 'leaf', paneId };
}

export function splitNode(node, targetPaneId, newPaneId, direction = 'vertical', ratio = 0.5) {
  if (!node) return createLeaf(newPaneId);
  if (node.type === 'leaf') {
    if (node.paneId === targetPaneId) {
      return {
        type: 'split',
        direction, // 'vertical' = left|right, 'horizontal' = top/bottom
        ratio,
        first: node,
        second: createLeaf(newPaneId),
      };
    }
    return node;
  }
  return {
    ...node,
    first: splitNode(node.first, targetPaneId, newPaneId, direction, ratio),
    second: splitNode(node.second, targetPaneId, newPaneId, direction, ratio),
  };
}

export function removeNode(node, targetPaneId) {
  if (!node) return null;
  if (node.type === 'leaf') {
    return node.paneId === targetPaneId ? null : node;
  }
  const first = removeNode(node.first, targetPaneId);
  const second = removeNode(node.second, targetPaneId);
  if (!first && !second) return null;
  if (!first) return second;
  if (!second) return first;
  return { ...node, first, second };
}

export function collectLeafIds(node, out = []) {
  if (!node) return out;
  if (node.type === 'leaf') {
    out.push(node.paneId);
    return out;
  }
  collectLeafIds(node.first, out);
  collectLeafIds(node.second, out);
  return out;
}

export function containsLeaf(node, paneId) {
  if (!node) return false;
  if (node.type === 'leaf') return node.paneId === paneId;
  return containsLeaf(node.first, paneId) || containsLeaf(node.second, paneId);
}

/**
 * Computes flat percentage rects { [paneId]: { left, top, width, height, visible } }.
 */
export function computeFlatGeometry(root, { allPaneIds = [], maximizedId = null, narrowMode = false, activeTabId = null, narrowVerticalSplit = false } = {}) {
  const rects = {};
  for (const id of allPaneIds) {
    rects[id] = { left: 0, top: 0, width: 100, height: 100, visible: false };
  }

  const visibleLeaves = collectLeafIds(root);
  if (visibleLeaves.length === 0) return rects;

  if (maximizedId && visibleLeaves.includes(maximizedId)) {
    rects[maximizedId] = { left: 0, top: 0, width: 100, height: 100, visible: true };
    return rects;
  }

  if (narrowMode) {
    if (narrowVerticalSplit && visibleLeaves.length >= 2) {
      const topId = visibleLeaves.includes(activeTabId) ? activeTabId : visibleLeaves[0];
      const botId = visibleLeaves.find((id) => id !== topId) || visibleLeaves[1];
      rects[topId] = { left: 0, top: 0, width: 100, height: 50, visible: true };
      rects[botId] = { left: 0, top: 50, width: 100, height: 50, visible: true };
      return rects;
    }
    const chosen = visibleLeaves.includes(activeTabId) ? activeTabId : visibleLeaves[0];
    rects[chosen] = { left: 0, top: 0, width: 100, height: 100, visible: true };
    return rects;
  }

  function walk(node, x, y, w, h) {
    if (!node) return;
    if (node.type === 'leaf') {
      rects[node.paneId] = { left: x, top: y, width: w, height: h, visible: true };
      return;
    }
    const r = Math.max(0.2, Math.min(0.8, node.ratio || 0.5));
    if (node.direction === 'vertical') {
      const w1 = w * r;
      walk(node.first, x, y, w1, h);
      walk(node.second, x + w1, y, w - w1, h);
    } else {
      const h1 = h * r;
      walk(node.first, x, y, w, h1);
      walk(node.second, x, y + h1, w, h - h1);
    }
  }

  walk(root, 0, 0, 100, 100);
  return rects;
}
