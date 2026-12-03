/**
 * Pure BSP (Binary Space Partitioning) layout engine with flat-geometry output.
 * Computes CSS percentage rectangles for every mounted pane so splitting,
 * re-orienting, swapping, hiding, or maximizing NEVER unmounts an xterm.js instance.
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

/**
 * Re-orients every split node in the BSP tree to the requested direction
 * ('vertical' = left|right columns, 'horizontal' = top/bottom rows) with even splits.
 */
export function reorientTree(node, direction = 'vertical') {
  if (!node) return null;
  const leaves = collectLeafIds(node);
  if (leaves.length <= 1) return leaves.length === 1 ? createLeaf(leaves[0]) : null;
  const dir = direction === 'horizontal' ? 'horizontal' : 'vertical';

  function buildBalanced(ids) {
    if (ids.length === 1) return createLeaf(ids[0]);
    const leftCount = Math.ceil(ids.length / 2);
    return {
      type: 'split',
      direction: dir,
      ratio: leftCount / ids.length,
      first: buildBalanced(ids.slice(0, leftCount)),
      second: buildBalanced(ids.slice(leftCount)),
    };
  }

  return buildBalanced(leaves);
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
 *
 * Supported `layoutMode` values:
 *  - 'auto' (default): legacy behavior (narrowMode single/narrowVerticalSplit; wide BSP tree)
 *  - 'single': show only activeTabId at 100% x 100%
 *  - 'vertical': left|right split (narrow shows 2 panes 50/50; wide renders BSP tree)
 *  - 'horizontal': top/bottom split (narrow shows 2 panes 50/50; wide renders BSP tree)
 */
export function computeFlatGeometry(
  root,
  {
    allPaneIds = [],
    maximizedId = null,
    narrowMode = false,
    activeTabId = null,
    secondaryTabId = null,
    narrowVerticalSplit = false,
    layoutMode = 'auto',
  } = {},
) {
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

  const primaryId = visibleLeaves.includes(activeTabId) ? activeTabId : visibleLeaves[0];
  const pickPair = () => {
    const second =
      secondaryTabId && secondaryTabId !== primaryId && visibleLeaves.includes(secondaryTabId)
        ? secondaryTabId
        : visibleLeaves.find((id) => id !== primaryId) || visibleLeaves[1];
    // Preserve stable leaf order so clicking between two visible split panes never swaps their positions
    return [primaryId, second].sort((a, b) => visibleLeaves.indexOf(a) - visibleLeaves.indexOf(b));
  };

  if (layoutMode === 'single') {
    rects[primaryId] = { left: 0, top: 0, width: 100, height: 100, visible: true };
    return rects;
  }

  if (narrowMode) {
    const splitDir =
      layoutMode === 'vertical'
        ? 'vertical'
        : layoutMode === 'horizontal' || narrowVerticalSplit
          ? 'horizontal'
          : '';
    if (splitDir && visibleLeaves.length >= 2) {
      const [firstId, secondId] = pickPair();
      if (splitDir === 'vertical') {
        rects[firstId] = { left: 0, top: 0, width: 50, height: 100, visible: true };
        rects[secondId] = { left: 50, top: 0, width: 50, height: 100, visible: true };
      } else {
        rects[firstId] = { left: 0, top: 0, width: 100, height: 50, visible: true };
        rects[secondId] = { left: 0, top: 50, width: 100, height: 50, visible: true };
      }
      return rects;
    }
    rects[primaryId] = { left: 0, top: 0, width: 100, height: 100, visible: true };
    return rects;
  }

  const effectiveRoot =
    layoutMode === 'vertical' || layoutMode === 'horizontal' ? reorientTree(root, layoutMode) : root;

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

  walk(effectiveRoot, 0, 0, 100, 100);
  return rects;
}
